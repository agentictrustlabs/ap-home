// Browser side of the private Home session. No local storage, remote callbacks,
// web DID resolution, public profile lookups or opaque digest signing.
import { hashDelegation } from '@agenticprimitives/delegation';
import type { DelegationWire } from '../lib/delegation';
import { readCustodyEpoch } from '@agenticprimitives/agent-account';
import { accountProofDigest, encodeAccountObject, parseDidPkhEip155, secureAccountBody } from '@agenticprimitives/verifiable-credentials/account';
import { membershipDecisionDigest, membershipParticipant, reviewMembership, type MembershipParticipant,
  type MembershipReview } from '@ap-home/shared/membership-decision';
import { createMembershipIntroduction, membershipDisclosure, signMembershipPresentation } from '@ap-home/shared/membership-exchange';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { ensureCsrfToken, resetCsrf } from '../csrf';
import { CHAIN, CHAIN_ID, CONTRACTS } from '../lib/chain';
import type { AskCommand } from './ask-command';

const failed = (): never => { throw Error('membership_unavailable'); };
const now = () => Math.floor(Date.now() / 1000);
const hash = (v: unknown): v is Hex => typeof v === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(v);
const did = (owner: string) => 'did:pkh:eip155:' + CHAIN_ID + ':' + owner.toLowerCase();

export function membershipTarget(signer: string, other: string, organization?: string) {
  const actor = signer.toLowerCase(), to = other.trim().toLowerCase();
  const r = membershipParticipant.safeParse({ chainId: CHAIN_ID, signer: actor,
    purpose: organization === undefined ? 'consent' : 'approval',
    org: organization === undefined ? to : organization.toLowerCase(), member: organization === undefined ? actor : to });
  return r.success && r.data.org !== r.data.signer && r.data.org !== r.data.member &&
    (organization === undefined || actor !== to) ? r.data : null;
}
export function membershipCommand(target: MembershipParticipant): AskCommand {
  const { org, member, purpose } = membershipParticipant.parse(target);
  const args = { org, credentialType: 'OrganizationMember' };
  return purpose === 'consent'
    ? { toolId: 'credential.request', args, message: 'Request my organization membership credential.' }
    : { toolId: 'credential.issue', args: { ...args, member }, message: 'Issue the member’s organization credential.' };
}

export interface MembershipClient {
  owner: Address;
  send(body: object): Promise<Record<string, unknown>>;
  epoch(): Promise<number>;
  sign(digest: Hex): Promise<Hex>;
}
export function membershipClient(owner: Address, token: string, sign: MembershipClient['sign']): MembershipClient {
  async function send(body: object, retry = true): Promise<Record<string, unknown>> {
    const response = await fetch('/a2a/session/organization-member', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'X-CSRF-Token': await ensureCsrfToken() },
      body: JSON.stringify(body),
    });
    const result = await response.json() as Record<string, unknown>;
    if (response.status === 403 && retry && result?.error === 'csrf invalid') {
      resetCsrf();
      return send(body, false);
    }
    if (!response.ok || !result) return failed();
    return result;
  }
  return { owner, send, sign, epoch: async () =>
    Number(await readCustodyEpoch(createPublicClient({ chain: CHAIN, transport: http('/a2a/rpc') }), owner)) };
}

function boundReview(raw: unknown, who: MembershipParticipant, wire?: DelegationWire) {
  const review = reviewMembership(raw, who, now());
  if (!review) return failed();
  if ('challenge' in review) return wire ? failed() : review;
  if (!wire || wire.delegator.toLowerCase() !== who.org ||
      hashDelegation({ ...wire, salt: BigInt(wire.salt) }, CHAIN_ID, CONTRACTS.delegationManager) !== review.scope.mandateDigest)
    return failed();
  return review;
}

export async function requestMembershipReview(c: MembershipClient, who: MembershipParticipant, wire?: DelegationWire) {
  const { member, org, purpose } = who;
  if (who.signer !== c.owner.toLowerCase() || who.chainId !== CHAIN_ID || (purpose === 'approval') !== !!wire) return failed();
  const r = await c.send({ action: 'draft', member, org, purpose, ...(wire && { wire }) });
  return boundReview(r.review, who, wire);
}

export async function decideMembership(c: MembershipClient, who: MembershipParticipant, shown: MembershipReview, wire?: DelegationWire) {
  const { member, org, signer, chainId, purpose } = who;
  const review = boundReview(shown, who, wire);
  if (!review || chainId !== CHAIN_ID || signer !== c.owner.toLowerCase() || await c.epoch() !== review.envelope.custodyEpoch)
    return failed();
  const { envelope } = review;
  const signature = await c.sign(membershipDecisionDigest(envelope));
  if (!reviewMembership(review, who, now())) return failed();
  // The issuer also needs a fresh response for this member, challenge and definition.
  const statement = 'challenge' in review ? encodeAccountObject(await secureAccountBody(
    'ApSubjectControlV1', review.challenge, envelope.agreementDigest, {
      did: did(c.owner), custodyEpoch: envelope.custodyEpoch, signTypedData: t => c.sign(accountProofDigest(t)),
    })) : undefined;
  if (!reviewMembership(review, who, now())) return failed();
  const r = await c.send({ action: 'decide', member, org, purpose, review, signature, ...(wire && { wire }), ...(statement ? { statement } : {}) });
  if (r.accepted !== true) return failed();
  return membershipCommand(who);
}

export type HeldMembership = {
  result: 'valid'; key: string; issuer: string; holder: string; 'verifier': string; agreementDigest: Hex;
  checkedAt: number; validUntil: string;
};
export async function checkMembership(c: MembershipClient, key: string): Promise<HeldMembership | 'revoked' | 'suspended' | 'unverified'> {
  const r = await c.send({ action: 'check', key });
  if (r.result === 'revoked' || r.result === 'suspended') return r.result;
  if (r.result !== 'valid' || r.holder !== did(c.owner) || r.chainId !== CHAIN_ID ||
      typeof r.issuer !== 'string' || parseDidPkhEip155(r.issuer)?.chainId !== CHAIN_ID || r.issuer === r.holder ||
      !hash(r.agreementDigest) || typeof r.checkedAt !== 'number' || !Number.isSafeInteger(r.checkedAt) ||
      typeof r.validUntil !== 'string' || !(Date.parse(r.validUntil) > Date.now()) ||
      typeof r.verifier !== 'string' || (r.verifier && (parseDidPkhEip155(r.verifier)?.chainId !== CHAIN_ID ||
        r.verifier === r.holder || r.verifier === r.issuer))) return 'unverified';
  return { result: 'valid', key, issuer: r.issuer, holder: r.holder, 'verifier': r.verifier,
    agreementDigest: r.agreementDigest, checkedAt: r.checkedAt, validUntil: r.validUntil };
}

export async function introduce(c: MembershipClient, held: HeldMembership, pairingDigest: string) {
  if (!hash(pairingDigest) || held.holder !== did(c.owner) || !held.verifier) return failed();
  const intro = await createMembershipIntroduction({ ...held, chainId: CHAIN_ID, pairingDigest,
    now: now(), custodyEpoch: await c.epoch(), sign: c.sign });
  const answer = await c.send({ action: 'introduce', introduction: intro.introduction });
  if (answer.channelBinding !== intro.channelBinding) return failed();
  return intro;
}
export async function reviewDisclosure(c: MembershipClient, held: HeldMembership, channelBinding: Hex, request: string) {
  if (!hash(channelBinding) || held.holder !== did(c.owner) || !held.verifier || request.length > 16384) return failed();
  const r = await c.send({ action: 'review', key: held.key, channelBinding, request });
  if (typeof r.credential !== 'string') return failed();
  const data = { ...held, request, channelBinding, credential: r.credential };
  const { releaseDigest, release } = membershipDisclosure({ ...data, now: now() });
  if (releaseDigest !== r.releaseDigest || held.key !== 'credential.received:organization:ap-account-v1:' + release.credentialDigests[0])
    return failed();
  return { data, releaseDigest, expires: release.expires };
}
export type Disclosure = Awaited<ReturnType<typeof reviewDisclosure>>;

export async function approveDisclosure(c: MembershipClient, shown: Disclosure) {
  const { data, releaseDigest } = shown;
  const { key, holder, request, channelBinding } = data;
  if (holder !== did(c.owner) || membershipDisclosure({ ...data, now: now() }).releaseDigest !== releaseDigest) return failed();
  const args = { key, request, channelBinding };
  const approval = await c.send({ ...args, action: 'approve', releaseDigest });
  if (approval.approved !== true) return failed();
  const custodyEpoch = await c.epoch();
  const presentation = await signMembershipPresentation({ ...data, sign: c.sign, custodyEpoch, now: now() });
  const response = await c.send({ ...args, action: 'present', presentation });
  if (response.presentation !== presentation || response.channelBinding !== channelBinding || response.request !== request ||
      typeof response.opening !== 'string' || !response.opening || now() >= shown.expires) return failed();
  return encodeAccountObject({ request, channelBinding, presentation, opening: response.opening });
}
