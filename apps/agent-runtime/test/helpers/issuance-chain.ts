// Test support for the estate's issuance chain (Ring 0 spec 465 §6.2.3): the ceremony's standing wire S, the
// approver key A, and a stand-in chain that says which digests the issuer agent approved and which are revoked.
// Everything above the chain client is the real code (`buildIssuanceStanding`, `deriveIssuanceChild`, the observed
// checks). A is a local key here; in an installation it is a key-service key only the approver Worker's caller uses.
import { recoverAddress, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { APPROVED_DIGEST_SENTINEL, hashDelegation, type Delegation, type EnforcerAddresses, type IssuanceStepV1, type IssuanceTypePin } from '@agenticprimitives/delegation';
import { buildIssuanceStanding, deriveIssuanceChild } from '../../src/evidence/issuance-standing.js';
import { observedChecksFrom } from './observed-chain.js';

export function issuanceChain(input: {
  chainId: number; issuer: Address; homeOrigin: string; issuerKeyId: string; audience: string;
  enforcers: EnforcerAddresses & { delegationManager: Address }; types?: IssuanceTypePin[];
}) {
  const { chainId, enforcers } = input;
  const key = privateKeyToAccount(generatePrivateKey());
  const ceremony = (approver: Address = key.address) => buildIssuanceStanding({
    issuer: input.issuer, approver, homeOrigin: input.homeOrigin, issuerKeyId: input.issuerKeyId, audience: input.audience,
    chainId, delegationManager: enforcers.delegationManager, enforcers, ...(input.types ? { types: input.types } : {}),
  });
  const built = ceremony();
  /** What the issuer agent has approved on chain (`approveDigest`), and what is revoked. */
  const approved = new Set<Hex>([built.standingHash]);
  const revoked = new Set<Hex>();
  const digestOf = (d: Delegation) => hashDelegation(d, chainId, enforcers.delegationManager);
  const checks = () => observedChecksFrom<Delegation>({
    delegationDigest: digestOf,
    isRevoked: d => revoked.has(digestOf(d)),
    // An approved-digest wire is valid when the account approved that digest; a key-signed wire by its key.
    verifySignature: async ({ signer, digest, signature }) => signature === APPROVED_DIGEST_SENTINEL
      ? signer.toLowerCase() === input.issuer.toLowerCase() && approved.has(digest)
      : (await recoverAddress({ hash: digest, signature })).toLowerCase() === signer.toLowerCase(),
  }, { CHAIN_ID: String(chainId), DELEGATION_MANAGER: enforcers.delegationManager });
  const sign = (digest: Hex) => key.sign({ hash: digest });
  /** The approver's child for one step, as `{ wire, standing }`; null when S does not cover it. */
  const child = async (actor: Address, step: IssuanceStepV1, now: number, standing = built.standing, signer: (d: Hex) => Promise<Hex> = sign) => {
    const out = await deriveIssuanceChild(standing, { actor, step, now }, signer);
    return out.ok ? { wire: out.wire, standing: out.standing } : null;
  };
  return { key, approver: key.address.toLowerCase() as Address, built, ceremony, approved, revoked, checks, sign, child, digestOf };
}
