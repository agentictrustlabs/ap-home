/**
 * A PRIMARY MARK IS TWO HALVES ON THE GENERATION-4 RECORD, and "declared" is what the chain says — never the transaction.
 *
 * Live, 2026-12-02: `treasury.primary.declare` sent tx 0xd3b169309b8aad5954ab899b0a5f9441fddd60325f928cb339d76f01cfb1c024
 * (status 1) — `addRole(0xa7a81cff…, PRIMARY_PAYER 0x65914786…)` from alice's account — and reported `declared`. The
 * receipt's event is `RoleProposed` (topic 0xea0fe745…), not `RoleAdded`; `hasRole` read false afterwards. On a
 * CONFIRMED/ACTIVE edge AgentRelationship.addRole records the first party's call as a proposal and joins the role only when
 * the counterparty makes the same call (AgentRelationship.sol, spec 445 / REG-9).
 *
 * The fake below IS that state machine, keyed by the real edge id and role hashes.
 */
import { describe, it, expect } from 'vitest';
import { decodeFunctionData, type Address, type Hex } from 'viem';
import { DIGEST_BINDING_KIND, encodeDigestBindingTerms, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { ROLE } from '@agenticprimitives/agent-relationships';
import { primaryPayeeInvoker, primaryAcceptInvoker, pairPrimaryMarkHalves, PRIMARY_PAYEE_CAPABILITY, PRIMARY_ACCEPT_CAPABILITY } from '../src/harness-run.js';

const ALICE = '0x3d5d90c8f34cdb2af7fbf056b9a131e201421bd3' as Address;
const DUES_FUND = '0x3d1f1efe96b27957edf95100a90ec482ca6063d9' as Address;
const EDGE = '0xa7a81cffd506c18ddb2548da7139a9642e412bea3d1c66294078344b703cbbbf' as Hex;
const REL = '0xa5556adc4202c1d2dc826a66dbcdad3c50e11bb5' as Address;
const DB = '0x67a707eeaf1bcf0d529ee66e648fd15dee8bb69e' as Address;
const DM = '0x3bbeccc7a52e1ce04a3bf7e7404d3bcbf566c490' as Address;
const HARNESS = '0x4d4e08989f779226a7cbde5afc5e6fc0b43e2069' as Address;
const ZERO = `0x${'0'.repeat(40)}`;
void DIGEST_BINDING_KIND;

const env = { AGENT_RELATIONSHIP: REL, DELEGATION_MANAGER: DM, CHAIN_ID: '34348', HARNESS_AGENT_SA: HARNESS, DIGEST_BINDING_ENFORCER: DB, CONTRACTS_GENERATION: '4' } as never;
const wireOf = (delegator: Address): Delegation => ({ delegator, delegate: HARNESS, authority: ROOT_AUTHORITY, caveats: [{ enforcer: DB, terms: encodeDigestBindingTerms('intent', `0x${'ab'.repeat(32)}`), args: '0x' }], salt: 1n, signature: '0x01' } as Delegation);
const ctx = { intent: { id: 'i' }, step: { id: 's0', toolId: PRIMARY_PAYEE_CAPABILITY, args: {} }, index: 0 } as never;

/** The generation-4 role machine on ONE edge: subject = the treasury, object = alice. */
function record(start: { joined?: boolean; proposer?: Address | null } = {}) {
  const st = { joined: !!start.joined, proposer: (start.proposer ?? null) as string | null, events: [] as string[] };
  const callerOf = (callData: Hex): Address => {
    // execute(DM, 0, redeemDelegation([wire], target, 0, addRole(...))) — the account that acts is the WIRE's delegator.
    const exec = decodeFunctionData({ abi: [{ type: 'function', name: 'execute', inputs: [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes' }], outputs: [] }], data: callData });
    const red = decodeFunctionData({ abi: [{ type: 'function', name: 'redeemDelegation', inputs: [{ type: 'tuple[]', components: [{ name: 'delegator', type: 'address' }, { name: 'delegate', type: 'address' }, { name: 'authority', type: 'bytes32' }, { name: 'caveats', type: 'tuple[]', components: [{ name: 'enforcer', type: 'address' }, { name: 'terms', type: 'bytes' }, { name: 'args', type: 'bytes' }] }, { name: 'salt', type: 'uint256' }, { name: 'signature', type: 'bytes' }] }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes' }], outputs: [] }], data: exec.args[2] as Hex });
    return ((red.args[0] as Array<{ delegator: Address }>)[0]!.delegator).toLowerCase() as Address;
  };
  return {
    st,
    readContract: async (a: { functionName: string; args: readonly unknown[] }) => {
      if (a.functionName === 'getEdgeByTriple') return String(a.args[0]).toLowerCase() === DUES_FUND && String(a.args[1]).toLowerCase() === ALICE ? EDGE : `0x${'0'.repeat(64)}`;
      if (a.functionName === 'hasRole') return a.args[0] === EDGE && a.args[1] === ROLE.PRIMARY_PAYER && st.joined;
      if (a.functionName === 'roleProposedBy') return st.proposer ?? ZERO;
      if (a.functionName === 'isUsed') return false;
      throw new Error(`unexpected read ${a.functionName}`);
    },
    executeAsServiceSa: async (_sa: Address, callData: Hex) => {
      const by = callerOf(callData);
      if (st.joined) throw new Error('RoleAlreadyExists');
      if (!st.proposer) { st.proposer = by; st.events.push(`RoleProposed by ${by}`); }
      else if (st.proposer === by) throw new Error('RoleAwaitingCounterparty');
      else { st.proposer = null; st.joined = true; st.events.push(`RoleAdded by ${by}`); }
      return { txHash: `0x${String(st.events.length).padStart(64, '0')}` as Hex };
    },
    charteredAgents: async () => [{ agent: DUES_FUND, name: 'alice-dues-fund.treasury' }],
    ownerOf: async (a: string) => (a.toLowerCase() === DUES_FUND ? ALICE : null),
  };
}

const declare = (r: ReturnType<typeof record>) => primaryPayeeInvoker(r as never, env, { wire: wireOf(ALICE), ref: 'm1' } as never)(PRIMARY_PAYEE_CAPABILITY, { treasury: DUES_FUND, role: 'payer', holder: ALICE }, ctx) as Promise<Record<string, unknown>>;
const accept = (r: ReturnType<typeof record>, by: Address = DUES_FUND) => primaryAcceptInvoker(r as never, env, { wire: wireOf(by), ref: 'm2' } as never)(PRIMARY_ACCEPT_CAPABILITY, { treasury: DUES_FUND, role: 'payer' }, ctx) as Promise<Record<string, unknown>>;

describe('treasury.primary.declare reads the chain after its transaction', () => {
  it('her half alone (the live 0xd3b16930… outcome): PROPOSED, not declared — and says what is missing', async () => {
    const r = record();
    const out = await declare(r);
    expect(r.st.events).toEqual([`RoleProposed by ${ALICE}`]);
    expect(out).toMatchObject({ declared: false, proposed: true, awaiting: { party: DUES_FUND, capability: PRIMARY_ACCEPT_CAPABILITY } });
    expect(String(out.note)).toMatch(/^Proposed, not yet declared/);
  });
  it('her half already on the record: not sent again (it would revert RoleAwaitingCounterparty) — still proposed', async () => {
    const r = record({ proposer: ALICE });
    const out = await declare(r);
    expect(r.st.events).toEqual([]);
    expect(out).toMatchObject({ declared: false, proposed: true });
  });
  it('already joined: declared, nothing sent', async () => {
    const r = record({ joined: true });
    expect(await declare(r)).toMatchObject({ declared: true, alreadySet: true });
    expect(r.st.events).toEqual([]);
  });
});

describe('treasury.primary.accept — the treasury’s own half, under its own mandate', () => {
  it('joins the mark she proposed: RoleAdded, hasRole true ⇒ declared', async () => {
    const r = record({ proposer: ALICE });
    const out = await accept(r);
    expect(r.st.events).toEqual([`RoleAdded by ${DUES_FUND}`]);
    expect(out).toMatchObject({ declared: true, role: 'payer', owner: ALICE });
  });
  it('both steps of one plan end DECLARED', async () => {
    const r = record();
    expect(await declare(r)).toMatchObject({ declared: false, proposed: true });
    expect(await accept(r)).toMatchObject({ declared: true });
    expect(r.st.events).toEqual([`RoleProposed by ${ALICE}`, `RoleAdded by ${DUES_FUND}`]);
  });
  it('NEGATIVE: no proposal of the owner’s — refused, nothing sent (a treasury cannot impose itself as anyone’s primary)', async () => {
    const r = record();
    expect(await accept(r)).toMatchObject({ declared: false, proposed: false });
    expect(r.st.events).toEqual([]);
  });
  it('NEGATIVE: the owner’s mandate cannot sign the treasury’s half — two authorities, two signatures', async () => {
    await expect(accept(record({ proposer: ALICE }), ALICE)).rejects.toThrow(/treasury's half is signed under the treasury's own mandate/);
  });
});

describe('one plan, both halves', () => {
  it('a mark ON is followed by the treasury’s half — once', () => {
    const p = pairPrimaryMarkHalves({ steps: [{ id: 's0', toolId: PRIMARY_PAYEE_CAPABILITY, args: { treasury: 'alice-dues-fund.treasury', role: 'payer' } }] });
    expect(p.steps.map((s) => s.toolId)).toEqual([PRIMARY_PAYEE_CAPABILITY, PRIMARY_ACCEPT_CAPABILITY]);
    expect(p.steps[1]).toMatchObject({ id: 's0-treasury-half', args: { treasury: 'alice-dues-fund.treasury', role: 'payer' } });
    expect(pairPrimaryMarkHalves(p)).toBe(p);
  });
  it('clearing is one party’s act — not paired', () => {
    const p = { steps: [{ toolId: PRIMARY_PAYEE_CAPABILITY, args: { treasury: 'x.treasury', on: false } }] };
    expect(pairPrimaryMarkHalves(p)).toBe(p);
  });
});
