import { recoverMessageAddress, type Hex } from 'viem';
import { ESTATE_CREDENTIAL_TYPE_NAMES } from '@ap-home/shared/estate-credential-types';
import { reservedRequestDigest, personHomeAt, type MemberReply } from '@ap-home/shared/person-access';
import { CHAIN_ID } from '../lib/chain';
import type { ReservedSession } from './private-sign-in';
import { requestPerson } from './person-request';

type Result = Extract<MemberReply, { op: 'member.check' | 'member.issue' }>;
export type MemberState = Result['state'];
const deviceApproval = (session: ReservedSession) => session.method === 'passkey' || session.method === 'siwe-eoa';

export function memberSupported() {
  return process.env.NEXT_PUBLIC_ACCOUNT_FIRST_HOME === '1' && typeof location !== 'undefined' &&
    !!personHomeAt(location.origin, CHAIN_ID);
}

function active(session: ReservedSession, signal: AbortSignal, expires = session.expires) {
  if (signal.aborted || !memberSupported() || !session.expires || !expires || expires > session.expires ||
      expires <= Date.now() / 1000) throw Error('membership_expired');
}

// A device proves this specific membership request. Never reuse the original
// login, the profile grant, a remote signer or a previously prepared challenge.
async function approve(session: ReservedSession, signal: AbortSignal) {
  if (!deviceApproval(session)) throw Error('membership_method');
  const result = await requestPerson(session.agent, { op: 'member.prepare' }, signal);
  if (!('op' in result) || result.op !== 'member.prepare') throw Error('membership_prepare');
  const { proof, digest } = result;
  active(session, signal, proof.expires);
  if (proof.owner !== session.agent || proof.chainId !== CHAIN_ID || proof.iss !== location.origin ||
      proof.method !== session.method || proof.created > Date.now() / 1000 + 30 ||
      reservedRequestDigest(proof) !== digest) throw Error('membership_terms');
  let signature: Hex;
  if (proof.method === 'siwe-eoa' && proof.controller) {
    const { personalSign, walletSelectionMatches } = await import('../lib/wallet');
    if (!await walletSelectionMatches(proof.controller)) throw Error('membership_signer');
    active(session, signal, proof.expires);
    signature = (await personalSign(proof.controller, digest)).toLowerCase() as Hex;
    if (signature.length !== 132 ||
        (await recoverMessageAddress({ message: { raw: digest }, signature })).toLowerCase() !== proof.controller ||
        !await walletSelectionMatches(proof.controller)) throw Error('membership_signer');
  } else if (proof.method === 'passkey' && proof.controller === null) {
    const { loadPasskey, signWithPasskey, signWithDiscoverablePasskey } = await import('../lib/passkey');
    active(session, signal, proof.expires);
    signature = (loadPasskey() ? await signWithPasskey(digest)
      : await signWithDiscoverablePasskey(digest, undefined, { preferLocalDevice: true })).toLowerCase() as Hex;
  } else throw Error('membership_signer');
  active(session, signal, proof.expires);
  return requestPerson(session.agent, { op: 'member.issue', nonce: proof.nonce, signature }, signal);
}

/** Only a verified service reply can set ready. Check the returned file also
 * describes this agent, achievement, Home and validity period. Never promote
 * an imported private copy, persist the JWT in UI state or follow its URLs. */
export async function estateMember(session: ReservedSession, signal: AbortSignal, action: 'check' | 'request' | 'download') {
  active(session, signal);
  const result = action === 'request' ? await approve(session, signal)
    : await requestPerson(session.agent, { op: 'member.check' }, signal);
  active(session, signal);
  if (!('op' in result) || (result.op !== 'member.check' && result.op !== 'member.issue') ||
      (result.state === 'approval' && !deviceApproval(session))) throw Error('membership_reply');
  if (result.state !== 'ready') return { state: result.state };
  const { inspectCredential } = await import('../components/portal/AgentCredentials.inspect');
  active(session, signal);
  if (!result.credential) throw Error('membership_missing');
  const home = personHomeAt(location.origin, CHAIN_ID);
  if (!home) throw Error('membership_expired');
  const vc = inspectCredential(result.credential, session.agent, CHAIN_ID);
  const type = ESTATE_CREDENTIAL_TYPE_NAMES.member;
  if (vc.type !== type.signedType || vc.achievementId !== type.typeId || vc.format !== 'vc+jwt' ||
      vc.subject !== 'did:pkh:eip155:' + CHAIN_ID + ':' + session.agent ||
      vc.issuer !== 'did:web:' + location.host + ':a:' + home.issuer ||
      vc.definitionDigest !== home.definitionDigest || vc.policyDigest !== home.policyDigest ||
      vc.time !== 'Within stated dates')
    throw Error('membership_mismatch');
  if (action === 'download') {
    const { downloadPrivateText } = await import('../components/portal/AgentCredentials');
    active(session, signal);
    downloadPrivateText(vc.body, 'estate-member.vc.jwt', 'application/vc+jwt');
  }
  return { state: result.state, validUntil: vc.validUntil };
}
