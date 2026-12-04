import { approvalDigestsToSign } from '@agenticprimitives/orchestration/approval';
import type { Hex } from 'viem';

/** What the runtime offers (runtime `StepApprovalWithMandateV1`). */
export interface StepApprovalOffer {
  approver: string;
  stepRef: string; toolId: string; capabilityId: string;
  args: Record<string, unknown>;
  obligations: Array<{ kind: string }>;
}

/** The offer, shape-checked and held to the delegator: an approved hash in HER operation answers only for her. */
export function stepApprovalOf(reply: { delegator: string; stepRef: string; capability: string; stepApproval?: unknown }): StepApprovalOffer | null {
  const o = reply.stepApproval as StepApprovalOffer | undefined;
  if (!o) return null;
  const ok = typeof o === 'object' && typeof o.approver === 'string' && /^0x[0-9a-fA-F]{40}$/.test(o.approver)
    && o.approver.toLowerCase() === reply.delegator.toLowerCase()
    && typeof o.stepRef === 'string' && o.stepRef === reply.stepRef
    && typeof o.toolId === 'string' && o.toolId.length > 0
    && typeof o.capabilityId === 'string' && o.capabilityId === reply.capability
    && !!o.args && typeof o.args === 'object' && !Array.isArray(o.args)
    && Array.isArray(o.obligations) && o.obligations.length > 0 && o.obligations.every((x) => x && x.kind === 'second-party-approval');
  if (!ok) throw new Error('the agent asked for an approval of this step that is not hers to give here — nothing was signed');
  return o;
}

/** The digests of her approval of this step under the mandate `mandateRef`, one per obligation, in the loop's order. */
export async function stepApprovalDigests(offer: StepApprovalOffer, mandateRef: Hex, planDigest: string): Promise<Hex[]> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(mandateRef)) throw new Error('the mandate digest is required — an approval names the mandate it is for');
  if (typeof planDigest !== 'string' || !planDigest) throw new Error('the mandate is not bound to a checked plan — no approval is bound to it');
  const { approver, stepRef, toolId, capabilityId, args, obligations } = offer;
  const evidence = { mandateRef, countedUnder: mandateRef, intentDigest: '', evaluatedAt: 0, verdicts: [] };
  const approvals = await approvalDigestsToSign({
    approver, planDigest, obligations,
    step: {
      runRef: `mandate:${mandateRef.toLowerCase()}`, stepRef, index: 0,
      step: { id: stepRef, toolId, args }, tool: { id: toolId, description: '' }, args,
      capability: { id: capabilityId, action: 'write' }, risk: 'high',
    },
    evidence,
  });
  // An unencodable argument gives Ring 0's receipt sentinel. It cannot identify the act being signed.
  if (approvals.some(({ binding }) => !/^sha256-jcs-v1:[a-f0-9]{64}$/.test(binding.argsDigest))) {
    throw new Error('the offered step arguments have no canonical digest');
  }
  return approvals.map(({ digest }) => digest);
}

/** The words the card and the voice say for it. */
export const stepApprovalWords = (capabilityWords: string): string =>
  `your own approval of this step (${capabilityWords}) — a high-risk act needs it, and it counts only under this authority`;
