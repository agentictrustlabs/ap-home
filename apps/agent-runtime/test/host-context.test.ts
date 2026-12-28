// Subdomain → agent routing, untested until now.
//
// This is the function that decides WHICH PRINCIPAL a request is for. `alice.impact-agent.io` means
// "act as alice"; getting it wrong means acting as the wrong agent, so the interesting cases are all
// the ways a hostname can almost match:
//
//   the apex itself                    → no agent, the generic endpoint
//   a nested label (`a.b.base`)        → refused, NOT collapsed to `b`
//   a suffix that merely ends the same  → `evil-impact-agent.io` is not a subdomain of it
//   a port, mixed case                 → normalized, because Host headers carry both
//
// The suffix case is the one worth naming: a check written as `host.endsWith(base)` rather than
// `host.endsWith('.' + base)` would treat `notimpact-agent.io` as a subdomain and route someone else's
// traffic. That is a routing bug wearing the shape of a string comparison, and it is what the negative
// tests below are actually guarding.

import { describe, it, expect } from 'vitest';
import {
  buildA2aAgentCard,
  parseAgentSubdomain,
  parseTypedAgentHost,
  hostForName,
  a2aBaseDomains,
  a2aCanonicalDomain,
  agentNameForHandle,
  agentNameForLabel,
  withConsultSkill,
  skillsFromLabels,
  CONSULT_SKILL_CARD,
  AGENT_NAME_PARENT,
  DEFAULT_PUBLIC_BASE_DOMAIN,
  nameParents,
  resolveAgentByLabel,
} from '../src/host-context.js';

const BASE = DEFAULT_PUBLIC_BASE_DOMAIN;

describe('subdomain → label', () => {
  it('extracts a single label', () => {
    expect(parseAgentSubdomain(`alice.${BASE}`, BASE)).toBe('alice');
  });

  it('normalizes case and strips the port — Host headers carry both', () => {
    expect(parseAgentSubdomain(`ALICE.${BASE.toUpperCase()}`, BASE)).toBe('alice');
    expect(parseAgentSubdomain(`alice.${BASE}:8787`, BASE)).toBe('alice');
  });

  it('the apex is NOT an agent — it is the generic endpoint', () => {
    expect(parseAgentSubdomain(BASE, BASE)).toBeNull();
    expect(parseAgentSubdomain(`${BASE}:443`, BASE)).toBeNull();
  });

  // THE routing bug this guards. `endsWith(base)` without the dot would match all of these and route
  // an attacker-controlled host to somebody's agent.
  it('REFUSES a host that merely ends with the base domain', () => {
    expect(parseAgentSubdomain(`evil-${BASE}`, BASE)).toBeNull();
    expect(parseAgentSubdomain(`not${BASE}`, BASE)).toBeNull();
    expect(parseAgentSubdomain(`x${BASE}`, BASE)).toBeNull();
  });

  // Collapsing `a.b.base` to `b` would let a nested host impersonate a single-label one.
  it('REFUSES nested labels rather than taking the last one', () => {
    expect(parseAgentSubdomain(`a.b.${BASE}`, BASE)).toBeNull();
    expect(parseAgentSubdomain(`deep.nested.alice.${BASE}`, BASE)).toBeNull();
  });

  it('REFUSES an empty label and a missing host', () => {
    expect(parseAgentSubdomain(`.${BASE}`, BASE)).toBeNull();
    expect(parseAgentSubdomain(undefined, BASE)).toBeNull();
    expect(parseAgentSubdomain('', BASE)).toBeNull();
  });

  it('REFUSES an unrelated domain entirely', () => {
    expect(parseAgentSubdomain('alice.example.com', BASE)).toBeNull();
  });

  it('works against a non-default base domain — the base is a parameter, not a constant', () => {
    expect(parseAgentSubdomain('bob.example.test', 'example.test')).toBe('bob');
    expect(parseAgentSubdomain(`bob.${BASE}`, 'example.test')).toBeNull();
  });
});

describe('label → agent name', () => {
  it('appends the deployment TLD', () => {
    expect(agentNameForLabel('alice')).toBe(`alice.${AGENT_NAME_PARENT}`);
    expect(AGENT_NAME_PARENT).toBe('me'); // the person root — the untyped `.impact` root was retired 2026-11-10
  });

  // The round trip that matters: whatever the host resolves to is what the name is built from, so a
  // host that parses to `alice` must not produce a name for anyone else.
  it('round-trips from a hostname', () => {
    const label = parseAgentSubdomain(`alice.${BASE}`, BASE);
    expect(label).not.toBeNull();
    expect(agentNameForLabel(label!)).toBe('alice.me');
  });
});

describe('skill cards', () => {
  it('maps labels to slugged ids, preserving the human name', () => {
    expect(skillsFromLabels('Grant Writing, Legal Review')).toEqual([
      { id: 'grant-writing', name: 'Grant Writing', tags: ['capability'] },
      { id: 'legal-review', name: 'Legal Review', tags: ['capability'] },
    ]);
  });

  it('keeps a camelCase id VERBATIM — case is not what makes something a label', () => {
    // The catalog's ids are camelCase. An all-lowercase shape test rejected them, so
    // `interactions.deliverCredential` was published as `interactions-delivercredential`: a string that
    // appears nowhere on chain, that no matcher can resolve back, and that the Card Studio then offered
    // as a SECOND capability beside the real one. Whitespace is the discriminator — a label has spaces.
    expect(skillsFromLabels('interactions.deliverCredential, adv:tax-position-analysis, registry.search')).toEqual([
      { id: 'interactions.deliverCredential', name: 'interactions.deliverCredential', tags: ['capability'] },
      { id: 'adv:tax-position-analysis', name: 'adv:tax-position-analysis', tags: ['capability'] },
      { id: 'registry.search', name: 'registry.search', tags: ['capability'] },
    ]);
  });

  it('still slugs a human label, which is the shape legacy atl:skills holds', () => {
    expect(skillsFromLabels('Treasury Management')).toEqual([
      { id: 'treasury-management', name: 'Treasury Management', tags: ['capability'] },
    ]);
  });

  it('is empty for absent or blank input rather than producing a blank card', () => {
    expect(skillsFromLabels(null)).toEqual([]);
    expect(skillsFromLabels(undefined)).toEqual([]);
    expect(skillsFromLabels('')).toEqual([]);
    expect(skillsFromLabels(' , , ')).toEqual([]);
  });

  // Bounded because the source is a public on-chain string an agent controls: an unbounded label list
  // becomes an unbounded agent card.
  it('caps the list at 64', () => {
    expect(skillsFromLabels(Array.from({ length: 100 }, (_, i) => `s${i}`).join(','))).toHaveLength(64);
  });

  it('slugs punctuation without leaving stray separators', () => {
    expect(skillsFromLabels('C++ / Rust!')[0]).toEqual({ id: 'c-rust', name: 'C++ / Rust!', tags: ['capability'] });
  });

  it('adds the consult card only when consultable, and never twice', () => {
    expect(withConsultSkill([], false)).toEqual([]);
    expect(withConsultSkill([], true)).toEqual([CONSULT_SKILL_CARD]);
    // Dedup-safe: called twice on an already-carded list, the card appears once.
    const once = withConsultSkill([], true);
    expect(withConsultSkill(once, true)).toHaveLength(1);
  });

  it('preserves the existing skills it appends to', () => {
    const skills = skillsFromLabels('Grant Writing');
    const withConsult = withConsultSkill(skills, true);
    expect(withConsult).toHaveLength(2);
    expect(withConsult[0]?.id).toBe('grant-writing');
  });
});


// ADR-0059 / spec 341 §2.1 — asserted on the card demo-a2a ACTUALLY SERVES, not on the package
// builder. The recurring failure in this repo is a correct implementation reachable only from a path
// no deployment runs (spec 340 W11 → W12), so the test targets the deployed shape.
describe('the served Agent Card declares how to authenticate', () => {
  const ctx = {
    publicOrigin: 'https://alice.example.io',
    label: 'alice',
    name: 'alice.me',
    agent: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  } as unknown as Parameters<typeof buildA2aAgentCard>[0];

  const card = (): Record<string, unknown> => buildA2aAgentCard(ctx, 84532);
  const caps = (): { extensions?: { uri: string }[] } =>
    card().capabilities as { extensions?: { uri: string }[] };

  it('carries the AP authority extension on the public card', () => {
    const uris = (caps().extensions ?? []).map((e) => e.uri);
    expect(uris.some((u) => u.includes('/a2a/authority/'))).toBe(true);
  });

  it('states that a bearer is an envelope and authority is re-checked per call', () => {
    const ext = (caps().extensions ?? []).find((e) => e.uri.includes('/a2a/authority/')) as
      | { params?: { bearerIsEnvelopeOnly?: boolean; reEvaluatedPerCall?: boolean; chain?: string } }
      | undefined;
    expect(ext?.params?.bearerIsEnvelopeOnly).toBe(true);
    expect(ext?.params?.reEvaluatedPerCall).toBe(true);
    // Chain-scoped, so a peer resolves the delegation against the right chain rather than guessing.
    expect(ext?.params?.chain).toBe('eip155:84532');
  });

  it('does not claim streaming or push it has not mounted', () => {
    const c = card().capabilities as { streaming: boolean; pushNotifications: boolean };
    expect(c.streaming).toBe(false);
    expect(c.pushNotifications).toBe(false);
  });
});


// spec 346 §5 — typed hosts + typed handles, next to the legacy single-label pattern (unchanged).
describe('typed hosts and handles (spec 346)', () => {
  const BASE = 'impact-agent.io';
  it('parseTypedAgentHost: single label is the person name; <label>.<type>.<base> is a typed root name', () => {
    expect(parseTypedAgentHost(`alice.${BASE}`, BASE)).toEqual({ label: 'alice', name: 'alice.me' });
    expect(parseTypedAgentHost(`discovery.registry.${BASE}`, BASE)).toEqual({ label: 'discovery.registry', name: 'discovery.registry' });
    expect(parseTypedAgentHost(`northern-colorado.team.${BASE}:443`, BASE)).toEqual({ label: 'northern-colorado.team', name: 'northern-colorado.team' });
    // not a type level: a name its parent's owner issued (spec 459 §4.7). It still has to resolve on chain.
    expect(parseTypedAgentHost(`a.b.${BASE}`, BASE)).toEqual({ label: 'a.b', name: 'a.b.me' });
    expect(parseTypedAgentHost(`a.b.c.${BASE}`, BASE)).toEqual({ label: 'a.b.c', name: 'a.b.c.me' });
    expect(parseTypedAgentHost(BASE, BASE)).toBeNull();
    expect(parseTypedAgentHost(`evil-${BASE}`, BASE)).toBeNull();
    // the parent may be passed explicitly — one parent, never a list
    expect(parseTypedAgentHost(`alice.${BASE}`, BASE, 'me')).toEqual({ label: 'alice', name: 'alice.me' });
    expect(agentNameForHandle('alice', 'me')).toBe('alice.me');
  });
  it('agentNameForHandle: legacy label, typed canonical, scoped (@ and path), legacy dotted; roots/type-nodes are subject-less', () => {
    expect(agentNameForHandle('alice')).toBe('alice.me');
    expect(agentNameForHandle('RPedersen.me')).toBe('rpedersen.me');
    expect(agentNameForHandle('vault.svc@richcanvas.org')).toBe('vault.svc@richcanvas.org');
    expect(agentNameForHandle('richcanvas.org/vault.svc')).toBe('vault.svc@richcanvas.org');
    expect(agentNameForHandle('field.ws@richcanvas.org')).toBe('field.workspace@richcanvas.org');
    expect(agentNameForHandle('alice.agent')).toBe('alice.agent');
    expect(agentNameForHandle('alice.impact')).toBeNull(); // a retired root is an unknown root — no name
    expect(agentNameForHandle('org')).toBe('org.me'); // a bare word is always a label under the bare root — typed roots are never addressed by a bare word
    expect(agentNameForHandle('svc.richcanvas.org')).toBeNull();
    expect(agentNameForHandle('alice.ai')).toBeNull();
    expect(agentNameForHandle('')).toBeNull();
  });
});

describe('typed hosts are one label and reverse cleanly (spec 346 §5, 2026-08-30)', () => {
  const base = 'faithnet.io';
  it('reads the type back off the label suffix', () => {
    expect(parseTypedAgentHost('fort-morgan-household-church.faithnet.io', base, 'me')).toEqual({ label: 'fort-morgan-household-church', name: 'fort-morgan-household.church' });
    expect(parseTypedAgentHost('northern-colorado-field-workspace.faithnet.io', base, 'me')).toEqual({ label: 'northern-colorado-field-workspace', name: 'northern-colorado-field.workspace' });
    // A legacy name whose LABEL ends in a type word keeps its own host; the resolver tries both readings.
    expect(parseTypedAgentHost('alice-home-church.faithnet.io', base, 'me')).toEqual({ label: 'alice-home-church', name: 'alice-home.church' });
  });
  it('a bare label is still a person/legacy name against the ordered roots', () => {
    expect(parseTypedAgentHost('alice.faithnet.io', base, 'me')).toEqual({ label: 'alice', name: 'alice.me' });
  });
  it('still serves the dotted hosts published before the change', () => {
    expect(parseTypedAgentHost('northern-colorado-field.workspace.faithnet.io', base, 'me')).toEqual({ label: 'northern-colorado-field.workspace', name: 'northern-colorado-field.workspace' });
  });
  it('round-trips hostForName → parseTypedAgentHost for every typed suffix', () => {
    for (const name of ['x.team', 'x.svc', 'x.workspace', 'x.treasury', 'x.registry', 'x.church', 'x.circle', 'x.org']) {
      const host = hostForName(name, base, ['me'])!;
      expect(host.split('.').length).toBe(3); // one label under the zone
      expect(parseTypedAgentHost(host, base, 'me')?.name).toBe(name);
    }
  });
});

describe('a zone move keeps already-published hosts parseable (spec 346 §5)', () => {
  const env = { A2A_PUBLIC_BASE_DOMAIN: 'faithnet.ai, faithnet.io' };
  it('publishes at the canonical zone and still serves the older one', () => {
    expect(a2aCanonicalDomain(env)).toBe('faithnet.ai');
    expect(a2aBaseDomains(env)).toEqual(['faithnet.ai', 'faithnet.io']);
    expect(hostForName('fort-morgan-household.church', a2aCanonicalDomain(env), ['me'])).toBe('fort-morgan-household-church.faithnet.ai');
    for (const zone of a2aBaseDomains(env)) {
      expect(parseTypedAgentHost(`fort-morgan-household-church.${zone}`, zone, 'me')?.name).toBe('fort-morgan-household.church');
    }
  });
  it('falls back to the packaged default when unset, and ignores empty entries', () => {
    expect(a2aCanonicalDomain({})).toBe('impact-agent.io');
    expect(a2aBaseDomains({ A2A_PUBLIC_BASE_DOMAIN: ' , ' })).toEqual(['impact-agent.io']);
  });
});

describe('the card advertises the agent\'s NAME on the edge path, not its DNS label', () => {
  it('uses the typed name so the handle resolves through the naming grammar', () => {
    const card = buildA2aAgentCard(
      { label: 'northern-colorado-field-workspace', name: 'northern-colorado-field.workspace', agent: `0x${'a'.repeat(40)}`, publicOrigin: 'https://northern-colorado-field-workspace.faithnet.ai' },
      34348,
      [],
      'https://edge.faithnet.io',
    ) as { supportedInterfaces: Array<{ url: string }> };
    expect(card.supportedInterfaces[0]!.url).toBe('https://edge.faithnet.io/api/a2a/northern-colorado-field.workspace');
  });
  it('falls back to the host origin when no edge is configured', () => {
    const card = buildA2aAgentCard(
      { label: 'alice', name: 'alice.me', agent: `0x${'b'.repeat(40)}`, publicOrigin: 'https://alice.faithnet.ai' },
      34348,
    ) as { supportedInterfaces: Array<{ url: string }> };
    expect(card.supportedInterfaces[0]!.url).toBe('https://alice.faithnet.ai/api/a2a');
  });
});

// spec 445 / NAME-8 — a host is CONFIRMED BY RECORDS: every reading of the label is resolved, and two holders is a
// refusal. The ordered walk this replaced served whichever reading came first, so a later typed claim
// (`alice-home.church`) took the host of an existing bare name (`alice-home-church.<root>`), or the reverse.
describe('host → agent is confirmed against the registry, and an ambiguous host is refused (spec 445 / NAME-8)', () => {
  const A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
  const B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as const;
  const env = { A2A_PUBLIC_BASE_DOMAIN: 'faithnet.ai', AGENT_NAME_PARENTS: 'me' };
  const reads = (held: Record<string, string>) => {
    const asked: string[] = [];
    return { asked, resolveName: async (name: string) => { asked.push(name); return (held[name] ?? null) as `0x${string}` | null; } };
  };

  it('a bare label is the person name under the bare root', async () => {
    const r = reads({ 'alice.me': A });
    expect(await resolveAgentByLabel('alice', env, 'https://alice.faithnet.ai', r)).toMatchObject({ label: 'alice', agent: A, name: 'alice.me' });
  });

  it('a `-<type>` label resolves EVERY reading — the typed name alone is served', async () => {
    const r = reads({ 'alice-home.church': A });
    const ctx = await resolveAgentByLabel('alice-home-church', env, 'https://x', r);
    expect(ctx).toMatchObject({ agent: A, name: 'alice-home.church' });
    expect(r.asked.sort()).toEqual(['alice-home-church.me', 'alice-home.church']); // both asked, not first-hit
  });

  it('two different agents holding one host ⇒ refused, holders listed, nobody served', async () => {
    const r = reads({ 'alice-home.church': A, 'alice-home-church.me': B });
    const ctx = await resolveAgentByLabel('alice-home-church', env, 'https://x', r);
    expect(ctx.agent).toBeNull();
    expect(ctx.name).toBeNull();
    expect(ctx.ambiguous?.map((h) => h.name).sort()).toEqual(['alice-home-church.me', 'alice-home.church']);
  });

  it('the same agent under both readings is one agent, not an ambiguity', async () => {
    const r = reads({ 'alice-home.church': A, 'alice-home-church.me': A });
    expect((await resolveAgentByLabel('alice-home-church', env, 'https://x', r)).agent).toBe(A);
  });

  it('a reserved label is the generic endpoint — it names no agent and is never read', async () => {
    const r = reads({ 'www.me': A });
    expect(await resolveAgentByLabel('www', env, 'https://x', r)).toMatchObject({ label: null, agent: null, name: null });
    expect(r.asked).toEqual([]);
  });

  it('an explicit typed handle is one name; an unregistered label keeps its first reading and no agent', async () => {
    const r = reads({ 'vault.svc': A });
    expect(await resolveAgentByLabel('vault.svc', env, 'https://x', r)).toMatchObject({ agent: A, name: 'vault.svc' });
    expect(await resolveAgentByLabel('nobody', env, 'https://x', r)).toMatchObject({ label: 'nobody', agent: null, name: 'nobody.me' });
  });

  it('a read that throws propagates — "could not read" is not "not registered"', async () => {
    await expect(resolveAgentByLabel('alice', env, 'https://x', { resolveName: async () => { throw new Error('rpc down'); } })).rejects.toThrow('rpc down');
  });

  it('a retired root left in the deployment\'s list is dropped, never hashed (the `.impact` root, 2026-11-10)', async () => {
    expect(nameParents({ AGENT_NAME_PARENTS: 'me,impact' })).toEqual(['me']);
    expect(nameParents({ AGENT_NAME_PARENTS: 'impact' })).toEqual(['me']);
    expect(nameParents({})).toEqual(['me']);
    const r = reads({ 'alice.me': A });
    await resolveAgentByLabel('alice', { ...env, AGENT_NAME_PARENTS: 'me,impact' }, 'https://x', r);
    expect(r.asked).toEqual(['alice.me']);
  });
});
