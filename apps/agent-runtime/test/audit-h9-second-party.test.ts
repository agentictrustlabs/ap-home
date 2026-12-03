// Negative twins for audit 2026-12-02 H-9 (P4-2) under spec 448 §0 (approvals): the approval named `{ role: 'steward' }`
// is evaluated. With NO declared policy a verified steward of the organization discharges it — the steward who asked
// included; a second steward is required only where the organization DECLARED that policy; a key holding no role, an
// unknown role, an empty obligation list or an unreadable policy never discharges.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { suppliedApprovalsPort, harnessApprovals, approvalDigestFor } from '../src/harness-run.js';
import { judgeApprovals, valueDigest } from '@agenticprimitives/orchestration';
import { observedActReads } from './helpers/observed-chain.js';

// These cases exercise the OLDER approval digest, accepted only inside its dated window (F1,
// LEGACY_APPROVAL_DIGEST_ACCEPTED_UNTIL_MS): the clock is held inside it, so they keep testing what they test after that date.
beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-05T12:00:00Z')); });
afterAll(() => { vi.useRealTimers(); });

const ALICE = '0x' + 'a'.repeat(40);    // the asker; holds the mandate; a steward of ORG
const STEWARD2 = '0x' + '5'.repeat(40); // a second steward of the organization
const STRANGER = '0x' + '7'.repeat(40); // any key at all
const ORG = '0x' + 'c'.repeat(40);
// Every signature verifies (through the REAL observation cache over a stand-in chain): a refusal below is never crypto.
const deps = { readContract: async () => true, authorityReads: observedActReads({ isValidSig: () => true }) } as never;
const env = { CHAIN_ID: '84532', UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40), DIGEST_BINDING_ENFORCER: '0x' + '8'.repeat(40) } as never;
const holdsRole = async (role: string, approver: string, party: string) => role === 'steward' && party === ORG && (approver === ALICE || approver === STEWARD2);
const noPolicy = async () => null;
const secondStewardPolicy = async () => ({ secondSteward: true });

const MANDATE = '0x' + '2'.repeat(64);
const PLAN = '0x' + '4'.repeat(64);
const reqFor = (authority: string, role: unknown = 'steward') => {
  const evidence = { intentDigest: '0x' + '1'.repeat(64), mandateRef: MANDATE };
  const capability = { id: 'credential.issue', action: 'issue', authority };
  const digest = approvalDigestFor({ stepRef: 's1', mandateRef: evidence.mandateRef, intentDigest: evidence.intentDigest, capability: capability.id, action: capability.action, planDigest: PLAN });
  return { digest, req: { runRef: 'r1', stepRef: 's1', planDigest: PLAN, evidence, step: { capability, tool: { id: 'credential.issue' }, args: { to: 'x' } }, obligations: [{ kind: 'second-party-approval', dischargeableBy: role === null ? {} : { role }, imposedBy: 'tool-policy:MINIMUM_AUTHORITY:high' }] } as never };
};
const approval = (approver: string, digest: string) => ({ approver, digest, signature: '0x' + 'ee'.repeat(65) }) as never;
type Out = { status: string; records?: Array<{ ref: string; approver: string; obligationIndex: number }>; reason?: string };

describe('a second-party approval is evaluated (audit H-9, spec 448 §0)', () => {
  it('a stranger\'s key does not discharge a steward approval', async () => {
    const { req, digest } = reqFor(ORG);
    const out = await suppliedApprovalsPort(deps, env, [approval(STRANGER, digest)], [], ALICE as never, [], holdsRole, noPolicy).request(req);
    expect(out.status).toBe('refused');
  });
  it('with NO declared policy, the steward who asked discharges her organization\'s act (one-steward organizations work)', async () => {
    const { req, digest } = reqFor(ORG);
    const out = await suppliedApprovalsPort(deps, env, [approval(ALICE, digest)], [], ALICE as never, [], holdsRole, noPolicy).request(req) as Out;
    expect(out.status).toBe('discharged');
    expect(out.records?.[0]?.ref).toBe(`approval:steward:${ALICE}:${digest}`);
    // …and with no policy port bound at all, the same.
    const unbound = await suppliedApprovalsPort(deps, env, [approval(ALICE, digest)], [], ALICE as never, [], holdsRole).request(req) as Out;
    expect(unbound.status).toBe('discharged');
  });
  it('with no declared policy, the prompt asks the steward who is present to sign', async () => {
    const { req } = reqFor(ORG);
    const out = await suppliedApprovalsPort(deps, env, [], [], ALICE as never, [], holdsRole, noPolicy).request(req) as { status: string; prompt?: { signer: string } };
    expect(out.status).toBe('pending');
    expect(out.prompt?.signer).toBe(ALICE);
  });
  it('where the organization DECLARED a second-steward policy, the requester cannot approve; a second steward does', async () => {
    const { req, digest } = reqFor(ORG);
    const self = await suppliedApprovalsPort(deps, env, [approval(ALICE, digest)], [], ALICE as never, [], holdsRole, secondStewardPolicy).request(req);
    expect(self.status).toBe('refused');
    const second = await suppliedApprovalsPort(deps, env, [approval(STEWARD2, digest)], [], ALICE as never, [], holdsRole, secondStewardPolicy).request(req) as Out;
    expect(second.status).toBe('discharged');
    expect(second.records?.[0]?.ref).toBe(`approval:steward:${STEWARD2}:${digest}`);
  });
  it('an unreadable policy refuses — it is not "no policy"', async () => {
    const { req, digest } = reqFor(ORG);
    const out = await suppliedApprovalsPort(deps, env, [approval(ALICE, digest)], [], ALICE as never, [], holdsRole, async () => { throw new Error('vault down'); }).request(req);
    expect(out.status).toBe('refused');
  });
  it('an unknown role, or none, refuses; with no role evaluator nothing is discharged', async () => {
    const unknown = reqFor(ORG, 'auditor');
    expect((await suppliedApprovalsPort(deps, env, [approval(STEWARD2, unknown.digest)], [], ALICE as never, [], holdsRole).request(unknown.req)).status).toBe('refused');
    const none = reqFor(ORG, null);
    expect((await suppliedApprovalsPort(deps, env, [approval(STEWARD2, none.digest)], [], ALICE as never, [], holdsRole).request(none.req)).status).toBe('refused');
    const { req, digest } = reqFor(ORG);
    expect((await suppliedApprovalsPort(deps, env, [approval(STEWARD2, digest)], [], ALICE as never, []).request(req)).status).toBe('refused');
  });
  it('an empty obligation list discharges nothing', async () => {
    const { req } = reqFor(ORG);
    const out = await suppliedApprovalsPort(deps, env, [], [], ALICE as never, [], holdsRole).request({ ...(req as object), obligations: [] } as never);
    expect(out.status).toBe('refused');
  });
  it('a standing wire stands in only for a signer who holds the role — a key with no role over the organization does not', async () => {
    const { req } = reqFor(ORG);
    const PARENT = '0x' + '3'.repeat(64);
    const NOBODY = '0x' + '6'.repeat(40); // the asker, but no steward of ORG
    const keyring = [{ ref: MANDATE, wire: { delegator: NOBODY, authority: PARENT, caveats: [] } }, { ref: PARENT, wire: { delegator: NOBODY, caveats: [] } }] as never;
    const nobody = await suppliedApprovalsPort(deps, env, [], [], NOBODY as never, keyring, holdsRole, noPolicy).request(req);
    expect(nobody.status).not.toBe('discharged');
    const stewardRing = [{ ref: MANDATE, wire: { delegator: ALICE, authority: PARENT, caveats: [] } }, { ref: PARENT, wire: { delegator: ALICE, caveats: [] } }] as never;
    // REVIEW M-1: the standing wire itself never discharges (its signer is the chain's root); with no standing approval of
    // it presented or kept, she is asked once to sign one — the run parks, it is not discharged and not denied.
    const steward = await suppliedApprovalsPort(deps, env, [], [], ALICE as never, stewardRing, holdsRole, noPolicy).request(req) as Out & { prompt?: { kind: string } };
    expect(steward.status).not.toBe('discharged');
  });
  it('her OWN act (the authority party is the asker) is approved by her, recorded as self', async () => {
    const { req, digest } = reqFor(ALICE);
    const out = await suppliedApprovalsPort(deps, env, [approval(ALICE, digest)], [], ALICE as never, [], holdsRole, secondStewardPolicy).request(req) as Out;
    expect(out.status).toBe('discharged');
    expect(out.records?.[0]?.ref).toBe(`approval:self:${ALICE}:${digest}`);
  });
});

describe('an approval record is judged by the verifier, against the loop\'s binding (audit H-9, spec 448 rule 6 — pin bump)', () => {
  const stepOf = (authority: string) => ({ runRef: 'r1', stepRef: 's1', tool: { id: 'credential.issue' }, capability: { id: 'credential.issue', action: 'issue', authority }, args: { to: 'x' } });
  it('NEGATIVE TWIN: a signature over the step under ANOTHER plan discharges nothing — the digest binds the plan', async () => {
    const { req } = reqFor(ORG);
    const otherPlan = approvalDigestFor({ stepRef: 's1', mandateRef: MANDATE, intentDigest: '0x' + '1'.repeat(64), capability: 'credential.issue', action: 'issue', planDigest: '0x' + '5'.repeat(64) });
    const out = await suppliedApprovalsPort(deps, env, [approval(ALICE, otherPlan)], [], ALICE as never, [], holdsRole, noPolicy).request(req);
    expect(out.status).toBe('pending'); // nothing over THIS plan was supplied: she is asked to sign
    expect((out as { prompt?: { digest: string } }).prompt?.digest).not.toBe(otherPlan);
  });
  it('the loop counts a steward\'s record only after the verifier re-reads it; a record whose evidence was swapped is not counted', async () => {
    const { req, digest } = reqFor(ORG);
    const approvals = harnessApprovals(deps, env, [approval(ALICE, digest)], [], ALICE as never, [], holdsRole, noPolicy);
    const port = approvals.port;
    const verifier = { ...approvals.verifier }; // the approval verifier the loop judges records with (a copy of the object, not a signature-check port)
    const out = await port.request(req) as unknown as { status: string; records: unknown[] };
    expect(out.status).toBe('discharged');
    const judge = (records: unknown) => judgeApprovals({ obligations: (req as { obligations: never }).obligations, records, step: stepOf(ORG) as never, planDigest: PLAN, evidence: { chain: { accountabilityRoot: ORG, actingAgent: '0x' + 'd'.repeat(40) } } as never, verifier, runRefFresh: true });
    const j = await judge(out.records); expect(j, JSON.stringify(j)).toMatchObject({ ok: true, approved: [{ approver: ALICE }] });
    // aims-w2 H12 (spec 448 R2-2): an approval bound only to the run reference is judged only when the reference was begun once.
    expect((await judgeApprovals({ obligations: (req as { obligations: never }).obligations, records: out.records, step: stepOf(ORG) as never, planDigest: PLAN, evidence: { chain: { accountabilityRoot: ORG, actingAgent: '0x' + 'd'.repeat(40) } } as never, verifier })).ok).toBe(false);
    const forged = (out.records as Array<Record<string, unknown>>).map((r) => ({ ...r, approver: STRANGER }));
    expect((await judge(forged)).ok).toBe(false);
    const otherDigest = (out.records as Array<Record<string, unknown>>).map((r) => ({ ...r, evidence: { kind: 'signature', digest: '0x' + '9'.repeat(64), signature: '0x' } }));
    expect((await judge(otherDigest)).ok).toBe(false);
  });
  it('a record for a step the loop never asked about, or under another plan digest, is refused by the verifier', async () => {
    const { req, digest } = reqFor(ORG);
    const approvals = harnessApprovals(deps, env, [approval(ALICE, digest)], [], ALICE as never, [], holdsRole, noPolicy);
    const port = approvals.port;
    const verifier = { ...approvals.verifier }; // the approval verifier the loop judges records with (a copy of the object, not a signature-check port)
    const out = await port.request(req) as unknown as { records: Array<{ ref: string; approver: string; obligationIndex: number; evidence: unknown }> };
    const ob = (req as { obligations: never[] }).obligations[0]!;
    const binding = { runRef: 'r1', stepRef: 's1', toolId: 'credential.issue', capabilityId: 'credential.issue', argsDigest: await valueDigest({ to: 'x' }), planDigest: PLAN, obligationKind: 'second-party-approval', obligationIndex: 0, approver: ALICE };
    expect((await verifier.verify({ record: out.records[0]!, obligation: ob, binding })).valid).toBe(true);
    expect((await verifier.verify({ record: out.records[0]!, obligation: ob, binding: { ...binding, planDigest: '0x' + '5'.repeat(64) } })).valid).toBe(false);
    expect((await verifier.verify({ record: out.records[0]!, obligation: ob, binding: { ...binding, stepRef: 's9' } })).valid).toBe(false);
    // REVIEW I-3: another tool, or other arguments, under the same plan and step
    expect((await verifier.verify({ record: out.records[0]!, obligation: ob, binding: { ...binding, toolId: 'other.tool' } })).valid).toBe(false);
    expect((await verifier.verify({ record: out.records[0]!, obligation: ob, binding: { ...binding, argsDigest: await valueDigest({ to: 'mallory' }) } })).valid).toBe(false);
  });
});
