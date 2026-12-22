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
//
// THE ASSERTION THE CONSENT IS FOR (audit 2026-12-02 H-14 review). The registry's consent digest covers only the parties,
// the agreement commitment and the credential hash — not the issuer, the schema, the credential type, the asking app or
// an expiry — so the same two signatures could accompany a DIFFERENT issuer-authorized assertion over the same covered
// fields. The parties' signature cannot be widened here: the registry recomputes exactly the six fields above, and a
// digest over more would not verify. What the Home does, as far as the verifier allows: a request must name the issuer,
// schema, credential type and an expiry; the page shows them beside the asking app; an expired or over-long request is
// refused; and the page returns, with the signature, the issuer-assertion digest it computed from what it showed
// (`JOINT_ISSUER_TYPEHASH`, the registry's own) so the app submits that assertion or a reviewer can see it did not.
// Binding these fields INTO the consent the registry checks waits on the contract (a consent typehash that adds issuer,
// schemaId, credentialType, the relying app and a validUntil, checked in `assertJointAgreement`).
import { encodeAbiParameters, keccak256, toBytes, type Address, type Hex } from 'viem';

/** Byte-equal to `AttestationRegistry.JOINT_CONSENT_TYPEHASH` and `@agenticprimitives/attestations`. */
export const JOINT_CONSENT_TYPEHASH: Hex = keccak256(toBytes(
  'JointAgreementConsent(address party1,address party2,bytes32 agreementCommitment,bytes32 credentialHash,uint256 chainId,address verifyingContract)',
));

/** Byte-equal to `AttestationRegistry.JOINT_ISSUER_TYPEHASH`. */
export const JOINT_ISSUER_TYPEHASH: Hex = keccak256(toBytes(
  'JointAgreementIssuerAttestation(address party1,address party2,address issuer,bytes32 schemaId,bytes32 credentialType,bytes32 credentialHash,bytes32 agreementCommitment,bytes32 offchainCredentialStatusList,uint256 chainId,address verifyingContract)',
));

/** What the consent is for, beyond what the registry's consent digest covers: shown, checked, returned — not yet signed. */
export interface ConsentAssertion {
  issuer: Address;
  schemaId: Hex;
  credentialType: Hex;
  statusList: Hex;
  relyingApp: string;
  /** Unix seconds; the page refuses at or after it. */
  expiresAt: number;
}

/** The issuer-assertion digest `assertJointAgreement` recomputes (ATT-1), from the consent's fields and its assertion. */
export function jointIssuerDigest(f: JointConsentFields, a: ConsentAssertion): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
    [JOINT_ISSUER_TYPEHASH, f.party1, f.party2, a.issuer, a.schemaId, a.credentialType, f.credentialHash, f.agreementCommitment, a.statusList, BigInt(f.chainId), f.verifyingContract],
  ));
}

/** The longest a consent request may stay signable. */
export const MAX_CONSENT_SECONDS = 366 * 24 * 3600;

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

export type ConsentRequest = Readonly<{
  appId: string;
  appLabel: string;
  returnUrl: string;
  state: string;
  /** Which of the two parties is signing here (the person's agent, or an organization her credential custodies). */
  party: Address;
  fields: Readonly<JointConsentFields>;
  /** Computed HERE from `fields` — never read from the request. */
  digest: Hex;
  /** The assertion the consent is for (issuer, schema, credential type, app, expiry) — shown and checked here. */
  assertion: Readonly<ConsentAssertion>;
  /** `jointIssuerDigest(fields, assertion)` — computed HERE, returned with the signature. */
  issuerDigest: Hex;
  /** The app's own words for the agreement. Shown as the app's description; NOT part of what is signed. */
  appDescription: string | null;
  /** Sign only this displayed request and build its callback, with no caller-supplied digest. */
  signAndReturn: (
    currentHref: () => string,
    signerFor: (party: Address) => Promise<(digest: Hex) => Promise<Hex>>,
  ) => Promise<string>;
}>;

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const B32 = /^0x[0-9a-fA-F]{64}$/;

export interface ConsentDeps {
  chainId: number;
  registry: Address;
  /** The registered relying app for `app`, or null. */
  appFor: (id: string) => { name?: string; redirect_uris: readonly string[] } | null;
  /** Is the return URL one this Home may send a result to? */
  returnAllowed: (url: string) => boolean;
  /** Unix seconds now (tests pass a clock). */
  now?: () => number;
}

/** Is this consent request still signable? (Checked when parsed and again at the moment of signing.) */
export const consentExpired = (r: Pick<ConsentRequest, 'assertion'>, nowSec = Math.floor(Date.now() / 1000)): boolean => nowSec >= r.assertion.expiresAt;

const sameOrigin = (a: string, b: string): boolean => {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
};

/** Parse a consent request URL into the fields the page shows and the digest it signs — or a refusal, in words. */
export function parseConsentRequest(href: string, deps: ConsentDeps): { ok: true; request: ConsentRequest } | { ok: false; error: string } {
  let u: URL;
  try { u = new URL(href); } catch { return { ok: false, error: 'not a consent request' }; }
  const q = (k: string) => (u.searchParams.get(k) ?? '').trim();
  const keys = [...u.searchParams.keys()];
  if (new Set(keys).size !== keys.length) return { ok: false, error: 'This consent request repeats a field.' };
  if (keys.some((key) => key.toLowerCase() === 'digest')) {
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
  const issuer = q('issuer'); const schema = q('schema'); const ctype = q('type'); const status = q('status') || `0x${'0'.repeat(64)}`;
  const expires = q('expires');
  if (!ADDR.test(issuer) || /^0x0{40}$/i.test(issuer)) return { ok: false, error: 'the request does not name the credential’s issuer' };
  if (!B32.test(schema) || !B32.test(ctype) || !B32.test(status)) return { ok: false, error: 'the request does not name the credential’s schema and type' };
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const nowSec = now();
  const expiresAt = /^\d{1,12}$/.test(expires) ? Number(expires) : NaN;
  if (!Number.isFinite(expiresAt)) return { ok: false, error: 'the request does not say when it expires' };
  if (expiresAt <= nowSec) return { ok: false, error: 'this consent request has expired, so nothing was signed — ask the app for a new one' };
  if (expiresAt > nowSec + MAX_CONSENT_SECONDS) return { ok: false, error: 'this consent request asks to stay open for more than a year' };
  const fields: JointConsentFields = {
    party1: party1 as Address, party2: party2 as Address,
    agreementCommitment: agreement as Hex, credentialHash: credential as Hex,
    chainId: deps.chainId, verifyingContract: deps.registry,
  };
  const assertion: ConsentAssertion = { issuer: issuer as Address, schemaId: schema as Hex, credentialType: ctype as Hex, statusList: status as Hex, relyingApp: app, expiresAt };
  const label = q('label');
  // Capture the same immutable fields shown by the page. Neither the signer nor the callback
  // can be redirected by a later navigation or a mutable request object.
  const request: ConsentRequest = {
    appId: app, appLabel: appConfig.name ?? app, returnUrl, state,
    party: party as Address, fields: Object.freeze(fields), digest: jointConsentDigest(fields),
    assertion: Object.freeze(assertion), issuerDigest: jointIssuerDigest(fields, assertion),
    appDescription: label ? label.slice(0, 280) : null,
    async signAndReturn(currentHref, signerFor) {
      const check = () => {
        if (currentHref() !== href) throw new Error('The consent request changed. Open the new request and review it again.');
        if (consentExpired(request, now())) throw new Error('This consent request expired. Ask the app for a new one.');
      };
      check();
      const sign = await signerFor(request.party);
      check();
      const signature = await sign(request.digest);
      check();
      const ret = new URL(request.returnUrl);
      ret.searchParams.set('consent_state', request.state);
      ret.searchParams.set('consent_party', request.party);
      ret.searchParams.set('consent_digest', request.digest);
      ret.searchParams.set('consent_sig', signature);
      ret.searchParams.set('consent_issuer_digest', request.issuerDigest);
      return ret.href;
    },
  };
  return { ok: true, request: Object.freeze(request) };
}
