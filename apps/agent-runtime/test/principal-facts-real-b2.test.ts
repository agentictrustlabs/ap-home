// aims-w2 review B2: the principal-facts reader had been tested only over a hand-built chain. This replays the facts of
// REAL faithnet accounts — a treasury (lbsb-treasury.treasury), an organization (missio-nexus.org) and a person (alice.me)
// — captured read-only by scripts/capture-principal-facts.mts (eth_call / eth_getCode through the estate's public read
// proxy) into test/fixtures/faithnet-principal-facts.json, through the REAL reader (`principalFactsFor` → harness
// `chainPrincipalFacts`) and the REAL judgment (`judgeApprovals`). Stand-in: the approval verifier's verdict (who signed,
// with which role) — judged on its own elsewhere; here the question is whether a real account's facts let the judgment
// proceed. The fixture is never edited: a refusal it produces is a finding, reported as such.
// Also review F8: the edge fan-out is read completely but never more than EDGE_READ_BATCH at once.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { judgeApprovals } from '@agenticprimitives/orchestration';
import { principalFactsFor, relationshipStatus, EDGE_READ_BATCH } from '../src/principal-facts.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/faithnet-principal-facts.json', import.meta.url), 'utf8')) as {
  chainId: number; contracts: Record<string, string>; accounts: Array<{ kind: string; label: string; address: string }>;
  reads: Record<string, { ok: boolean; value?: unknown; error?: string }>;
};
const revive = (v: unknown): unknown => (v && typeof v === 'object' ? ('$bigint' in (v as object) ? BigInt((v as { $bigint: string }).$bigint) : Array.isArray(v) ? v.map(revive) : Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, revive(x)]))) : v);
const json = (x: unknown) => JSON.stringify(x, (_k, val) => (typeof val === 'bigint' ? { $bigint: val.toString() } : val));
// Keys compare case-blind: an address is the same account in either case.
const captured = new Map(Object.entries(fx.reads).map(([k, r]) => [k.toLowerCase(), r]));
/** The real reader over the captured responses; a read that was not captured THROWS (an unread fact is not an absent one). */
function replayed(drop?: string) {
  const answer = (k: string) => {
    const r = captured.get(k.toLowerCase());
    if (!r || k.toLowerCase() === drop?.toLowerCase()) throw new Error(`not captured: ${k}`);
    if (!r.ok) throw new Error(r.error);
    return revive(r.value);
  };
  return principalFactsFor({
    readContract: async (a) => answer(`call|${a.address.toLowerCase()}|${a.functionName}|${json(a.args ?? [])}`),
    getCode: async (a) => answer(`code|${a.address.toLowerCase()}||[]`) as `0x${string}`,
    derivedTypeOf: async (agent) => answer(`agentType|${agent.toLowerCase()}||[]`) as string | null,
    primaryNameOf: async (agent) => answer(`primaryName|${agent.toLowerCase()}||[]`) as string | null,
    relationships: fx.contracts.AGENT_RELATIONSHIP,
    custodyPolicy: fx.contracts.CUSTODY_POLICY,
  })!;
}
const acct = (kind: string) => fx.accounts.find((a) => a.kind === kind)!.address;
const STEWARD = '0x' + '5'.repeat(40);
const HARNESS = '0x' + 'd'.repeat(40);
const PLAN = '0x' + '4'.repeat(64);

/** One high-risk step acting for `root`, with a second-party obligation discharged by a steward, approved by `approver`. */
function judge(root: string, approver: string, toolId: string, facts = replayed()) {
  const step = { runRef: 'r-b2', stepRef: 's0', tool: { id: toolId }, capability: { id: toolId, action: 'execute', authority: root }, args: { to: 'x' } };
  return judgeApprovals({
    obligations: [{ kind: 'second-party-approval', dischargeableBy: { role: 'steward' }, imposedBy: 'tool-policy:MINIMUM_AUTHORITY:high' }] as never,
    records: [{ ref: 'a1', approver, obligationIndex: 0, evidence: { kind: 'signature' } }],
    step: step as never, planDigest: PLAN,
    evidence: { chain: { accountabilityRoot: root, actingAgent: HARNESS, links: [] } } as never,
    verifier: { verify: async ({ record }) => ({ valid: true, approver: record.approver, roles: ['steward'], voice: { form: 'step-signature' } }) as never },
    principalFacts: facts, runRefFresh: true,
  });
}

describe('B2 — the real reader over real faithnet accounts, through the approval judgment', () => {
  it('every captured account\'s facts READ (no refusal for an unreadable fact), and they say what the chain says', async () => {
    const f = replayed();
    expect(await f.factsOf(acct('treasury'))).toMatchObject({ agentType: 'treasury', codeClass: 'contract', charteredUnder: [] });
    expect(await f.factsOf(acct('org'))).toMatchObject({ agentType: 'org', codeClass: 'contract' });
    expect(await f.factsOf(acct('person'))).toMatchObject({ agentType: 'person', codeClass: 'contract', names: [{ name: 'alice.me', primary: true, suffixClass: 'person' }] });
  });
  it('a treasury payment approved by its steward is DISCHARGED', async () => {
    const j = await judge(acct('treasury'), STEWARD, 'treasury.payment.execute');
    expect(j, JSON.stringify(j)).toMatchObject({ ok: true, approved: [{ approver: STEWARD }] });
  });
  it('an organization\'s act approved by its steward is DISCHARGED', async () => {
    const j = await judge(acct('org'), STEWARD, 'organization.team.create');
    expect(j, JSON.stringify(j)).toMatchObject({ ok: true, approved: [{ approver: STEWARD }] });
  });
  it('FINDING (by design, spec 448 §0): alice.me\'s OWN approval of her own act is refused — her custody holds no passkey', async () => {
    const j = await judge(acct('person'), acct('person'), 'security.credential.add');
    expect(j.ok).toBe(false);
    expect((j as { reason: string }).reason).toMatch(/it holds no passkey/);
  });
  it('…and the same act of hers approved by a distinct steward is DISCHARGED (the demo steward\'s path)', async () => {
    const j = await judge(acct('person'), STEWARD, 'security.credential.add');
    expect(j, JSON.stringify(j)).toMatchObject({ ok: true, approved: [{ approver: STEWARD }] });
  });
  it('NEGATIVE TWIN: one fact the reader could not read refuses the whole judgment — even the steward\'s approval', async () => {
    const treasury = acct('treasury');
    const j = await judge(treasury, STEWARD, 'treasury.payment.execute', replayed(`call|${treasury}|passkeyCount|[]`));
    expect(j.ok).toBe(false);
    expect((j as { reason: string }).reason).toMatch(/facts could not be read/);
  });
});

describe('F8 — the edge fan-out is chunked', () => {
  it(`reads every edge, never more than ${EDGE_READ_BATCH} at once`, async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `0x${i.toString(16).padStart(64, '0')}`);
    let inFlight = 0; let peak = 0; let reads = 0;
    const f = principalFactsFor({
      relationships: '0x' + 'e'.repeat(40),
      getCode: async () => '0x6080604052',
      derivedTypeOf: async () => 'person', primaryNameOf: async () => 'x.me',
      readContract: async ({ functionName }) => {
        if (functionName === 'getEdgesBySubject') return ids;
        if (functionName === 'getEdge') {
          inFlight++; peak = Math.max(peak, inFlight); reads++;
          await new Promise((r) => setTimeout(r, 1));
          inFlight--;
          return { object_: '0x' + '1'.repeat(40), relationshipType: '0x' + '0'.repeat(64), status: 2 };
        }
        return 1n;
      },
    })!;
    await f.factsOf('0x' + 'a'.repeat(40));
    expect(reads).toBe(50);
    expect(peak).toBeLessThanOrEqual(EDGE_READ_BATCH);
    expect(peak).toBeGreaterThan(1);
  });
});

describe('Faithchain generation 4 AgentRelationship status', () => {
  it.each(['none', 'proposed', 'confirmed', 'active', 'revoked'].map((status, raw) => ({raw, status})))(
    'decodes $raw as $status', ({raw, status}) => expect(relationshipStatus(raw)).toBe(status),
  );
  it('rejects an unsupported or malformed lifecycle instead of silently interpreting it', async () => {
    for (const value of [-1, 2.5, 5, 255, '3', null, undefined]) expect(() => relationshipStatus(value)).toThrow(/unsupported/);
    const f = principalFactsFor({
      relationships: '0x' + 'e'.repeat(40),
      getCode: async () => '0x6080604052',
      derivedTypeOf: async () => 'person', primaryNameOf: async () => 'x.me',
      readContract: async ({ functionName }) => {
        if (functionName === 'getEdgesBySubject') return ['0x' + '1'.repeat(64)];
        if (functionName === 'getEdge') return { object_: '0x' + '1'.repeat(40), relationshipType: '0x' + '0'.repeat(64), status: 5 };
        return 1n;
      },
    })!;
    await expect(f.factsOf('0x' + 'a'.repeat(40))).rejects.toThrow(/unsupported/);
  });
});
