// aims-w2 brief H7 / H14 (spec 450 §9.4) — THE ONE PLAYBOOK LOADER on the new harness.
// Real inputs: the six definitions this deployment PINS (`.agentic/definitions/*`, digests in agentic.lock.json), the
// runtime's own loader (`loadPlaybookOutcome` → harness `createPlaybookLoader`, the real `isApproved` pin check), the
// real `withCurrentDefault`, and the real offer composition (`scopedActionTools`). The only stand-in is the registry
// fetch, which `withCurrentDefault` makes for the person-steward default.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadPlaybook as loadPlaybookPkg, applyAdapterPolicy } from '@agenticprimitives/harness';
import { definitionDigest, type AgentHarnessDefinitionV1 } from '@agenticprimitives/capability-claims';
import { loadPlaybookOutcome, loadPlaybook, playbookOrBare, PlaybookRefusedError, MISSING_ADAPTER_POLICY } from '../src/playbook-aliases.js';
import { clearPlaybookMemo } from '../src/playbook-follows-default.js';
import { scopedActionTools } from '../src/harness-run.js';
import lock from '../../../agentic.lock.json';

const ROOT = new URL('../../../', import.meta.url);
const pins = Object.entries((lock as { definitions: Record<string, { digest: string }> }).definitions);
const snapshot = (key: string) => JSON.parse(readFileSync(new URL(`.agentic/definitions/${key}.json`, ROOT), 'utf8')) as AgentHarnessDefinitionV1;
const assignment = (def: AgentHarnessDefinitionV1) => ({ type: 'ap.archetype-assignment.v1', archetypeId: def.archetypeId, archetypeVersion: def.archetypeVersion, definitionDigest: definitionDigest(def), definition: def });
const reader = (rec: unknown) => async (_s: string, rt: string) => (rt === 'archetype.assignment' ? rec : null);

beforeEach(() => { clearPlaybookMemo(); vi.stubGlobal('fetch', async () => new Response('registry not reachable in this test', { status: 503 })); });
afterEach(() => vi.unstubAllGlobals());

describe('H7 — every PINNED definition loads through the runtime loader (the pin bump must not strip a playbook)', () => {
  it("the policy is the rule, 'refuse', passed explicitly (the dated 'report' knob is gone)", () => {
    expect(MISSING_ADAPTER_POLICY).toBe('refuse');
  });
  for (const [key, pin] of pins) {
    // THE GUARD ON THE FLIP: a pinned definition with an act that declares no adapter would be REFUSED under 'refuse'
    // and its agents would run bare. This fails until the recompiled definitions (~/skills adapters republished) are
    // re-pinned — so the flip cannot merge ahead of the re-pin.
    it(`${key} (${pin.digest.slice(0, 10)}…) loads under 'refuse': every act declares its adapter`, async () => {
      const def = snapshot(key);
      expect(definitionDigest(def)).toBe(pin.digest);
      const out = await loadPlaybookOutcome(reader(assignment(def)), '0x00000000000000000000000000000000000000a1', () => {});
      expect(out.kind === 'refused' ? out.missingAdapters ?? [out.reason] : []).toEqual([]);
      expect(out.kind).toBe('loaded');
      if (out.kind !== 'loaded') return;
      expect(out.playbook.digest).toBe(pin.digest);
      expect(out.playbook.missingAdapters ?? []).toEqual([]);
    });
  }

  it('refuses the same approved playbook after one adapter is removed', async () => {
    const def = snapshot('agentic-trust/person-steward');
    const load = () => loadPlaybookPkg(reader(assignment(def)), '0xa1', () => {}, { isApproved: () => true, missingAdapter: 'refuse' });
    expect(await load()).not.toBeNull();
    const tool = def.tools.find(t => t.id === 'treasury.fund')!;
    expect(tool.adapter).toBeDefined();
    Reflect.deleteProperty(tool, 'adapter');
    expect(await load()).toBeNull();
  });
});

describe('H7 — a refusal is never "no playbook"', () => {
  it('an unpinned digest is REFUSED (not-approved), and the wrapper THROWS rather than answering null', async () => {
    const def = { ...snapshot('agentic-trust/person-steward'), instructions: 'a definition nobody pinned' };
    const out = await loadPlaybookOutcome(reader(assignment(def)), '0xa1', () => {});
    expect(out).toMatchObject({ kind: 'refused', reason: 'not-approved' });
    await expect(loadPlaybook(reader(assignment(def)), '0xa1', () => {})).rejects.toBeInstanceOf(PlaybookRefusedError);
    // A caller that runs on regardless says so through the named handler — and a bug is not read as "no playbook".
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await loadPlaybook(reader(assignment(def)), '0xa1', () => {}).catch(playbookOrBare('test'))).toBeNull();
    expect(err.mock.calls.some((c) => String(c[0]).includes('running WITHOUT the refused playbook'))).toBe(true);
    expect(() => playbookOrBare('test')(new TypeError('a bug'))).toThrow('a bug');
  });

  it('a record port that throws is REFUSED record-unreadable, not none', async () => {
    const out = await loadPlaybookOutcome(async () => { throw new Error('vault 503'); }, '0xa1', () => {});
    expect(out).toMatchObject({ kind: 'refused', reason: 'record-unreadable' });
  });

  it('NEGATIVE TWIN: no assignment record is the one bare-by-design answer', async () => {
    expect(await loadPlaybookOutcome(reader(null), '0xa1', () => {})).toEqual({ kind: 'none' });
    expect(await loadPlaybook(reader(null), '0xa1', () => {})).toBeNull();
  });
});

describe('H14 — the registry ahead of the pins leaves the snapshot standing', () => {
  it('a current default whose digest this deployment has not pinned is NOT followed', async () => {
    const pinned = snapshot('agentic-trust/person-steward');
    const ahead = { ...pinned, instructions: pinned.instructions + '\n(recompiled with adapters — not pinned yet)' };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ definition: ahead, digest: definitionDigest(ahead) }), { status: 200 }));
    const out = await loadPlaybookOutcome(reader(assignment(pinned)), '0xa1', () => {});
    expect(out.kind).toBe('loaded');
    if (out.kind === 'loaded') expect(out.playbook.digest).toBe(definitionDigest(pinned));
  });
});

describe('H7 — the adapter rule applies to the OFFER (built-ins included)', () => {
  const act = (id: string, adapter?: unknown) => ({ id, description: id, capability: { id, action: 'execute' }, risk: 'high', ...(adapter ? { adapter } : {}) });
  it("under 'refuse' an offered act without an adapter is withheld and named; twin: with an adapter it is offered", () => {
    const withAdapter = act('treasury.payment.execute', { verificationWindow: 'bounded', retry: 'never', cancellation: 'none' });
    const without = act('messaging.direct.send');
    const r = applyAdapterPolicy([withAdapter, without] as never, 'refuse');
    expect(r.offered.map((t) => t.id)).toEqual(['treasury.payment.execute']);
    expect(r.withheld).toEqual(['messaging.direct.send']);
    const rep = applyAdapterPolicy([withAdapter, without] as never, 'report');
    expect(rep.offered.map((t) => t.id)).toEqual(['treasury.payment.execute', 'messaging.direct.send']);
    expect(rep.missing).toContain('messaging.direct.send');
  });
  it("the runtime's bare offer under 'refuse' withholds nothing: every built-in act declares its adapter", () => {
    const bare = scopedActionTools(undefined, null);
    const r = applyAdapterPolicy(bare, MISSING_ADAPTER_POLICY);
    expect(r.missing).toEqual([]);
    expect(r.offered.length).toBe(bare.length);
    expect(r.withheld).toEqual([]);
  });
});

describe('spec 450 condition 6 / M17 — the census /health publishes is the loader\'s own policy and pinned set', () => {
  it('names the policy the loader runs under and every pinned digest, nothing else', async () => {
    const { playbookCensus } = await import('../src/playbook-aliases.js');
    const c = playbookCensus();
    expect(c.missingAdapter).toBe(MISSING_ADAPTER_POLICY);
    expect(c.pinned).toEqual(pins.map(([key, p]) => ({ key, digest: p.digest.toLowerCase() })).sort((a, b) => (a.key < b.key ? -1 : 1)));
    expect(Object.keys(c).sort()).toEqual(['missingAdapter', 'pinned']);
    // A digest outside the census is not one the loader approves (the census is the whole loadable set).
    const def = { ...snapshot('agentic-trust/person-steward'), instructions: 'not in the census' };
    expect(c.pinned.some((p) => p.digest === definitionDigest(def))).toBe(false);
    expect(await loadPlaybookOutcome(reader(assignment(def)), '0xa1', () => {})).toMatchObject({ kind: 'refused', reason: 'not-approved' });
  });
});
