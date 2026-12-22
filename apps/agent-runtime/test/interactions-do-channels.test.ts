// InteractionsDO board ops — reachable now that the DO has an injected seam (`InteractionsDeps`).
//
// The previous attempt at this file stubbed HTTP for the broker, GCP KMS, demo-mcp and the chain, and
// spent most of its length reconstructing production preconditions. That tests the stubs. `deps`
// replaces the two seams that actually matter — ERC-1271 verification and the vault tool call — so
// what runs here is the DO's own logic: the membership gate, topic visibility, posting, and the
// spec 340 W12 interaction view.
//
// The session gate is still REAL (see `interactions-do-gate.test.ts` for its own coverage): callers
// present ES256-signed tokens verified against a generated JWKS. Only the two external systems are
// injected, and production never passes `deps` — the Cloudflare binding constructs the DO with two
// arguments, so both fall through to the real implementations.
//
// THE GATE UNDER TEST is spec 322 §4: a caller is a member only if a CURRENT directory listing
// re-verifies its ERC-1271 proof AT GATE TIME. Index presence is never trust, because the index is
// writable under the execution grant — so the interesting test is the same listing ceasing to count
// the moment its proof stops verifying.

import { fixturePasskey, installPasskeyRpc } from './stubs/passkey-custody.js';
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { InteractionsDO, type InteractionsDeps } from '../src/interactions-do.js';
import { REQUIRED_SCOPES as SOURCE_REQUIRED_SCOPES } from '../src/interactions-do.js';
import { buildVaultRecordScopeCaveat, buildCaveat, encodeTimestampTerms, encodeValueTerms } from '@agenticprimitives/delegation';
import { privateReadsOf } from '@ap-home/shared/authority-observations';
import { testAuthorityEnv, stubChainClient, observedActReads, observedChecksFrom, observedWireChecksFrom, observedFromReadContract } from './helpers/observed-chain.js';
import { withRealAudit } from './helpers/audit-store.js';

const ORG = '0x1111111111111111111111111111111111111111';
const MEMBER = '0x2222222222222222222222222222222222222222';
const OUTSIDER = '0x9999999999999999999999999999999999999999';
const STEWARD = '0x3333333333333333333333333333333333333333';
const CHAIN = 84532;
const ACCESS_TS = '0x00000000000000000000000000000000000000e1';
const ACCESS_VAL = '0x00000000000000000000000000000000000000e2';
const BROKER_ISS = 'https://home.example.test';
const AUD = 'demo-sso';
const JWKS_URL = 'https://home.example.test/.well-known/jwks.json';
const KID = 'test-key-1';
const caip = (a: string) => `eip155:${CHAIN}:${a}`;

const b64url = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function brokerKey() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  return { privateKey: kp.privateKey, jwks: { keys: [{ ...jwk, kid: KID, alg: 'ES256', use: 'sig' }] } };
}

// The person's own Home session (an AgentSession). Before audit H-10 these ops also answered a relying app's id_token,
// which is what a bare `typ: JWT` token here was verified as; owner ops are the Home session's now.
async function mint(privateKey: CryptoKey, sub: string) {
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const si = `${b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: KID, typ: 'agent-session+jwt' })))}.${b64url(
    enc.encode(JSON.stringify({ iss: BROKER_ISS, aud: AUD, sub, iat: now, exp: now + 3600, jti: crypto.randomUUID(), assurance: 'onchain-confirmed', principal: { kind: 'passkey', id: fixturePasskey(sub), assurance: 'onchain-confirmed', role: 'custody-grade' } })),
  )}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, enc.encode(si));
  return `${si}.${b64url(new Uint8Array(sig))}`;
}

/** The principal's vault + the chain, as injected seams rather than HTTP stubs. */
interface World {
  records: Map<string, unknown>;
  /** Flip to make every ERC-1271 verification fail — "the proof no longer holds". */
  proofsValid: boolean;
  /** Flip to make DelegationManager.isRevoked answer true for every wire — "the grant was revoked". */
  revoked?: boolean;
}

function depsFor(w: World): InteractionsDeps {
  const ok = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  return {
    async erc1271() { return w.proofsValid; },
    async isRevoked() { return w.revoked === true; },
    // aims-w2 H2 — verifyWire's reads: the real observation cache (act class, so a flip is seen at once).
    authorityReads: observedActReads({ isValidSig: () => w.proofsValid, isRevoked: () => w.revoked === true }),
    async vaultTool(_grant, toolName, args) {
      const a = args as { recordType?: string; recordTypes?: string[]; data?: unknown };
      if (toolName === 'set_vault_record') { w.records.set(String(a.recordType), a.data); return ok({ ok: true }); }
      if (toolName === 'get_vault_records') {
        const out: Record<string, unknown> = {};
        for (const rt of a.recordTypes ?? []) if (w.records.has(rt)) out[rt] = w.records.get(rt);
        return ok({ ok: true, records: out });
      }
      if (toolName === 'get_vault_record') return ok({ ok: true, data: w.records.get(String(a.recordType)) ?? null });
      return ok({ ok: true, records: [...w.records.keys()].map((record_type) => ({ record_type, updated_at: '2026-08-02T00:00:00.000Z' })) });
    },
  };
}

// The grant must carry a CURRENT vault-record scope caveat: `grantIsCurrent` decodes it and requires
// every entry of REQUIRED_SCOPES. A grant missing one is "stale" and refused with 409 — which is the
// real mechanism by which a scope widening forces a steward re-enable, and worth building properly
// rather than stubbing past.
// IMPORTED, not copied. This list was a hand-kept duplicate, so widening the real one turned eleven
// tests red with `409` — which is the staleness mechanism working exactly as designed, reported as a
// test failure. Deriving it here means a scope widening is now a one-line change again.
const REQUIRED_SCOPES = [...SOURCE_REQUIRED_SCOPES];

const scopeCaveat = buildVaultRecordScopeCaveat([
  { server: 'demo-mcp', resources: REQUIRED_SCOPES, ops: ['read', 'write'] },
] as Parameters<typeof buildVaultRecordScopeCaveat>[0]);

const grantWire = {
  delegator: ORG, delegate: '0x4444444444444444444444444444444444444444',
  authority: `0x${'0'.repeat(64)}`,
  caveats: [{ enforcer: scopeCaveat.enforcer, terms: scopeCaveat.terms, args: '0x' }],
  salt: '0', signature: `0x${'ab'.repeat(65)}`,
};

let jwks: unknown;
let signer: CryptoKey;
let restoreFetch: () => void;
let w: World;
let doInstance: InteractionsDO;

beforeAll(async () => {
  const k = await brokerKey();
  jwks = k.jwks;
  signer = k.privateKey;
});

beforeEach(async () => {
  w = { records: new Map(), proofsValid: true };
  const original = globalThis.fetch;
  // The session gate checks both the broker JWKS and the original account's passkey.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url);
    if (url.includes('jwks')) return new Response(JSON.stringify(jwks), { status: 200, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  installPasskeyRpc(CHAIN, [MEMBER, OUTSIDER, STEWARD]);
  restoreFetch = () => { globalThis.fetch = original; };

  const m = new Map<string, unknown>();
  m.set('state', { grant: grantWire });
  doInstance = new InteractionsDO(
    { storage: {
      async get(k: string) { return m.get(k); },
      async put(k: string, v: unknown) { m.set(k, v); },
      async delete(k: string) { m.delete(k); },
    } } as unknown as DurableObjectState,
    withRealAudit({ RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), MCP_URL: 'https://mcp.example.test',
      DELEGATION_MANAGER: testAuthorityEnv.DELEGATION_MANAGER, TIMESTAMP_ENFORCER: ACCESS_TS, VALUE_ENFORCER: ACCESS_VAL,
      BROKER_ISS, BROKER_JWKS_URL: JWKS_URL, DEMO_SSO_AUD: AUD }) as unknown as ConstructorParameters<typeof InteractionsDO>[1],
    depsFor(w),
  );
});

afterEach(() => restoreFetch());

// THE ORGANIZATION'S SIDE of a membership (2026-11-18): `org.recordMembership` needs the org's member-access grant to the
// member (or their stewardship). The suites below are about what the record SAYS, so they present a marked grant that
// this stub admits; every other wire still goes to the real `hasMemberAccess` (its own gate tests cover it), and the
// refusals are pinned in 'org.recordMembership needs the organization's side'.
const MAD = { delegator: ORG, delegate: MEMBER, authority: `0x${'0'.repeat(64)}`, caveats: [], salt: '1', signature: '0xmember-access-for-tests' };
beforeEach(() => {
  const d = doInstance as unknown as { hasMemberAccess: (p: string, s: string, w: unknown) => Promise<boolean> };
  const real = d.hasMemberAccess.bind(doInstance);
  d.hasMemberAccess = async (p, sa, wire) => {
    const x = wire as { signature?: string; delegator?: string; delegate?: string } | undefined;
    if (x?.signature === MAD.signature) return x.delegator?.toLowerCase() === p.toLowerCase() && x.delegate?.toLowerCase() === sa.toLowerCase();
    return real(p, sa, wire);
  };
});

describe("org.recordMembership needs the organization's side", () => {
  const record = { memberAgent: MEMBER, organizationAgent: ORG, roleAssignment: { materializedByDelegation: { delegate: ORG, delegator: MEMBER } } };
  it("REFUSES the member's own delegation alone, and writes nothing", async () => {
    seedListing('Alice', MEMBER);
    const r = await call('org.recordMembership', MEMBER, { record });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { code?: string }).code).toBe('not_admitted');
    expect(w.records.has(`org.membership:member:${MEMBER}`)).toBe(false);
  });
  it('REFUSES a member-access grant made out to someone else, or one that does not verify', async () => {
    seedListing('Alice', MEMBER);
    expect((await call('org.recordMembership', MEMBER, { record, memberAccess: { ...MAD, delegate: OUTSIDER } })).status).toBe(403);
    // Any other wire goes through the REAL gate: one with no record scope is not member-access, and is refused.
    expect((await call('org.recordMembership', MEMBER, { record, memberAccess: { ...MAD, signature: `0x${'ab'.repeat(65)}` } })).status).toBe(403);
    expect(w.records.has(`org.membership:member:${MEMBER}`)).toBe(false);
  });
  it("records with the organization's grant, or with the member's verified stewardship", async () => {
    seedListing('Alice', MEMBER);
    expect((await call('org.recordMembership', MEMBER, { record, memberAccess: MAD })).status).toBe(200);
    w.records.delete(`org.membership:member:${MEMBER}`);
    (doInstance as unknown as { isSteward: (p: string, s: string, w: unknown) => Promise<boolean> }).isSteward = async (_p, _s, wire) => (wire as { signature?: string } | undefined)?.signature === '0xstewardship';
    expect((await call('org.recordMembership', MEMBER, { record, stewardship: { signature: '0xforged' } })).status).toBe(403);
    expect((await call('org.recordMembership', MEMBER, { record, stewardship: { signature: '0xstewardship' } })).status).toBe(200);
  });
});

function accessWire(member = MEMBER, resource = 'vault:org.profile', ttl = 3600) {
  return {
    delegator: ORG, delegate: member, authority: '0x' + 'f'.repeat(64),
    caveats: [
      buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: [resource], ops: ['read'] }]),
      buildCaveat(ACCESS_TS, encodeTimestampTerms(0, Math.floor(Date.now() / 1000) + ttl)),
      buildCaveat(ACCESS_VAL, encodeValueTerms(0n)),
    ],
    salt: '15', signature: '0x' + 'ab'.repeat(65),
  };
}

function seedListing(displayName: string, subject: string) {
  w.records.set('org.invite:agent:' + subject.toLowerCase(), { delegation: accessWire(subject) });
  const rows = (w.records.get('directory.data') as unknown[]) ?? [];
  w.records.set('directory.data', [...rows, {
    listing: {
      subject: caip(subject), displayName,
      publishedAt: new Date(Date.now() - 60_000).toISOString(),
      proof: { signature: `0x${'cd'.repeat(65)}` },
    },
  }]);
}

function seedOpenTopic(id = 'conv_abc') {
  w.records.set('conversation.index', [{
    descriptor: {
      version: 'ap.conversation.v1', id, owner: caip(ORG), title: 'General',
      participants: [caip(ORG)], participantPolicy: 'open-to-context',
      contextRefs: [{ kind: 'community', id: ORG.toLowerCase() }],
      createdAt: '2026-08-01T00:00:00.000Z',
    },
    title: 'General', createdBy: caip(ORG), messages: [], participationPolicy: 'open',
  }]);
}

async function call(op: string, asSa: string, extra: Record<string, unknown> = {}) {
  const token = await mint(signer, caip(asSa));
  return doInstance.fetch(new Request(`https://do.test/interactions/${ORG}/${op}`, {
    method: 'POST',
    body: JSON.stringify({ session: token, ...extra }),
    headers: { 'Content-Type': 'application/json', authorization: `Bearer ${token}` },
  }));
}

describe('NEW-H3 private reads check the organization grant beyond the listing memo', () => {
  it.each(['channels.list', 'channels.read', 'directory.list'])('%s shares observations but stops on revocation without a tombstone', async op => {
    seedListing('Alice', MEMBER);
    seedOpenTopic();
    let now = Date.now();
    let polls = 0;
    const reads = privateReadsOf(testAuthorityEnv, {
      client: stubChainClient({ isValidSig: () => true, isRevoked: () => { polls++; return !!w.revoked; } }),
      now: () => now,
    });
    (doInstance as unknown as { authorityReads: () => typeof reads }).authorityReads = () => reads;
    const read = () => call(op, MEMBER, { channelId: 'conv_abc' });
    expect((await read()).status).toBe(200);
    expect((await read()).status).toBe(200);
    expect(polls).toBe(1);
    w.revoked = true;
    now += 13_000;
    expect((await read()).status).toBe(403);
    expect(polls).toBe(2);
  });

  it('honors a steward removal for a legacy listing even if the member retains a live wire', async () => {
    seedListing('Alice', MEMBER);
    const memberAccess = accessWire();
    expect((await call('channels.list', MEMBER, { memberAccess })).status).toBe(200);
    (doInstance as unknown as { isSteward: (org: string, person: string) => Promise<boolean> }).isSteward =
      async (_, person) => person === OUTSIDER;
    expect((await call('directory.remove', OUTSIDER, { subject: MEMBER })).status).toBe(200);
    expect((await call('channels.list', MEMBER, { memberAccess })).status).toBe(403);
  });

  it('requires evidence even for a valid listing and rechecks the forwarded private link', async () => {
    seedListing('Alice', MEMBER);
    w.records.delete('org.invite:agent:' + MEMBER);
    const read = (readMemberAccess?: unknown) => call('directory.list', MEMBER, { readMemberAccess });
    expect((await read()).status).toBe(403);
    expect((await read(accessWire())).status).toBe(200);
    expect((await read(accessWire(OUTSIDER))).status).toBe(403);
    expect((await read(accessWire(MEMBER, 'vault:content.catalog'))).status).toBe(403);
    expect((await read(accessWire(MEMBER, 'vault:org.profile', -1))).status).toBe(403);
    expect((await read(accessWire(MEMBER, 'vault:directory.data'))).status).toBe(200);
    expect((await read({})).status).toBe(403);
    const reads = observedActReads({ isValidSig: () => true, isRevoked: () => { throw new Error('unavailable'); } });
    (doInstance as unknown as { authorityReads: () => typeof reads }).authorityReads = () => reads;
    expect((await read(accessWire())).status).toBe(403);
  });
});

describe('membership is a re-verified proof, not an index entry (spec 322 §4)', () => {
  it('REFUSES a caller with no directory listing', async () => {
    const r = await call('channels.list', OUTSIDER);
    expect(r.status).toBe(403);
    expect((await r.json() as { error: string }).error).toMatch(/join this community first/);
  });

  // THE gate. The listing is present and current; only the ERC-1271 proof stops verifying. The index
  // is writable under the execution grant, so presence alone must never be trust.
  it('REFUSES a listed member whose proof no longer verifies', async () => {
    seedListing('Alice', MEMBER);
    w.proofsValid = false;
    expect((await call('channels.list', MEMBER)).status).toBe(403);
  });

  it('ADMITS a listed member whose proof verifies, and answers with their name', async () => {
    seedListing('Alice', MEMBER);
    const r = await call('channels.list', MEMBER);
    expect(r.status).toBe(200);
    const out = await r.json() as { ok: boolean; you: string };
    expect(out.ok).toBe(true);
    expect(out.you).toBe('Alice');
  });

  // One member's listing does not admit another's session: the gate matches on the SESSION's subject,
  // not on "some valid listing exists in this org".
  it('REFUSES an outsider even when someone else is listed', async () => {
    seedListing('Alice', MEMBER);
    expect((await call('channels.list', OUTSIDER)).status).toBe(403);
  });

  it('a listed member may set an org-local name, and that is how they are known', async () => {
    seedListing('Alice', MEMBER);
    const set = await call('directory.setLocalName', MEMBER, { displayName: 'Ali in Outreach' });
    expect(set.status).toBe(200);
    expect((await set.json() as { you: string }).you).toBe('Ali in Outreach');
    const listed = await (await call('channels.list', MEMBER)).json() as { you: string };
    expect(listed.you).toBe('Ali in Outreach');
  });

  it('REFUSES an address as a local name', async () => {
    seedListing('Alice', MEMBER);
    const r = await call('directory.setLocalName', MEMBER, { displayName: MEMBER });
    expect(r.status).toBe(400);
    expect((await r.json() as { code: string }).code).toBe('local_name_required');
  });

  it('REFUSES an outsider setting a local name', async () => {
    expect((await call('directory.setLocalName', OUTSIDER, { displayName: 'Eve' })).status).toBe(403);
  });
});

describe('topics are served as the Interactions they are (spec 340 W12)', () => {
  beforeEach(() => {
    seedListing('Alice', MEMBER);
    seedOpenTopic();
  });

  it('every topic carries its interaction view', async () => {
    const out = await (await call('channels.list', MEMBER)).json() as {
      channels: Array<{ title: string; interaction?: { interactionId: string; profileVersion: string } }>;
    };
    // The seeded topic plus the DEFAULTED "Welcome" topic every board opens with.
    expect(out.channels).toHaveLength(2);
    const seeded = out.channels.find((c) => c.interaction?.interactionId === 'ixn_conv_conv_abc');
    expect(seeded?.interaction?.profileVersion).toBe('direct/1.0.0');
    expect(out.channels.some((c) => c.title === 'Welcome')).toBe(true);
  });

  // Every board opens with a Welcome topic — created on first read, once, by the organization itself.
  it('a board is DEFAULTED with a Welcome topic, created once', async () => {
    const first = await (await call('channels.list', MEMBER)).json() as { channels: Array<{ title: string; createdBy?: string }> };
    const second = await (await call('channels.list', MEMBER)).json() as { channels: Array<{ title: string }> };
    expect(first.channels.filter((c) => c.title === 'Welcome')).toHaveLength(1);
    expect(second.channels.filter((c) => c.title === 'Welcome')).toHaveLength(1);
  });

  // The W12 claim, end to end through the live route: an OPEN topic derives membership and stores no
  // participant list, so there is no per-topic copy of the org roster to go stale.
  it('an OPEN topic derives participation and stores no member list', async () => {
    const out = await (await call('channels.list', MEMBER)).json() as {
      channels: Array<{ interaction: { participationMode: string; participations: unknown[] } }>;
    };
    expect(out.channels[0]?.interaction.participationMode).toBe('derived');
    expect(out.channels[0]?.interaction.participations).toEqual([]);
  });

  it('the org custodies its own topics', async () => {
    const out = await (await call('channels.list', MEMBER)).json() as {
      channels: Array<{ interaction: { principal: string } }>;
    };
    expect(out.channels[0]?.interaction.principal).toBe(caip(ORG));
  });

  // The view is a PROJECTION computed on read from what the board already stores, so it never lands in
  // the vault. A stored copy is exactly what W12 exists to avoid — this asserts none appears.
  it('is NOT persisted — the vault gains no interaction record', async () => {
    await call('channels.list', MEMBER);
    for (const key of w.records.keys()) expect(key).not.toContain('interaction');
  });

  // The interaction view rides the same visibility gate as the topic itself: no membership, no topics,
  // and therefore no interaction ids leaked to a non-member.
  it('leaks no interaction to a non-member', async () => {
    const r = await call('channels.list', OUTSIDER);
    expect(r.status).toBe(403);
    expect(await r.text()).not.toContain('ixn_');
  });
});

describe('the injected seam is an injection point, not a bypass', () => {
  // Production constructs the DO with two arguments, so `deps` is undefined and both seams fall
  // through to the real chain read and the real bound-mint vault transport. Asserted because a seam
  // that could be reached from config would be a way to turn off ERC-1271 verification in production.
  it('a DO built without deps does not take the injected path', async () => {
    const m = new Map<string, unknown>();
    m.set('state', { grant: grantWire });
    const prod = new InteractionsDO(
      { storage: {
        async get(k: string) { return m.get(k); },
        async put(k: string, v: unknown) { m.set(k, v); },
        async delete(k: string) { m.delete(k); },
      } } as unknown as DurableObjectState,
      withRealAudit({ RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), MCP_URL: 'https://mcp.example.test',
        BROKER_ISS, BROKER_JWKS_URL: JWKS_URL, DEMO_SSO_AUD: AUD }) as unknown as ConstructorParameters<typeof InteractionsDO>[1],
    );
    const token = await mint(signer, caip(MEMBER));
    const r = await prod.fetch(new Request(`https://do.test/interactions/${ORG}/channels.list`, {
      method: 'POST', body: JSON.stringify({ session: token }), headers: { authorization: `Bearer ${token}` },
    }));
    // It reaches the REAL vault transport, which is unconfigured here and fails closed — the point
    // being that it did not silently use the test double.
    expect([409, 500, 503]).toContain(r.status);
  });
});

// THE ROOM SAYS SO — a membership recorded in the organization's vault is announced in its Welcome topic
// by the organization itself. The line is narration, never authority: the membership record is what the
// substrate reads, and a board that could not be written would never fail the membership.
describe('the Welcome topic narrates arrivals', () => {
  it('recording a membership posts a "joined" line, authored by the organization', async () => {
    seedListing('Alice', MEMBER);
    const r = await call('org.recordMembership', MEMBER, { memberAccess: MAD,
      record: {
        memberAgent: MEMBER, organizationAgent: ORG,
        roleAssignment: { materializedByDelegation: { delegate: ORG, delegator: MEMBER } },
      },
    });
    expect(r.status).toBe(200);
    const index = w.records.get('conversation.index') as Array<{ descriptor: { id: string }; title: string }>;
    const welcome = index.find((c) => c.title === 'Welcome');
    expect(welcome).toBeDefined();
    const messages = w.records.get(`conversation.topic:${welcome!.descriptor.id}`) as Array<{ envelope: { from: string; body?: { authorName?: string } } }>;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.envelope.from).toBe(caip(ORG));
    // The body is sealed in the org's body store (base64 under the topic's body resource) — it reads "joined".
    const bodies = [...w.records.values()]
      .filter((v): v is { b64: string } => !!v && typeof (v as { b64?: unknown }).b64 === 'string')
      .map((v) => Buffer.from(v.b64, 'base64').toString('utf8'));
    expect(bodies.some((b) => /joined\./.test(b))).toBe(true);
  });
});

// A MEMBERSHIP ENDS IN THE ORGANIZATION'S OWN RECORD (spec 324 §11) — leaving or removal stamps `endedAt` on the record
// and keeps it; nobody else may end it. Before this, a removed member stayed on the org agent's roster and an invitation
// back was refused as "already holds organization membership".
describe('org.endMembership', () => {
  const record = { memberAgent: MEMBER, organizationAgent: ORG, roleAssignment: { materializedByDelegation: { delegate: ORG, delegator: MEMBER } } };
  it('the member ends their own; the record is kept and stamped', async () => {
    seedListing('Alice', MEMBER);
    expect((await call('org.recordMembership', MEMBER, { memberAccess: MAD, record })).status).toBe(200);
    const r = await call('org.endMembership', MEMBER, { member: MEMBER });
    expect(r.status).toBe(200);
    const kept = w.records.get(`org.membership:member:${MEMBER}`) as { endedAt?: string; endReason?: string; memberAgent: string };
    expect(kept.memberAgent).toBe(MEMBER);
    expect(kept.endedAt).toBeTruthy();
    expect(kept.endReason).toBe('left');
  });
  it('a stranger cannot end somebody else\'s membership', async () => {
    seedListing('Alice', MEMBER);
    await call('org.recordMembership', MEMBER, { memberAccess: MAD, record });
    const r = await call('org.endMembership', OUTSIDER, { member: MEMBER });
    expect(r.status).toBe(403);
    expect((w.records.get(`org.membership:member:${MEMBER}`) as { endedAt?: string }).endedAt).toBeUndefined();
  });
});

// A ROLE ON A MEMBERSHIP (spec 427 §3) — what somebody does here, stated by the organization and recorded on the
// membership the member writes. The member cannot choose it; a steward may change it; the member may read their own.
// Nothing reads it as authority, which is why nothing below is a gate test.
describe('a role on a membership (spec 427)', () => {
  const offer = {
    type: 'ap.org.role-offer.v1', roleDefinitionId: `roledef:${ORG}:field-worker@1`, name: 'Field worker',
    description: 'Records the work among a people.', scope: 'team', accessRole: 'field-recorder',
    skillPackRefs: [{ context: 'field-operations', archetype: 'role-field-worker' }],
  };
  const lead = { ...offer, roleDefinitionId: `roledef:${ORG}:team-lead@1`, name: 'Team lead', accessRole: 'community-steward', skillPackRefs: [{ context: 'field-operations', archetype: 'role-team-lead' }] };
  const wire = { delegate: ORG, delegator: MEMBER };
  const base = { type: 'ap.org.membership.v1', memberAgent: MEMBER, organizationAgent: ORG };
  const stored = () => w.records.get(`org.membership:member:${MEMBER}`) as { roleAssignment: Record<string, unknown>; endedAt?: string };
  const invited = (orgRole?: unknown) => w.records.set(`org.invite:agent:${MEMBER}`, { delegation: {}, status: 'pending', invitedBy: STEWARD, ...(orgRole ? { orgRole } : {}) });

  it('records the role ON THE INVITATION, whatever the member sent', async () => {
    seedListing('Alice', MEMBER);
    invited(offer);
    const r = await call('org.recordMembership', MEMBER, { memberAccess: MAD, record: { ...base, roleAssignment: { assignedRole: 'member', materializedByDelegation: wire, householdRole: 'parent' } } });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, role: 'field-worker', roleName: 'Field worker', roleFrom: 'invitation' });
    const ra = stored().roleAssignment;
    expect(ra).toMatchObject({ assignedRole: 'field-worker', roleDefinitionId: offer.roleDefinitionId, roleName: 'Field worker', scope: 'team', accessRole: 'field-recorder', assignedBy: STEWARD, householdRole: 'parent' });
    expect(ra.skillPackRefs).toEqual(offer.skillPackRefs);
    expect(ra.materializedByDelegation).toEqual(wire);
  });

  it('with no role offered, a member is a member', async () => {
    seedListing('Alice', MEMBER);
    invited();
    const r = await call('org.recordMembership', MEMBER, { memberAccess: MAD, record: { ...base, roleAssignment: { materializedByDelegation: wire } } });
    expect(r.status).toBe(200);
    expect(stored().roleAssignment.assignedRole).toBe('member');
    expect(stored().roleAssignment.roleDefinitionId).toBeUndefined();
  });

  it('REFUSES a role the organization did not offer — and writes nothing', async () => {
    seedListing('Alice', MEMBER);
    invited(offer);
    const r = await call('org.recordMembership', MEMBER, { memberAccess: MAD, record: { ...base, roleAssignment: { assignedRole: 'team-lead', roleDefinitionId: lead.roleDefinitionId, materializedByDelegation: wire } } });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { code: string }).code).toBe('role_not_offered');
    expect(w.records.has(`org.membership:member:${MEMBER}`)).toBe(false);
    // …and with no invitation at all, a claimed role is the same refusal.
    w.records.delete(`org.invite:agent:${MEMBER}`);
    const r2 = await call('org.recordMembership', MEMBER, { memberAccess: MAD, record: { ...base, roleAssignment: { assignedRole: 'field-worker', materializedByDelegation: wire } } });
    expect(r2.status).toBe(403);
  });

  it('invite.put refuses an offer carrying anything but ids and words', async () => {
    // The bridge gate admits nobody here; what is under test is the parse — exercised through the pure module in
    // `org-role.test.ts` — so this only pins that a stored offer the object cannot parse offers NO role.
    seedListing('Alice', MEMBER);
    invited({ ...offer, delegation: { delegate: MEMBER } });
    const r = await call('org.recordMembership', MEMBER, { memberAccess: MAD, record: { ...base, roleAssignment: { materializedByDelegation: wire } } });
    expect(r.status).toBe(200);
    expect(stored().roleAssignment.assignedRole).toBe('member');
  });

  it('the member reads their OWN record, without the delegation; nobody reads another\'s', async () => {
    seedListing('Alice', MEMBER);
    invited(offer);
    await call('org.recordMembership', MEMBER, { memberAccess: MAD, record: { ...base, roleAssignment: { materializedByDelegation: wire } } });
    const mine = (await (await call('org.membership.mine', MEMBER)).json()) as { membership: { roleAssignment: Record<string, unknown> } | null; offer: { name: string; skillPackRefs: unknown[] } | null; ended: boolean };
    expect(mine.membership?.roleAssignment.assignedRole).toBe('field-worker');
    expect(mine.membership?.roleAssignment.materializedByDelegation).toBeUndefined();
    expect(mine.offer).toMatchObject({ name: 'Field worker', skillPackRefs: offer.skillPackRefs });
    expect(mine.ended).toBe(false);
    // The key is derived from the session: a `member` in the body names nobody.
    const other = (await (await call('org.membership.mine', OUTSIDER, { member: MEMBER })).json()) as { membership: unknown };
    expect(other.membership).toBeNull();
  });

  it('a member cannot set a role — their own or anybody\'s', async () => {
    seedListing('Alice', MEMBER);
    invited(offer);
    await call('org.recordMembership', MEMBER, { memberAccess: MAD, record: { ...base, roleAssignment: { materializedByDelegation: wire } } });
    expect((await call('org.setMemberRole', MEMBER, { member: MEMBER, orgRole: lead })).status).toBe(403);
    expect((await call('org.setMemberRole', OUTSIDER, { member: MEMBER, orgRole: lead, stewardship: { delegator: ORG, delegate: OUTSIDER, caveats: [], salt: '1', signature: '0xdead' } })).status).toBe(403);
    expect(stored().roleAssignment.assignedRole).toBe('field-worker');
  });

  it('a steward changes the role: the delegation is kept, and a re-run of the join does not undo it', async () => {
    seedListing('Alice', MEMBER);
    invited(offer);
    await call('org.recordMembership', MEMBER, { memberAccess: MAD, record: { ...base, roleAssignment: { materializedByDelegation: wire, kinRelation: 'spouse' } } });
    // The steward gate is `isSteward` (wire shape + chain liveness), covered by the gate tests; here it is admitted.
    (doInstance as unknown as { isSteward: () => Promise<boolean> }).isSteward = async () => true;
    const bad = await call('org.setMemberRole', STEWARD, { member: MEMBER, orgRole: { ...lead, tools: ['x'] } });
    expect(bad.status).toBe(400);
    const r = await call('org.setMemberRole', STEWARD, { member: MEMBER, orgRole: lead });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, role: 'team-lead', roleName: 'Team lead', previous: 'field-worker', changed: true });
    expect(stored().roleAssignment).toMatchObject({ assignedRole: 'team-lead', accessRole: 'community-steward', assignedBy: STEWARD, materializedByDelegation: wire, kinRelation: 'spouse' });
    expect(stored().roleAssignment.roleSetAt).toBeTruthy();
    // The join again (an idempotent ceremony): the steward's role stands over the invitation's.
    const again = await call('org.recordMembership', MEMBER, { memberAccess: MAD, record: { ...base, roleAssignment: { materializedByDelegation: wire } } });
    expect(await again.json()).toMatchObject({ role: 'team-lead', roleFrom: 'steward' });
    expect(stored().roleAssignment.assignedRole).toBe('team-lead');
    // `orgRole: null` is the plain member again.
    const plain = await call('org.setMemberRole', STEWARD, { member: MEMBER, orgRole: null });
    expect(await plain.json()).toMatchObject({ role: 'member', previous: 'team-lead' });
    expect(stored().roleAssignment.roleDefinitionId).toBeUndefined();
    expect(stored().roleAssignment.materializedByDelegation).toEqual(wire);
  });

  it('the roster shows the role the ORGANIZATION records, beside the listing — never the word a member put on it', async () => {
    seedListing('Alice', MEMBER);
    seedListing('Olive', OUTSIDER);
    invited(offer);
    await call('org.recordMembership', MEMBER, { memberAccess: MAD, record: { ...base, roleAssignment: { materializedByDelegation: wire } } });
    const body = (await (await call('directory.list', MEMBER, { readMemberAccess: accessWire() })).json()) as { listings: Array<{ listing: { subject: string; orgRole?: string }; role?: { assignedRole: string; roleName?: string } }> };
    const alice = body.listings.find((l) => l.listing.subject === caip(MEMBER));
    const olive = body.listings.find((l) => l.listing.subject === caip(OUTSIDER));
    expect(alice?.role).toMatchObject({ assignedRole: 'field-worker', roleName: 'Field worker' });
    expect(alice?.listing.orgRole).toBeUndefined();
    expect(olive?.role).toBeUndefined();
    // An ended membership has no role on the roster.
    await call('org.endMembership', MEMBER, { member: MEMBER });
  });

  it('a role hangs on a membership: none, or an ended one, takes no role', async () => {
    (doInstance as unknown as { isSteward: () => Promise<boolean> }).isSteward = async () => true;
    expect((await call('org.setMemberRole', STEWARD, { member: MEMBER, orgRole: lead })).status).toBe(404);
    seedListing('Alice', MEMBER);
    await call('org.recordMembership', MEMBER, { memberAccess: MAD, record: { ...base, roleAssignment: { materializedByDelegation: wire } } });
    await call('org.endMembership', MEMBER, { member: MEMBER });
    expect((await call('org.setMemberRole', STEWARD, { member: MEMBER, orgRole: lead })).status).toBe(409);
    const mine = (await (await call('org.membership.mine', MEMBER)).json()) as { ended: boolean };
    expect(mine.ended).toBe(true);
  });
});

// A GOVERNED WORKSPACE'S BOARD ADMITS ITS GOVERNOR'S MEMBERS (spec 424; the owner's rule, 2026-10-02). A workspace
// holds no members — they belong to the organization that governs it — so the workspace's own records never name
// one. Before this, a member could read the workspace (through the governor) and never open a topic on its board:
// the Ask refused every non-steward with "join this community first". The workspace asks its governor, in-Worker.
describe('a governed workspace admits members of its governing organization', () => {
  const WS = '0x5555555555555555555555555555555555555555';
  const MARKER = 'test-internal-marker';
  let orgWorld: World;
  let wsWorld: World;
  let wsDo: InteractionsDO;

  const DM = '0x7777777777777777777777777777777777777777';
  const TS = '0x7777777777777777777777777777777777777701';
  const VAL = '0x7777777777777777777777777777777777777702';
  let requireMandate = false;
  /** The governor → workspace OPERATING grant (spec 344 §2.1), shaped as the Home issues it. */
  const mandate = (opts: { from?: string; to?: string; validUntil?: number } = {}) => {
    const ts = buildCaveat(TS as `0x${string}`, encodeTimestampTerms(0, opts.validUntil ?? Math.floor(Date.now() / 1000) + 3600));
    const val = buildCaveat(VAL as `0x${string}`, encodeValueTerms(0n));
    const scope = buildVaultRecordScopeCaveat([
      { server: 'demo-mcp', resources: [`vault:workspace:${WS}`], ops: ['read', 'write'] },
      { server: 'demo-mcp', resources: ['vault:org.membership:member:*'], ops: ['read'] },
    ] as Parameters<typeof buildVaultRecordScopeCaveat>[0]);
    return {
      delegator: opts.from ?? ORG, delegate: opts.to ?? WS, authority: `0x${'f'.repeat(64)}`,
      caveats: [ts, val, scope].map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: '0x' })),
      salt: '7', signature: `0x${'ef'.repeat(65)}`,
    };
  };
  // Each object holds ITS OWN principal's grant: an object holding someone else's is refused (isOwnPrincipal).
  const mkDo = (world: World, interactions: unknown, principal: string = ORG) => {
    const m = new Map<string, unknown>();
    m.set('state', { grant: { ...grantWire, delegator: principal } });
    return new InteractionsDO(
      { storage: {
        async get(k: string) { return m.get(k); },
        async put(k: string, v: unknown) { m.set(k, v); },
        async delete(k: string) { m.delete(k); },
      } } as unknown as DurableObjectState,
      withRealAudit({ RPC_URL: 'https://rpc.example.test', CHAIN_ID: String(CHAIN), MCP_URL: 'https://mcp.example.test',
        BROKER_ISS, BROKER_JWKS_URL: JWKS_URL, DEMO_SSO_AUD: AUD, A2A_INTERNAL_MARKER: MARKER,
        DELEGATION_MANAGER: DM, TIMESTAMP_ENFORCER: TS, VALUE_ENFORCER: VAL,
        ...(requireMandate ? { WORKSPACE_GOVERNOR_MANDATE: 'required' } : {}),
        INTERACTIONS: interactions }) as unknown as ConstructorParameters<typeof InteractionsDO>[1],
      depsFor(world),
    );
  };

  beforeEach(() => {
    requireMandate = false;
    orgWorld = { records: new Map(), proofsValid: true };
    wsWorld = { records: new Map(), proofsValid: true };
    const orgDo = mkDo(orgWorld, undefined);
    const ns = { idFromName: (n: string) => n, get: (id: string) => ({ fetch: (r: Request) => (id === ORG.toLowerCase() ? orgDo.fetch(r) : Promise.resolve(new Response('{}', { status: 404 }))) }) };
    wsDo = mkDo(wsWorld, ns, WS);
    wsWorld.records.set('workspace.governor', { governedBy: ORG });
  });

  async function wsCall(op: string, asSa: string) {
    const token = await mint(signer, caip(asSa));
    return wsDo.fetch(new Request(`https://do.test/interactions/${WS}/${op}`, {
      method: 'POST', body: JSON.stringify({ session: token }),
      headers: { 'Content-Type': 'application/json', authorization: `Bearer ${token}` },
    }));
  }

  it('ADMITS a member listed on the governor, by the name the governor knows', async () => {
    orgWorld.records.set('directory.data', [{ listing: {
      subject: caip(MEMBER), displayName: 'Naomi', publishedAt: new Date(Date.now() - 60_000).toISOString(),
      proof: { signature: `0x${'cd'.repeat(65)}` },
    } }]);
    const r = await wsCall('channels.list', MEMBER);
    expect(r.status).toBe(200);
    expect((await r.json() as { you: string }).you).toBe('Naomi');
  });

  it('REFUSES someone who is not a member of the governor', async () => {
    const r = await wsCall('channels.list', OUTSIDER);
    expect(r.status).toBe(403);
    expect((await r.json() as { error: string }).error).toMatch(/join this community first/);
  });

  it('REFUSES when the governor\'s proof no longer verifies', async () => {
    orgWorld.records.set('directory.data', [{ listing: {
      subject: caip(MEMBER), displayName: 'Naomi', publishedAt: new Date(Date.now() - 60_000).toISOString(),
      proof: { signature: `0x${'cd'.repeat(65)}` },
    } }]);
    orgWorld.proofsValid = false;
    expect((await wsCall('channels.list', MEMBER)).status).toBe(403);
  });

  it('a workspace with no governor pointer asks nobody (legacy: its own records only)', async () => {
    wsWorld.records.delete('workspace.governor');
    orgWorld.records.set('directory.data', [{ listing: {
      subject: caip(MEMBER), displayName: 'Naomi', publishedAt: new Date(Date.now() - 60_000).toISOString(),
      proof: { signature: `0x${'cd'.repeat(65)}` },
    } }]);
    expect((await wsCall('channels.list', MEMBER)).status).toBe(403);
  });

  describe('only while the governor\'s OPERATING grant holds (spec 344 §2.1)', () => {
    const listNaomi = () => orgWorld.records.set('directory.data', [{ listing: {
      subject: caip(MEMBER), displayName: 'Naomi', publishedAt: new Date(Date.now() - 60_000).toISOString(),
      proof: { signature: `0x${'cd'.repeat(65)}` },
    } }]);
    const rebuild = () => {
      const orgDo = mkDo(orgWorld, undefined);
      const ns = { idFromName: (n: string) => n, get: (id: string) => ({ fetch: (r: Request) => (id === ORG.toLowerCase() ? orgDo.fetch(r) : Promise.resolve(new Response('{}', { status: 404 }))) }) };
      wsDo = mkDo(wsWorld, ns, WS);
    };

    it('ADMITS a governor\'s member when the pointer carries a live grant from that governor', async () => {
      listNaomi();
      wsWorld.records.set('workspace.governor', { governedBy: ORG, governorMandate: mandate() });
      const r = await wsCall('channels.list', MEMBER);
      expect(r.status).toBe(200);
      expect((await r.json() as { you: string }).you).toBe('Naomi');
    });

    it('REFUSES once the governor revokes the grant — the workspace is inert as a governed one', async () => {
      listNaomi();
      wsWorld.records.set('workspace.governor', { governedBy: ORG, governorMandate: mandate() });
      wsWorld.revoked = true;
      expect((await wsCall('channels.list', MEMBER)).status).toBe(403);
    });

    it('REFUSES an expired grant', async () => {
      listNaomi();
      wsWorld.records.set('workspace.governor', { governedBy: ORG, governorMandate: mandate({ validUntil: Math.floor(Date.now() / 1000) - 60 }) });
      expect((await wsCall('channels.list', MEMBER)).status).toBe(403);
    });

    it('REFUSES a grant from anyone but the governor the pointer names, or to anyone but this workspace', async () => {
      listNaomi();
      wsWorld.records.set('workspace.governor', { governedBy: ORG, governorMandate: mandate({ from: OUTSIDER }) });
      expect((await wsCall('channels.list', MEMBER)).status).toBe(403);
      wsWorld.records.set('workspace.governor', { governedBy: ORG, governorMandate: mandate({ to: OUTSIDER }) });
      rebuild(); // a fresh object: the governor answer is remembered for a minute
      expect((await wsCall('channels.list', MEMBER)).status).toBe(403);
    });

    it('REFUSES a grant whose signature does not verify', async () => {
      listNaomi();
      wsWorld.records.set('workspace.governor', { governedBy: ORG, governorMandate: mandate() });
      wsWorld.proofsValid = false;
      expect((await wsCall('channels.list', MEMBER)).status).toBe(403);
    });

    it('a pointer from before the grant existed is honoured — unless the deployment requires the grant', async () => {
      listNaomi();
      expect((await wsCall('channels.list', MEMBER)).status).toBe(200);
      requireMandate = true;
      rebuild();
      expect((await wsCall('channels.list', MEMBER)).status).toBe(403);
    });
  });

  it('the governor refuses internal.member.recorded without the in-Worker marker', async () => {
    const orgDo = mkDo(orgWorld, undefined);
    const r = await orgDo.fetch(new Request(`https://do/interactions/${ORG}/internal.member.recorded`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ member: MEMBER }),
    }));
    expect(r.status).toBe(403);
  });
});

// A RESTRICTED TOPIC'S BODIES ARE THE PARTICIPANTS' (2026-10-05). An admitted member who names a restricted topic's id
// they do not participate in is served the board WITHOUT that topic — and, before this, still got its message BODIES
// back (the wire hid the topic; the bodies map did not). Every caller is now served only topics they can see.
describe('a member cannot read a restricted topic by naming its id', () => {
  it('returns neither the topic nor its bodies', async () => {
    seedListing('Alice', MEMBER);
    const id = 'conv_secret';
    w.records.set('conversation.index', [{
      descriptor: { version: 'ap.conversation.v1', id, owner: caip(ORG), title: 'Stewards only', participants: [caip(ORG)], participantPolicy: 'restricted', contextRefs: [{ kind: 'community', id: ORG.toLowerCase() }], createdAt: '2026-08-01T00:00:00.000Z' },
      title: 'Stewards only', createdBy: caip(ORG), messages: [], participationPolicy: 'restricted', members: [OUTSIDER],
    }]);
    const resource = `message.body:topic:${id}:m1`;
    w.records.set(`conversation.topic:${id}`, [{ envelope: { id: 'm1', from: caip(ORG), to: [], conversationId: id, createdAt: '2026-08-02T00:00:00.000Z', body: { resource }, bodyHash: `0x${createHash('sha256').update('the secret').digest('hex')}` }, authorName: 'Org' }]);
    w.records.set(resource, { b64: Buffer.from('the secret').toString('base64'), contentType: 'text/plain' });
    const r = await call('channels.read', MEMBER, { channelId: id });
    expect(r.status).toBe(200);
    const out = await r.json() as { channels: Array<{ descriptor: { id: string } }>; bodies: Record<string, string> };
    expect(out.channels.some((c) => c.descriptor.id === id)).toBe(false);
    expect(Object.keys(out.bodies)).toHaveLength(0);
  });
});
