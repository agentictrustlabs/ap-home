// Spec 470. Internal only. The private enrollment gate checks the verified login,
// pinned initial plan, one-use approval and purpose before it requests a signature.
import type { Hex } from 'viem';
import { custodyIdentity, type CustodySubject } from './private-agent-principal.js';
import { custodyDerivationOpts } from './akcs.js';
import { deriveSubjectCustodian } from './custody-oidc.js';
import { chainedAuditSinkFor, type ChainedSinkEnv } from './audit-chain.js';

export type PrivateCustodyEnv = ChainedSinkEnv & Parameters<typeof custodyDerivationOpts>[0] & {
  A2A_CUSTODY_ROOT_KEY?: string;
};

export async function privateAgentCustodian(env: PrivateCustodyEnv, subject: CustodySubject) {
  const identity = custodyIdentity(subject);
  const opts = custodyDerivationOpts(env);
  if (opts.backend !== 'agentic-kms' && opts.localSubjectCustody !== 'explicit-root')
    throw Error('private_custody_backend_required');
  const auditSink = chainedAuditSinkFor(env);
  if (!auditSink || !env.A2A_INTERNAL_MARKER?.trim()) throw Error('private_custody_audit_unavailable');
  const { cSub, sign } = await deriveSubjectCustodian(identity, env.A2A_CUSTODY_ROOT_KEY, {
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
