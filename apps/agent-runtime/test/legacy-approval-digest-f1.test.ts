// aims-w2 review F1: the older approval digest (`approvalDigestFor` — binds no run, no arguments, no approver) is accepted
// only until a DATED constant, and never for a self-acting step (run-anchored, `mandateRef: 'self'`), where it could be
// replayed into a new run with the same intent and plan. Real: the runtime's approval port + verifier, orchestration's
// `judgeApprovals`, chain-state's observation cache. Stand-ins: the chain client (every signature verifies), `holdsRole`.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { harnessApprovals, approvalDigestFor, LEGACY_APPROVAL_DIGEST_ACCEPTED_UNTIL_MS } from '../src/harness-run.js';
import { valueDigest } from '@agenticprimitives/orchestration';
import { observedActReads } from './helpers/observed-chain.js';

const STEWARD = '0x' + '5'.repeat(40);
const ORG = '0x' + 'c'.repeat(40);
const MAYA = '0x' + 'a'.repeat(40);
const deps = { readContract: async () => true, authorityReads: observedActReads({ isValidSig: () => true }) } as never;
const env = { CHAIN_ID: '84532', UNIVERSAL_SIGNATURE_VALIDATOR: '0x' + '9'.repeat(40), DIGEST_BINDING_ENFORCER: '0x' + '8'.repeat(40) } as never;
const holdsRole = async (role: string, approver: string, party: string) => role === 'steward' && approver === STEWARD && (party === ORG || party === MAYA);
const PLAN = '0x' + '4'.repeat(64);
const INTENT = '0x' + '1'.repeat(64);

const reqFor = (mandateRef: string, authority: string) => {
  const capability = { id: 'credential.issue', action: 'issue', authority };
  const digest = approvalDigestFor({ stepRef: 's1', mandateRef, intentDigest: INTENT, capability: capability.id, action: capability.action, planDigest: PLAN });
  return { digest, req: { runRef: 'r1', stepRef: 's1', planDigest: PLAN, evidence: { intentDigest: INTENT, mandateRef }, step: { capability, tool: { id: 'credential.issue' }, args: { to: 'x' } }, obligations: [{ kind: 'second-party-approval', dischargeableBy: { role: 'steward' }, imposedBy: 'tool-policy:MINIMUM_AUTHORITY:high' }] } as never };
};
const approval = (digest: string) => ({ approver: STEWARD, digest, signature: '0x' + 'ee'.repeat(65) }) as never;
const at = (ms: number) => ({ now: () => ms });
const INSIDE = LEGACY_APPROVAL_DIGEST_ACCEPTED_UNTIL_MS - 3_600_000;
const AFTER = LEGACY_APPROVAL_DIGEST_ACCEPTED_UNTIL_MS + 1;

describe('F1 — the older approval digest has a dated end, and never covers a self-acting step', () => {
  it('the window is one dated constant: 2026-12-17T00:00:00Z', () => {
    expect(new Date(LEGACY_APPROVAL_DIGEST_ACCEPTED_UNTIL_MS).toISOString()).toBe('2026-12-17T00:00:00.000Z');
  });
  it('INSIDE the window, a steward\'s signature over the older digest of a MANDATE step still discharges (no voice)', async () => {
    const { req, digest } = reqFor('0x' + '2'.repeat(64), ORG);
    const a = harnessApprovals(deps, env, [approval(digest)], [], STEWARD as never, [], holdsRole, async () => null, undefined, at(INSIDE));
    const out = await a.port.request(req) as { status: string; records: Array<{ ref: string; approver: string; obligationIndex: number; evidence: unknown }> };
    expect(out.status).toBe('discharged');
    const binding = { runRef: 'r1', stepRef: 's1', toolId: 'credential.issue', capabilityId: 'credential.issue', argsDigest: await valueDigest({ to: 'x' }), planDigest: PLAN, obligationKind: 'second-party-approval', obligationIndex: 0, approver: STEWARD };
    const v = await a.verifier.verify({ record: out.records[0]!, obligation: (req as { obligations: never[] }).obligations[0]!, binding });
    expect(v.valid).toBe(true);
    expect((v as { voice?: unknown }).voice).toBeUndefined();
  });
  it('NEGATIVE TWIN: AFTER the window, the same signature discharges nothing — port and verifier both', async () => {
    const { req, digest } = reqFor('0x' + '2'.repeat(64), ORG);
    const a = harnessApprovals(deps, env, [approval(digest)], [], STEWARD as never, [], holdsRole, async () => null, undefined, at(AFTER));
    const out = await a.port.request(req) as { status: string; prompt?: { digest: string } };
    expect(out.status).toBe('pending'); // asked again, over the loop's own binding — never the older digest
    expect(out.prompt?.digest).not.toBe(digest);
    const binding = { runRef: 'r1', stepRef: 's1', toolId: 'credential.issue', capabilityId: 'credential.issue', argsDigest: await valueDigest({ to: 'x' }), planDigest: PLAN, obligationKind: 'second-party-approval', obligationIndex: 0, approver: STEWARD };
    const forged = { ref: `approval:steward:${STEWARD}:${digest}`, approver: STEWARD, obligationIndex: 0, evidence: { kind: 'signature', digest, signature: '0x' + 'ee'.repeat(65) } };
    expect((await a.verifier.verify({ record: forged as never, obligation: (req as { obligations: never[] }).obligations[0]!, binding })).valid).toBe(false);
  });
  it('NEGATIVE TWIN: a SELF-ACTING step (mandateRef self) never accepts the older digest, even inside the window', async () => {
    const { req, digest } = reqFor('self', MAYA);
    const a = harnessApprovals(deps, env, [approval(digest)], [], MAYA as never, [], holdsRole, async () => null, MAYA, at(INSIDE));
    const out = await a.port.request(req) as { status: string };
    expect(out.status).not.toBe('discharged');
    const binding = { runRef: 'r1', stepRef: 's1', toolId: 'credential.issue', capabilityId: 'credential.issue', argsDigest: await valueDigest({ to: 'x' }), planDigest: PLAN, obligationKind: 'second-party-approval', obligationIndex: 0, approver: STEWARD };
    const forged = { ref: `approval:steward:${STEWARD}:${digest}`, approver: STEWARD, obligationIndex: 0, evidence: { kind: 'signature', digest, signature: '0x' + 'ee'.repeat(65) } };
    expect((await a.verifier.verify({ record: forged as never, obligation: (req as { obligations: never[] }).obligations[0]!, binding })).valid).toBe(false);
  });
});
