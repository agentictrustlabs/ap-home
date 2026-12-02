// TWO-PARTY AGREEMENT CONSENT — what is signed is what is shown (spec 448 rule 11; audit 2026-12-02 H-14 / P6-1).
//
// The Home never signs a digest a relying app hands it. The app hands it the FIELDS of the consent — the two parties,
// the agreement commitment, the credential hash — and the Home computes the digest itself, exactly as
// `AttestationRegistry.assertJointAgreement` recomputes it on chain:
//
//   keccak256(abi.encode(JOINT_CONSENT_TYPEHASH, party1, party2, agreementCommitment, credentialHash, chainId, registry))
//
// with chainId and the registry taken from this Home's deployment, never from the request. A digest built that way is
// a JointAgreementConsent and nothing else: it cannot be the EIP-712 hash of a delegation or a user operation, so a
// consent signature cannot be replayed as one. A request that carries a raw `digest` is refused outright.
import { encodeAbiParameters, keccak256, toBytes, type Address, type Hex } from 'viem';

/** Byte-equal to `AttestationRegistry.JOINT_CONSENT_TYPEHASH` and `@agenticprimitives/attestations`. */
export const JOINT_CONSENT_TYPEHASH: Hex = keccak256(toBytes(
  'JointAgreementConsent(address party1,address party2,bytes32 agreementCommitment,bytes32 credentialHash,uint256 chainId,address verifyingContract)',
));

export interface JointConsentFields {
  party1: Address;
  party2: Address;
  agreementCommitment: Hex;
  credentialHash: Hex;
  chainId: number;
  verifyingContract: Address;
}

export function jointConsentDigest(f: JointConsentFields): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'address' }, { type: 'address' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
    [JOINT_CONSENT_TYPEHASH, f.party1, f.party2, f.agreementCommitment, f.credentialHash, BigInt(f.chainId), f.verifyingContract],
  ));
}

export interface ConsentRequest {
  appId: string;
  appLabel: string;
  returnUrl: string;
  state: string;
  /** Which of the two parties is signing here (the person's agent, or an organization her credential custodies). */
  party: Address;
  fields: JointConsentFields;
  /** Computed HERE from `fields` — never read from the request. */
  digest: Hex;
  /** The app's own words for the agreement. Shown as the app's description; NOT part of what is signed. */
  appDescription: string | null;
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const B32 = /^0x[0-9a-fA-F]{64}$/;

export interface ConsentDeps {
  chainId: number;
  registry: Address;
  /** The registered relying app for `app`, or null. */
  appFor: (id: string) => { name?: string; redirect_uris: readonly string[] } | null;
  /** Is the return URL one this Home may send a result to? */
  returnAllowed: (url: string) => boolean;
}

const sameOrigin = (a: string, b: string): boolean => {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
};

/** Parse a consent request URL into the fields the page shows and the digest it signs — or a refusal, in words. */
export function parseConsentRequest(href: string, deps: ConsentDeps): { ok: true; request: ConsentRequest } | { ok: false; error: string } {
  let u: URL;
  try { u = new URL(href); } catch { return { ok: false, error: 'not a consent request' }; }
  const q = (k: string) => (u.searchParams.get(k) ?? '').trim();
  if (u.searchParams.has('digest')) {
    return { ok: false, error: 'This request names a digest to sign. Your Home signs only a consent it builds itself from the agreement’s details, so nothing was signed.' };
  }
  const app = q('app'); const returnUrl = q('return'); const state = q('state');
  const party = q('party'); const party1 = q('party1'); const party2 = q('party2');
  const agreement = q('agreement'); const credential = q('credential');
  if (!app || !returnUrl || !state) return { ok: false, error: 'the request does not say which app is asking or where to return' };
  if (![party, party1, party2].every((a) => ADDR.test(a))) return { ok: false, error: 'the request does not name both parties and which one is signing' };
  if (!B32.test(agreement) || !B32.test(credential)) return { ok: false, error: 'the request does not name the agreement and its credential' };
  if (party1.toLowerCase() === party2.toLowerCase()) return { ok: false, error: 'an agreement needs two different parties' };
  if (party.toLowerCase() !== party1.toLowerCase() && party.toLowerCase() !== party2.toLowerCase()) return { ok: false, error: 'the signing party is not one of the agreement’s two parties' };
  if (!ADDR.test(deps.registry) || /^0x0{40}$/i.test(deps.registry)) return { ok: false, error: 'this estate has no attestation registry, so no consent can be signed here' };
  const appConfig = deps.appFor(app);
  if (!appConfig) return { ok: false, error: 'the asking app is not registered with this Home' };
  if (!deps.returnAllowed(returnUrl) || !appConfig.redirect_uris.some((r) => sameOrigin(r, returnUrl))) return { ok: false, error: 'the return address is not the asking app’s' };
  const fields: JointConsentFields = {
    party1: party1 as Address, party2: party2 as Address,
    agreementCommitment: agreement as Hex, credentialHash: credential as Hex,
    chainId: deps.chainId, verifyingContract: deps.registry,
  };
  const label = q('label');
  return {
    ok: true,
    request: {
      appId: app, appLabel: appConfig.name ?? app, returnUrl, state,
      party: party as Address, fields, digest: jointConsentDigest(fields),
      appDescription: label ? label.slice(0, 280) : null,
    },
  };
}
