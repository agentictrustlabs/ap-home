// Negative twin for audit 2026-12-02 H-9, runtime half (P4-2): the second-party approval named `{ role: 'steward' }` was
// discharged by any key's signature (the role was read nowhere), and the prompt asked the requester herself.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { suppliedApprovalsPort, approvalDigestFor } from '../src/harness-run.js';

const ALICE = '0x' + 'a'.repeat(40);    // the asker; holds the mandate
const STEWARD2 = '0x' + '5'.repeat(40); // a second steward of the organization
const STRANGER = '0x' + '7'.repeat(40); // any key at all
const ORG = '0x' + 'c'.repeat(40);
const deps = { readContract: async () => true } as never; // every signature verifies: a refusal below is never crypto
const env = { UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40) } as never;
const holdsRole = async (role: string, approver: string, party: string) => role === 'steward' && party === ORG && (approver === ALICE || approver === STEWARD2);

const reqFor = (authority: string, role: unknown = 'steward') => {
  const evidence = { intentDigest: '0x' + '1'.repeat(64), mandateRef: '0x' + '2'.repeat(64) };
  const capability = { id: 'credential.issue', action: 'issue', authority };
  const digest = approvalDigestFor({ stepRef: 's1', mandateRef: evidence.mandateRef, intentDigest: evidence.intentDigest, capability: capability.id, action: capability.action });
  return { digest, req: { stepRef: 's1', evidence, step: { capability, tool: { id: 'credential.issue' } }, obligations: [{ kind: 'second-party-approval', dischargeableBy: role === null ? {} : { role }, imposedBy: 'tool-policy:MINIMUM_AUTHORITY:high' }] } as never };
};
const approval = (approver: string, digest: string) => ({ approver, digest, signature: '0x' + 'ee'.repeat(65) }) as never;

describe('a second-party approval is evaluated (audit H-9)', () => {
  it('a stranger\'s key does not discharge a steward approval', async () => {
    const { req, digest } = reqFor(ORG);
    const out = await suppliedApprovalsPort(deps, env, [approval(STRANGER, digest)], [], ALICE as never, [], holdsRole).request(req);
    expect(out.status).toBe('refused');
  });
  it('the requester cannot approve her own act on the organization, even as its steward', async () => {
    const { req, digest } = reqFor(ORG);
    const out = await suppliedApprovalsPort(deps, env, [approval(ALICE, digest)], [], ALICE as never, [], holdsRole).request(req);
    expect(out.status).toBe('refused');
  });
  it('a second steward of the organization discharges it, recorded as a steward approval', async () => {
    const { req, digest } = reqFor(ORG);
    const out = await suppliedApprovalsPort(deps, env, [approval(STEWARD2, digest)], [], ALICE as never, [], holdsRole).request(req) as { status: string; records?: string[] };
    expect(out.status).toBe('discharged');
    expect(out.records?.[0]).toBe(`approval:steward:${STEWARD2}:${digest}`);
  });
  it('an unknown role, or none, refuses; with no role evaluator nothing is discharged', async () => {
    const unknown = reqFor(ORG, 'auditor');
    expect((await suppliedApprovalsPort(deps, env, [approval(STEWARD2, unknown.digest)], [], ALICE as never, [], holdsRole).request(unknown.req)).status).toBe('refused');
    const none = reqFor(ORG, null);
    expect((await suppliedApprovalsPort(deps, env, [approval(STEWARD2, none.digest)], [], ALICE as never, [], holdsRole).request(none.req)).status).toBe('refused');
    const { req, digest } = reqFor(ORG);
    expect((await suppliedApprovalsPort(deps, env, [approval(STEWARD2, digest)], [], ALICE as never, []).request(req)).status).toBe('refused');
  });
  it('her OWN act (the authority party is the asker) is approved by her, recorded as self', async () => {
    const { req, digest } = reqFor(ALICE);
    const out = await suppliedApprovalsPort(deps, env, [approval(ALICE, digest)], [], ALICE as never, [], holdsRole).request(req) as { status: string; records?: string[] };
    expect(out.status).toBe('discharged');
    expect(out.records?.[0]).toBe(`approval:self:${ALICE}:${digest}`);
  });
});
