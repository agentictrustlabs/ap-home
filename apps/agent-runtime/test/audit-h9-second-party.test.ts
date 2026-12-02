// Negative twins for audit 2026-12-02 H-9 (P4-2) under spec 448 §0 (approvals): the approval named `{ role: 'steward' }`
// is evaluated. With NO declared policy a verified steward of the organization discharges it — the steward who asked
// included; a second steward is required only where the organization DECLARED that policy; a key holding no role, an
// unknown role, an empty obligation list or an unreadable policy never discharges.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { suppliedApprovalsPort, approvalDigestFor } from '../src/harness-run.js';

const ALICE = '0x' + 'a'.repeat(40);    // the asker; holds the mandate; a steward of ORG
const STEWARD2 = '0x' + '5'.repeat(40); // a second steward of the organization
const STRANGER = '0x' + '7'.repeat(40); // any key at all
const ORG = '0x' + 'c'.repeat(40);
const deps = { readContract: async () => true } as never; // every signature verifies: a refusal below is never crypto
const env = { UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40), DIGEST_BINDING_ENFORCER: '0x' + '8'.repeat(40) } as never;
const holdsRole = async (role: string, approver: string, party: string) => role === 'steward' && party === ORG && (approver === ALICE || approver === STEWARD2);
const noPolicy = async () => null;
const secondStewardPolicy = async () => ({ secondSteward: true });

const MANDATE = '0x' + '2'.repeat(64);
const reqFor = (authority: string, role: unknown = 'steward') => {
  const evidence = { intentDigest: '0x' + '1'.repeat(64), mandateRef: MANDATE };
  const capability = { id: 'credential.issue', action: 'issue', authority };
  const digest = approvalDigestFor({ stepRef: 's1', mandateRef: evidence.mandateRef, intentDigest: evidence.intentDigest, capability: capability.id, action: capability.action });
  return { digest, req: { stepRef: 's1', evidence, step: { capability, tool: { id: 'credential.issue' } }, obligations: [{ kind: 'second-party-approval', dischargeableBy: role === null ? {} : { role }, imposedBy: 'tool-policy:MINIMUM_AUTHORITY:high' }] } as never };
};
const approval = (approver: string, digest: string) => ({ approver, digest, signature: '0x' + 'ee'.repeat(65) }) as never;
type Out = { status: string; records?: string[]; reason?: string };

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
    expect(out.records?.[0]).toBe(`approval:steward:${ALICE}:${digest}`);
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
    expect(second.records?.[0]).toBe(`approval:steward:${STEWARD2}:${digest}`);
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
    const steward = await suppliedApprovalsPort(deps, env, [], [], ALICE as never, stewardRing, holdsRole, noPolicy).request(req) as Out;
    expect(steward.status).toBe('discharged');
    expect(steward.records?.[0]).toBe(`approval:standing:${PARENT}`);
  });
  it('her OWN act (the authority party is the asker) is approved by her, recorded as self', async () => {
    const { req, digest } = reqFor(ALICE);
    const out = await suppliedApprovalsPort(deps, env, [approval(ALICE, digest)], [], ALICE as never, [], holdsRole, secondStewardPolicy).request(req) as Out;
    expect(out.status).toBe('discharged');
    expect(out.records?.[0]).toBe(`approval:self:${ALICE}:${digest}`);
  });
});
