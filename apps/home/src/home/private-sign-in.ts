// Draft 9. No regular session, recognition, provisioning or navigation paths here.
import { buildMessage } from '@agenticprimitives/connect-auth/siwe';
import { reply, type PrivateMethod, type PrivateGrant } from '@ap-home/shared/private-agent';
import type { Hex } from 'viem';
import { CHAIN_ID } from '../lib/chain';
import { loadPasskey, registerPasskey, signWithPasskey } from '../lib/passkey';
import { connectWallet, personalSign } from '../lib/wallet';
import { isRemotePersonaSession, remoteSignerActive } from '../lib/remote-signer';
import { SETUP_HEADER, SETUP_INTENT, PRIVATE_AGENT_PATH, PRIVATE_SIGN_IN, PRIVATE_SIGN_IN_HEADER, PRIVATE_SIWE_STATEMENT, verificationStart, verificationElapsed, signalPrivateChange } from '../lib/private-sign-in';

export type ReservedSession = { agent: Hex; method: PrivateMethod; elapsedMs?: number; expires?: number; grants?: PrivateGrant[] };
const fail = (): never => { throw Error('private_sign_in_failed'); };
async function call(path: string, body?: object, setupAgent?: Hex, expected?: Hex) {
  const r = await fetch('/connect/' + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', cache: 'no-store', credentials: 'same-origin', referrerPolicy: 'same-origin',
    headers: { [PRIVATE_SIGN_IN_HEADER]: PRIVATE_SIGN_IN,
      ...(expected && { 'x-home-agent': expected }),
      ...(setupAgent && { [SETUP_HEADER]: SETUP_INTENT, 'x-home-agent': setupAgent }),
      ...(body && { 'content-type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!r.ok) return fail();
  const result = await r.json();
  if (!result || typeof result !== 'object' || Array.isArray(result)) return fail();
  return result as Record<string, unknown>;
}
async function finish(method: PrivateMethod, path: string, body: object): Promise<ReservedSession> {
  const start = verificationStart();
  const result = await call(path, body);
  if (result.status !== 'reserved' || Object.keys(result).length !== 2 || typeof result.agent !== 'string' ||
      !/^0x(?!0{40}$)[0-9a-f]{40}$/.test(result.agent)) return fail();
  signalPrivateChange();
  return { agent: result.agent as Hex, method, elapsedMs: verificationElapsed(start) };
}

export const setupCall = (agent: Hex, path: string, body?: object) => call(path, body, agent);

export async function sendPrivateCode(email: string, setupAgent?: Hex) {
  const result = await call('email/start', { email: email.trim().toLowerCase() }, setupAgent);
  if (result.ok !== true || result.delivery !== 'sent' || 'devCode' in result) return fail();
}
export const verifyPrivateCode = (email: string, otp: string) =>
  finish('email', 'email/verify', { email: email.trim().toLowerCase(), otp: otp.trim() });

export async function privatePasskeyLogin(create = false) {
  const { aud, challenge } = await call('passkey-challenge');
  if (typeof aud !== 'string' || !aud || typeof challenge !== 'string' || !/^0x[0-9a-f]{64}$/.test(challenge)) return fail();
  const existing = loadPasskey();
  if (create && existing) return fail();
  // A unique user handle avoids replacing an earlier synced credential of the same label.
  const key = create ? await registerPasskey('Private agent ' + crypto.randomUUID()) : existing;
  if (!key || !key.pubKeyX || !key.pubKeyY) return fail();
  const signature = await signWithPasskey(challenge as Hex, { justCreated: create });
  return finish('passkey', 'passkey', { credentialIdDigest: key.credentialIdDigest,
    pubKeyX: key.pubKeyX.toString(), pubKeyY: key.pubKeyY.toString(), challenge, aud, signature });
}

export async function privateSiweLogin() {
  if (remoteSignerActive() || isRemotePersonaSession()) return fail();
  const { aud, nonce } = await call('nonce');
  if (typeof aud !== 'string' || !aud || typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) return fail();
  const address = await connectWallet(true);
  const message = buildMessage({ domain: location.host, address, uri: location.origin + PRIVATE_AGENT_PATH,
    chainId: CHAIN_ID, nonce, statement: PRIVATE_SIWE_STATEMENT });
  const signature = await personalSign(address, message);
  return finish('siwe-eoa', 'siwe', { message, signature, aud });
}
export async function closePrivateSession(expected?: Hex) {
  const result = await call('private-agent', { action: 'logout' }, undefined, expected);
  if (result.action !== 'logout') return fail();
}

export async function resumePrivateSession(): Promise<ReservedSession> {
  const r = reply.parse(await call('private-agent', { action: 'summary' }));
  if (r.action !== 'summary' || r.chainId !== CHAIN_ID || r.expires <= Date.now() / 1000) return fail();
  return { agent: r.agent, method: r.method, expires: r.expires, grants: r.grants };
}
