// A PLAN-BOUND MANDATE, MINTED BY THE HOME AND VERIFIED BY THE RUNTIME (spec 448 rule 4; the sweep after the 2026-12-02
// rollout defect). The mandate tests beside this one judge hand-built parents (`caveats: []`) or compare the Home against
// itself. Here the runtime raises the requirement (`askReplyFor`, from a parked run's plan), the Home mints the mandate
// from that reply (`mintMandate` — `assertPlanBound`, `mandateCaveats`, its faithchain enforcer table), and the runtime's
// verifier (`delegationMandateVerifier` over `harnessEnforcers` of faithnet's DEPLOYED vars) judges it against the plan
// the loop is executing (`planDigest`). Faked: only the chain (the signature recovers to the organization's key; nothing is
// revoked).
import { describe, it, expect, vi } from 'vitest';
import { recoverAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { hashDelegation, createMemoryMandateUseLedger, type Delegation } from '@agenticprimitives/delegation';
import { delegationMandateVerifier } from '@agenticprimitives/harness';
import { planDigest } from '@agenticprimitives/orchestration';
import { askReplyFor, harnessEnforcers } from '../src/harness-run.js';
import { wranglerVars } from '../../../scripts/estate-shape.mts';
import { observedChecksFrom } from './helpers/observed-chain.js';

const { mintMandate } = await import('../../home/src/home/ask');

const env = wranglerVars(new URL('../wrangler.toml', import.meta.url).pathname, 'faithnet') as Record<string, string>;
const KEY = privateKeyToAccount(`0x${'7d'.repeat(32)}`);
const ORG = '0x3d653cbab0c99b1513439758eb2eac2039caa6e1' as Address;
const intent = { goal: 'tell the team hello' };
const capability = { id: 'organization.note', action: 'write', resource: ORG };
const plan = { steps: [{ id: 's0', toolId: 'organization.note', args: {} }] };

async function requirementReply() {
  const reply = await askReplyFor(env as never, {
    intent, addressee: ORG, deps: { readSubjectRecord: async () => null } as never,
    result: { runRef: 'r1', plan, steps: [], receipts: [], outcome: 'authority-required', required: { stepRef: 's0', toolId: 'organization.note', capability, risk: 'medium', args: {} } } as never,
  });
  if (reply.kind !== 'authority_required') throw new Error(`expected authority_required, got ${reply.kind}`);
  return reply;
}
function verifier() {
  const chainId = Number(env.CHAIN_ID); const dm = env.DELEGATION_MANAGER as Address;
  return delegationMandateVerifier({
    actor: env.HARNESS_AGENT_SA!.toLowerCase() as Address,
    principalFor: () => ORG,
    enforcers: harnessEnforcers(env as never),
    uses: createMemoryMandateUseLedger(),
    checks: observedChecksFrom<Delegation>({
      delegationDigest: (d) => hashDelegation(d, chainId, dm),
      isRevoked: () => false,
      verifySignature: async ({ signer, digest, signature }) => signer.toLowerCase() === ORG && (await recoverAddress({ hash: digest as Hex, signature: signature as Hex })).toLowerCase() === KEY.address.toLowerCase(),
    }, { CHAIN_ID: String(chainId), DELEGATION_MANAGER: dm }),
  });
}
const request = (wire: unknown, digest: string) => ({
  intent, presented: { ref: 'm1', wire }, afterApproval: false, planDigest: digest,
  step: { runRef: 'r1', stepRef: 's0', index: 0, step: plan.steps[0], tool: { id: 'organization.note', capability: { id: 'organization.note', action: 'write' } }, args: {}, capability, risk: 'medium' },
}) as never;
const asDelegation = (w: { salt: string }) => ({ ...w, salt: BigInt(w.salt) }) as unknown as Delegation;

describe("the Home's plan-bound mandate passes the runtime's verifier for the plan it was minted for (spec 448 rule 4, real builders)", () => {
  it('allowed for the checked plan', async () => {
    const reply = await requirementReply();
    expect(reply.requirement.planDigest).toBe(await planDigest(plan as never));
    const wire = await mintMandate(reply, async (h) => KEY.sign({ hash: h }));
    const d = await verifier().verify(request(asDelegation(wire), await planDigest(plan as never)));
    expect(d.decision, JSON.stringify(d.reasons)).toBe('allow');
  });
  it('mandate expires and renews at the runtime verifier', async () => {
    const now = Math.floor(Date.now() / 1000);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    try {
      const issue = async () => {
        const reply = await requirementReply();
        expect(reply.requirement.validUntil).toBeGreaterThan(Math.floor(Date.now() / 1000));
        const wire = await mintMandate(reply, hash => KEY.sign({ hash }));
        return { wire, until: reply.requirement.validUntil! };
      };
      const first = await issue();
      const consumer = verifier();
      const digest = await planDigest(plan as never);
      const judge = (wire: typeof first.wire) => consumer.verify(request(asDelegation(wire), digest));
      clock.mockReturnValue(first.until * 1000);
      expect((await judge(first.wire)).decision).toBe('allow');
      clock.mockReturnValue((first.until + 1) * 1000);
      const expired = await judge(first.wire);
      expect(expired.decision).toBe('deny');
      expect(JSON.stringify(expired.reasons)).toMatch(/validUntil|expir|window/i);
      expect((await judge((await issue()).wire)).decision).toBe('allow');
      expect((await judge(first.wire)).decision).toBe('deny');
    } finally { clock.mockRestore(); }
  });
  it('denied for any other plan, and a reply without a plan digest is never minted', async () => {
    const reply = await requirementReply();
    const wire = await mintMandate(reply, async (h) => KEY.sign({ hash: h }));
    const other = await planDigest({ steps: [{ id: 's0', toolId: 'organization.note', args: { text: 'something else' } }] } as never);
    expect((await verifier().verify(request(asDelegation(wire), other))).decision).toBe('deny');
    const { planDigest: _p, ...unbound } = reply.requirement;
    await expect(mintMandate({ ...reply, requirement: unbound } as never, async (h) => KEY.sign({ hash: h }))).rejects.toThrow(/not bound to a checked plan/);
  });
});
