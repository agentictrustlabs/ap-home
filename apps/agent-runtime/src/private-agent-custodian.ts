// Spec 470. Internal only. The private enrollment gate verifies the mailbox,
// pinned initial plan, one-use approval and purpose before it requests a signature.
import type { Hex } from 'viem';
import { custodyDerivationOpts } from './akcs.js';
import { deriveSubjectCustodian } from './custody-oidc.js';
import { chainedAuditSinkFor, type ChainedSinkEnv } from './audit-chain.js';

export type PrivateCustodyEnv = ChainedSinkEnv & Parameters<typeof custodyDerivationOpts>[0] & {
  A2A_CUSTODY_ROOT_KEY?: string;
};

export async function privateAgentCustodian(env: PrivateCustodyEnv, subject: { hash: string; rotation: number }) {
  if (!subject || typeof subject.hash !== 'string' || !/^[0-9a-f]{64}$/.test(subject.hash) ||
      !Number.isSafeInteger(subject.rotation) || subject.rotation < 0) throw Error('private_custody_subject_invalid');
  const opts = custodyDerivationOpts(env);
  if (opts.backend !== 'agentic-kms' && opts.localSubjectCustody !== 'explicit-root')
    throw Error('private_custody_backend_required');
  const auditSink = chainedAuditSinkFor(env);
  if (!auditSink || !env.A2A_INTERNAL_MARKER?.trim()) throw Error('private_custody_audit_unavailable');
  const { cSub, sign } = await deriveSubjectCustodian({ iss: 'email', sub: subject.hash }, env.A2A_CUSTODY_ROOT_KEY, {
    ...opts, auditSink, rotation: subject.rotation,
  });
  return Object.freeze({
    cSub,
    async sign(digest: Hex): Promise<Hex> {
      if (typeof digest !== 'string' || !/^0x(?!0{64}$)[0-9a-f]{64}$/.test(digest))
        throw Error('private_custody_digest_invalid');
      return sign(digest);
    },
  });
}
