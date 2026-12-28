// Spec 470, deployed PKH only. The pinned account package signs canonical presentations,
// but predates the private introduction and one-use release helpers. Keep those two wire
// bindings byte-for-byte compatible until the newer suite is available to Home.
import {
  ACCOUNT_PRESENTATION_TYPE, ACCOUNT_PROOF_DOMAIN_NAME, ACCOUNT_PROOF_DOMAIN_VERSION, ACCOUNT_PROOF_TYPE,
  MAX_ACCOUNT_PRESENTATION_SECONDS, accountDigest, accountObjectFault, accountProofDigest,
  accountSignatureKind, accountVerificationMethod, decodeAccountObject, encodeAccountObject,
  newAccountAnchorSalt, parseDidPkhEip155, secureAccountBody,
  type AccountCredentialBody, type AccountPresentationBody, type AccountRequestBody, type AccountSecured,
} from '@agenticprimitives/verifiable-credentials/account';
import { hashTypedData, type Hex } from 'viem';
import { z } from 'zod';

const digest = z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/).transform(x => x as Hex);
const intro = z.strictObject({
  type: z.literal('ApAgentIntroductionV1'), profile: z.literal('ap-account-v1'),
  id: z.string().regex(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  from: z.string(), to: z.string(), agreementDigest: digest, pairingDigest: digest,
  purpose: z.literal('workshop-admission'), nonce: digest, created: z.int().positive(), expires: z.int().positive(),
});
const signedIntro = intro.extend({
  proof: z.strictObject({ type: z.literal(ACCOUNT_PROOF_TYPE), verificationMethod: z.string(),
    proofPurpose: z.literal('authentication'), custodyEpoch: z.int().nonnegative(),
    proofValue: z.string().max(4098).refine(v => !!accountSignatureKind(v)).transform(x => x as Hex) }),
});

type Channel = { holder: string; 'verifier': string; agreementDigest: Hex; now: number };
type Signer = { custodyEpoch: number; sign(digest: Hex): Promise<Hex> };

function introDigest(body: z.infer<typeof intro>, custodyEpoch: number, chainId: number) {
  const from = parseDidPkhEip155(body.from);
  if (!from || from.chainId !== chainId || parseDidPkhEip155(body.to)?.chainId !== chainId ||
      body.from === body.to || !Number.isSafeInteger(custodyEpoch) || custodyEpoch < 0) throw Error('membership_pairing');
  return hashTypedData({
    domain: { name: ACCOUNT_PROOF_DOMAIN_NAME, version: ACCOUNT_PROOF_DOMAIN_VERSION, chainId, verifyingContract: from.address },
    primaryType: 'ApAgentIntroductionV1',
    types: { ApAgentIntroductionV1: [
      { name: 'bodyDigest', type: 'bytes32' }, { name: 'agreementDigest', type: 'bytes32' },
      { name: 'custodyEpoch', type: 'uint64' },
    ] },
    message: { bodyDigest: accountDigest(body), agreementDigest: body.agreementDigest, custodyEpoch: BigInt(custodyEpoch) },
  });
}
function binding(signed: z.infer<typeof signedIntro>) {
  return accountDigest({ domain: 'ap-introduction-v1', introductionDigest: accountDigest(signed), pairingDigest: signed.pairingDigest });
}

export async function createMembershipIntroduction(i: Channel & Signer & { chainId: number; pairingDigest: Hex }) {
  const body = intro.parse({
    type: 'ApAgentIntroductionV1', profile: 'ap-account-v1', id: 'urn:uuid:' + crypto.randomUUID(),
    from: i.holder, to: i.verifier, agreementDigest: i.agreementDigest, pairingDigest: i.pairingDigest,
    purpose: 'workshop-admission', nonce: newAccountAnchorSalt(), created: i.now, expires: i.now + 300,
  });
  const signature = await i.sign(introDigest(body, i.custodyEpoch, i.chainId));
  const signed = signedIntro.parse({ ...body, proof: {
    type: ACCOUNT_PROOF_TYPE, verificationMethod: accountVerificationMethod(i.holder), proofPurpose: 'authentication',
    custodyEpoch: i.custodyEpoch, proofValue: signature.toLowerCase(),
  } });
  return { introduction: encodeAccountObject(signed), channelBinding: binding(signed) };
}

/** The caller must independently check the returned digest/signature pair at the pinned current head. */
export function membershipIntroduction(i: Channel & { chainId: number; introduction: string }) {
  const signed = signedIntro.parse(decodeAccountObject(i.introduction));
  const { proof, ...body } = signed;
  if (body.from !== i.holder || body.to !== i.verifier || body.agreementDigest !== i.agreementDigest ||
      proof.verificationMethod !== accountVerificationMethod(i.holder) || body.created > i.now ||
      body.expires <= i.now || body.expires - body.created > 300) throw Error('membership_pairing');
  return { digest: introDigest(body, proof.custodyEpoch, i.chainId), signature: proof.proofValue,
    custodyEpoch: proof.custodyEpoch, channelBinding: binding(signed), expires: body.expires };
}

export type MembershipResponse = Channel & { request: string; credential: string; channelBinding: Hex; issuer: string };

/** Refuse any extra field, subject or retention. This comparison complements the account verifier
 * in the member's agent, which checks signatures and current status before opening or releasing. */
export function membershipDisclosure(i: MembershipResponse) {
  const raw = decodeAccountObject(i.request), vc = decodeAccountObject(i.credential);
  if (!raw || !vc || accountObjectFault('ApRequestV1', raw) || accountObjectFault('ApCredentialV1', vc))
    throw Error('membership_documents');
  const request = raw as unknown as AccountSecured<AccountRequestBody>;
  const credential = vc as unknown as AccountSecured<AccountCredentialBody>;
  const { credentialSubject: claim } = credential;
  const { holder, issuer, agreementDigest, channelBinding } = i;
  const workshopDid = i.verifier;
  const chain = parseDidPkhEip155(holder)?.chainId;
  if (!chain || new Set([holder, workshopDid, issuer]).size !== 3 ||
      [workshopDid, issuer].some(d => parseDidPkhEip155(d)?.chainId !== chain) ||
      !Number.isSafeInteger(i.now) || i.now < request.created || i.now >= request.expires ||
      request.holder !== holder || request.verifier !== workshopDid || request.issuer !== issuer ||
      request.agreementDigest !== agreementDigest || request.channelBinding !== channelBinding ||
      request.purpose !== 'workshop-admission' || request.retentionSeconds !== 0 || request.onwardSharing !== false ||
      request.queries.length !== 1 || request.queries[0]?.id !== 'q1' ||
      accountDigest(request.queries[0].fields) !== accountDigest(['/credentialSubject/member', '/credentialSubject/organization']) ||
      credential.definitionDigest !== request.definitionDigest || credential.agreementDigest !== agreementDigest ||
      credential.issuer !== issuer || credential.type[1] !== 'OrganizationMember' || claim.id !== holder ||
      claim.member !== true || claim.organization !== issuer.slice('did:pkh:'.length) || Object.keys(claim).length !== 3 ||
      Date.parse(credential.validFrom) > i.now * 1000 || Date.parse(credential.validUntil) <= i.now * 1000)
    throw Error('membership_scope');
  const release = {
    holder, 'verifier': workshopDid, issuer, agreementDigest, channelBinding, requestDigest: accountDigest(request),
    definitionDigest: request.definitionDigest, credentialDigests: [accountDigest(credential)] as const,
    purpose: request.purpose, retentionSeconds: request.retentionSeconds, onwardSharing: request.onwardSharing,
    expires: request.expires,
  };
  return { request, credential, release, releaseDigest: accountDigest({ domain: 'ap-account-release-v1', release }) };
}

export function membershipPresentationBody(i: MembershipResponse): AccountPresentationBody {
  const { request, credential, release } = membershipDisclosure(i);
  const { proof: _proof, ...unsigned } = credential;
  return {
    '@context': credential['@context'], type: ['VerifiablePresentation', ACCOUNT_PRESENTATION_TYPE],
    agreementDigest: request.agreementDigest, holder: i.holder, audience: i.verifier, nonce: request.nonce,
    requestDigest: release.requestDigest, channelBinding: i.channelBinding, created: i.now,
    expires: Math.min(i.now + MAX_ACCOUNT_PRESENTATION_SECONDS, request.expires),
    answers: [{ queryId: 'q1', bodyDigest: accountDigest(unsigned), securedDigest: release.credentialDigests[0] }],
    verifiableCredential: [credential],
  };
}

export async function signMembershipPresentation(i: MembershipResponse & Signer): Promise<string> {
  const body = membershipPresentationBody(i);
  return encodeAccountObject(await secureAccountBody('ApPresentationV1', body, body.agreementDigest, {
    did: i.holder, custodyEpoch: i.custodyEpoch, signTypedData: data => i.sign(accountProofDigest(data)),
  }));
}
