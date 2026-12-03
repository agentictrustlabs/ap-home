/**
 * WHOSE TREASURY PAYS — read from the edge she countersigned, not only from a vault read that may be refused.
 *
 * Live, 2026-12-02 (faithnet, persona alice 0x3d5d…): she chartered `alice-dues-fund.treasury` (0x3d1f…) — ACTIVE
 * `ap:charteredUnder` edge 0xa7a81cff…, steward link in the Home's KV, primary payer declared, 20 USDC — and a payment ask
 * answered "You have no treasury to be paying from"; naming it answered "“alice-dues-fund.treasury” is a public name, and
 * nothing you hold links you to it". Her InteractionsDO had no live DEL-001 session leaf (`status`: leafLive false), so
 * every read of her `relationships.data` came back `session_leaf_required` (runtime log, `[334§6 vaultRead]
 * relationships.data FAILED`) and the resolver — which read ONLY that record for the acting party — heard "no rows".
 *
 * The edge tuple below is the REAL one (AgentRelationship 0xa5556Adc… `getEdge`, faithchain 34348), run through the REAL
 * reader the runtime wires (`charteredAgentsReader`), so the shape under test is exactly the charter path's output.
 */
import { describe, it, expect } from 'vitest';
import { isInputRequired } from '@agenticprimitives/orchestration';
import { RELATIONSHIP_TYPE, ROLE, ROLE_IRI } from '@agenticprimitives/agent-relationships';
import { PAYMENT_SOURCE_ACCOUNT } from '@agenticprimitives/ontology';
import { resolveStepArgs } from '../src/harness-run.js';
import { charteredAgentsReader } from '../src/chartered-agents.js';

const ALICE = '0x3d5d90c8f34cdb2af7fbf056b9a131e201421bd3';
const DUES_FUND = '0x3d1f1efe96b27957edf95100a90ec482ca6063d9';
const ORG_TREASURY = '0x94886c8491cd850a903d8140c3044aa475cf5d9b'; // the organization's — chartered under nobody she is
const VAULT_ONLY = '0x3165c8b2dd731bcea936be8156ff87871a9ed7ec'; // her unnamed person-treasury: a vault row, no edge
const REL = '0xa5556Adc4202c1d2dC826a66dBCDad3c50E11BB5';
const EDGE_ID = '0xa7a81cffd506c18ddb2548da7139a9642e412bea3d1c66294078344b703cbbbf';
/** `getEdge(0xa7a81cff…)`, verbatim. */
const REAL_EDGE = {
  edgeId: EDGE_ID, subject: '0x3D1f1efe96b27957EDf95100A90eC482CA6063d9', object_: '0x3D5D90c8f34cDb2AF7fBF056b9A131e201421bd3',
  relationshipType: '0x8819ac71a3afa6154ad801edd00999a850ffe2569b36c3c1733482be9f26130d', status: 3,
  createdBy: '0x3D1f1efe96b27957EDf95100A90eC482CA6063d9', createdAt: 1796250265n, updatedAt: 1796250273n, metadataURI: '',
  metadataHash: `0x${'0'.repeat(64)}`,
};
const NAMES: Record<string, string> = { [DUES_FUND]: 'alice-dues-fund.treasury', [ORG_TREASURY]: 'imbnet-dues.treasury' };
const REFUSED = 'session_leaf_required — interactions vault access needs a re-enable to custody the DEL-001 session leaf (server-mint retired — CRIT-2)';

function chain(opts: { edge?: typeof REAL_EDGE | null; payerRole?: boolean; spamBefore?: number; edgesUnreadable?: boolean } = {}) {
  const edge = opts.edge === undefined ? REAL_EDGE : opts.edge;
  // Spam: PROPOSED edges anyone may append naming her as object (AgentRelationship.proposeEdge needs only the subject).
  const spam = Array.from({ length: opts.spamBefore ?? 0 }, (_, i) => `0x${(i + 1).toString(16).padStart(64, '0')}`);
  return async (a: { functionName: string; args: unknown[] }): Promise<unknown> => {
    if (a.functionName === 'getEdgesByObject') {
      if (opts.edgesUnreadable) throw new Error('rpc down');
      return String(a.args[0]).toLowerCase() === ALICE ? [...spam, ...(edge ? [EDGE_ID] : [])] : [];
    }
    if (a.functionName === 'getEdge') return a.args[0] === EDGE_ID ? edge : { ...REAL_EDGE, edgeId: a.args[0], subject: '0x00000000000000000000000000000000000000ee', status: 1 };
    if (a.functionName === 'getEdgeByTriple') return String(a.args[0]).toLowerCase() === DUES_FUND && String(a.args[1]).toLowerCase() === ALICE && edge ? EDGE_ID : `0x${'0'.repeat(64)}`;
    if (a.functionName === 'hasRole') return !!opts.payerRole && a.args[1] === ROLE.PRIMARY_PAYER;
    throw new Error(`unexpected read ${a.functionName}`);
  };
}

function lookups(opts: { edge?: typeof REAL_EDGE | null; vaultRows?: Record<string, unknown> | null; payerRole?: boolean; spamBefore?: number; edgesUnreadable?: boolean; resolved?: Array<Record<string, unknown>> } = {}) {
  const readContract = chain(opts);
  const vault = opts.vaultRows === undefined ? null : opts.vaultRows;
  return {
    readContract,
    charteredAgents: charteredAgentsReader({
      readContract: readContract as never, relationshipType: RELATIONSHIP_TYPE.CHARTERED_UNDER, relationships: REL as never,
      roles: { [ROLE_IRI.PRIMARY_PAYEE]: ROLE.PRIMARY_PAYEE, [ROLE_IRI.PRIMARY_PAYER]: ROLE.PRIMARY_PAYER },
      reverseName: async (a: string) => NAMES[a.toLowerCase()] ?? null,
    }),
    // Her private tier: refused (the live state) unless a test gives her rows.
    readSubjectRecord: async (_s: string, r: string) => (r === 'relationships.data' ? vault : null),
    readSubjectRecordStatus: async (_s: string, r: string) => (r === 'relationships.data' && vault ? { ok: true, data: vault } : { ok: false, error: REFUSED, data: null }),
    resolveName: async (n: string) => Object.entries(NAMES).find(([, v]) => v === n)?.[0] ?? null,
    onResolved: (r: Record<string, unknown>) => { opts.resolved?.push(r); },
  } as never;
}

const env = { CHAIN_ID: '34348', DELEGATION_MANAGER: '0x'.padEnd(42, '1'), MOCK_USDC: '0xae86be64faec447e58de215787e400daddd0fc89', AGENT_RELATIONSHIP: REL } as never;
const where = { stepRef: 's0', toolId: 'treasury.payment.execute', capabilityId: 'treasury.payment.execute', authorityArg: 'payer', subject: ALICE, required: ['payer', 'payee', 'amount'] };
const pay = { payee: ORG_TREASURY, usdc: '5' };

const READ_EMPTY = { orgs: {} };

describe('the payer she did not name — her own treasury, by the edge', () => {
  it('her records READ (holding no row for it): the treasury chartered under her is the payer, cited as on chain', async () => {
    const resolved: Array<Record<string, unknown>> = [];
    const out = await resolveStepArgs({ ...pay }, env, lookups({ resolved, vaultRows: READ_EMPTY }), where);
    expect(out.payer).toBe(DUES_FUND);
    expect(resolved.find((r) => r.arg === 'payer')).toMatchObject({ agent: DUES_FUND, label: 'alice-dues-fund.treasury' });
    expect(String(resolved.find((r) => r.arg === 'payer')?.hint)).toContain('chartered under you, on chain');
  });

  it('her records UNREAD (the live state): NOT picked for her — asked, with what could not be read, the treasury offered (review A-1)', async () => {
    const e = await resolveStepArgs({ ...pay }, env, lookups(), where).catch((x) => x);
    expect(isInputRequired(e)).toBe(true);
    const req = (e as { request: { prompt: string; fields: Array<{ type: string; choices?: Array<{ value: string; hint: string }> }> } }).request;
    expect(req.prompt).toMatch(/^Your own records could not be read \(your agent’s signing session has expired/);
    expect(req.prompt).toContain('cannot tell they are all of them');
    expect(req.fields[0]!.type).toBe('choice');
    expect(req.fields[0]!.choices?.map((c) => c.value)).toEqual([DUES_FUND]);
    expect(req.fields[0]!.choices?.[0]?.hint).toContain('chartered under you, on chain');
  });

  it('with a vault-only treasury beside it, her DECLARED primary payer (on the edge) decides', async () => {
    const vaultRows = { orgs: { [VAULT_ONLY]: { org: VAULT_ONLY, orgName: '', kind: 'person-treasury', parent: ALICE, relationship: 'steward', updatedAt: '' } } };
    const out = await resolveStepArgs({ ...pay }, env, lookups({ vaultRows, payerRole: true }), { ...where, consults: [PAYMENT_SOURCE_ACCOUNT.id] });
    expect(out.payer).toBe(DUES_FUND);
  });

  it('NEGATIVE: no ACTIVE edge (proposed only) and records unreadable — refused, and the refusal says the records were not read', async () => {
    const e = await resolveStepArgs({ ...pay }, env, lookups({ edge: { ...REAL_EDGE, status: 1 } }), where).catch((x) => x);
    expect(isInputRequired(e)).toBe(true);
    const prompt = (e as { request: { prompt: string } }).request.prompt;
    expect(prompt).toContain('No treasury is chartered under you on chain that I could see');
    expect(prompt).toContain('signing session has expired');
    expect(prompt).not.toMatch(/^You have no treasury/);
  });

  it('NEGATIVE: no edge and her records READ with nothing in them — the plain answer stands', async () => {
    const e = await resolveStepArgs({ ...pay }, env, lookups({ edge: null, vaultRows: READ_EMPTY }), where).catch((x) => x);
    expect((e as { request: { prompt: string } }).request.prompt).toBe('You have no treasury to be paying from. Which agent should be?');
  });
});

describe('every edge naming her is read, to a stated bound (review A-2)', () => {
  it('twenty spam PROPOSED edges ahead of hers no longer hide it (the old reader stopped at 12)', async () => {
    const out = await resolveStepArgs({ ...pay }, env, lookups({ vaultRows: READ_EMPTY, spamBefore: 20 }), where);
    expect(out.payer).toBe(DUES_FUND);
  });
  it('past the bound (256) it says it could not enumerate them — never "you have none"', async () => {
    const e = await resolveStepArgs({ ...pay }, env, lookups({ vaultRows: READ_EMPTY, spamBefore: 300 }), where).catch((x) => x);
    const prompt = (e as { request: { prompt: string } }).request.prompt;
    expect(prompt).toContain('only the first 256 of the 301 edges naming you on chain could be enumerated');
    expect(prompt).not.toMatch(/^You have no treasury/);
  });
  it('an unreadable edge list is said as unreadable, not as none', async () => {
    const e = await resolveStepArgs({ ...pay }, env, lookups({ vaultRows: READ_EMPTY, edgesUnreadable: true }), where).catch((x) => x);
    expect((e as { request: { prompt: string } }).request.prompt).toContain('the edges naming you on chain could not be read');
  });
});

describe('the payer she NAMED', () => {
  it('her own chartered treasury, typed in full, binds without a question', async () => {
    const out = await resolveStepArgs({ ...pay, payer: 'alice-dues-fund.treasury' }, env, lookups(), where);
    expect(out.payer).toBe(DUES_FUND);
  });

  it('NEGATIVE TWIN: a treasury she does not hold (the organization’s) stays a question — a public name is not hers', async () => {
    const e = await resolveStepArgs({ ...pay, payer: 'imbnet-dues.treasury' }, env, lookups(), where).catch((x) => x);
    expect(isInputRequired(e)).toBe(true);
    expect((e as { request: { prompt: string } }).request.prompt).toContain('nothing you hold links you to it');
  });
});

describe('the treasury a primary mark is about, named in full', () => {
  const declareWhere = { stepRef: 's0', toolId: 'treasury.primary.declare', capabilityId: 'treasury.primary.declare', authorityArg: 'holder', subject: ALICE, required: ['treasury'] };
  it('binds to her own chartered treasury without a question (live 2026-12-02: "is a public name, and nothing you hold links you to it")', async () => {
    const out = await resolveStepArgs({ treasury: 'alice-dues-fund.treasury', role: 'payer', holder: ALICE }, env, lookups({ vaultRows: READ_EMPTY }), declareWhere);
    expect(out.treasury).toBe(DUES_FUND);
  });
  it('the treasury’s half (no ontology row for it) binds the same way', async () => {
    const out = await resolveStepArgs({ treasury: 'alice-dues-fund.treasury', role: 'payer' }, env, lookups({ vaultRows: READ_EMPTY }), { ...declareWhere, toolId: 'treasury.primary.accept', capabilityId: 'treasury.primary.accept', authorityArg: 'treasury' });
    expect(out.treasury).toBe(DUES_FUND);
  });
  it('NEGATIVE TWIN: a treasury she does not hold, named, stays a question', async () => {
    const e = await resolveStepArgs({ treasury: 'imbnet-dues.treasury', role: 'payer', holder: ALICE }, env, lookups({ vaultRows: READ_EMPTY }), declareWhere).catch((x) => x);
    expect(isInputRequired(e)).toBe(true);
  });
});
