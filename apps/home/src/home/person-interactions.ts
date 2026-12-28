import type { Hex } from 'viem';
import { personProfileDigest } from '@ap-home/shared/person-access';
import { personProfileCommand } from '@ap-home/shared/person-profile';
import { CHAIN_ID } from '../lib/chain';
import type { ReservedSession } from './private-sign-in';
import { requestPerson } from './person-request';

export async function personInteraction(agent: Hex, op: 'record.get' | 'record.put', body: object): Promise<Record<string, unknown>> {
  const result = await requestPerson(agent, personProfileCommand.parse({ ...body, op }));
  if (!('ok' in result)) throw Error('profile_reply');
  return result;
}

export async function personProfileEnabled(agent: Hex) {
  const result = await requestPerson(agent, { op: 'profile.status' });
  return 'op' in result && result.op === 'profile.status' && result.enabled && (result.expires ?? 0) > Date.now() / 1000;
}

export async function disablePersonProfile(agent: Hex) {
  await requestPerson(agent, { op: 'profile.disable' });
}

/** Only called from the owner's explicit approval in Personal info. */
export async function enablePersonProfile(session: ReservedSession) {
  const prepared = await requestPerson(session.agent, { op: 'profile.prepare' });
  if (!('op' in prepared) || prepared.op !== 'profile.prepare') throw Error('profile_prepare');
  const { grant, digest } = prepared;
  const now = Date.now() / 1000;
  if (grant.owner !== session.agent || grant.method !== session.method || grant.iss !== location.origin ||
      grant.chainId !== CHAIN_ID || !session.expires || grant.expires > session.expires || grant.expires <= now ||
      grant.created > now + 30 || personProfileDigest(grant) !== digest) throw Error('profile_terms');
  let signature: Hex | undefined;
  if (grant.method === 'passkey') {
    const { loadPasskey, signWithPasskey, signWithDiscoverablePasskey } = await import('../lib/passkey');
    const signed = loadPasskey() ? await signWithPasskey(digest)
      : await signWithDiscoverablePasskey(digest, undefined, { preferLocalDevice: true });
    signature = signed.toLowerCase() as Hex;
  } else if (grant.method === 'siwe-eoa') {
    const { isRemotePersonaSession, remoteSignerActive } = await import('../lib/remote-signer');
    const { personalSign } = await import('../lib/wallet');
    if (!grant.controller || remoteSignerActive() || isRemotePersonaSession()) throw Error('profile_signer');
    signature = (await personalSign(grant.controller, digest)).toLowerCase() as Hex;
  }
  const result = await requestPerson(session.agent, { op: 'profile.enable', nonce: grant.nonce, confirm: true, signature });
  if (!('op' in result) || result.op !== 'profile.enable' || result.expires !== grant.expires) throw Error('profile_enable');
}
