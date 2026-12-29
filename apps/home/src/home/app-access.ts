// Spec 471 step 2, the person's side: review the exact terms, sign them with the sign-in they already use, go back to
// the app. The private session never leaves Home, and nothing here creates an account on the network.
import { appAccessDigest, appAccessReply, type AppAccessGrant, type AppAccessReply } from '@ap-home/shared/app-access';
import type { Hex } from 'viem';
import { PRIVATE_SIGN_IN, PRIVATE_SIGN_IN_HEADER } from '../lib/private-sign-in';
import { forgetAppRequest } from '../lib/app-return';
import type { ReservedSession } from './private-sign-in';

const fail = (): never => { throw Error('app_access_unavailable'); };
async function ask(op: 'prepare' | 'approve' | 'continue' | 'list' | 'withdraw', agent: Hex, body: object = {}): Promise<Record<string, unknown>> {
  const r = await fetch('/connect/app-access/' + op, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'content-type': 'application/json', [PRIVATE_SIGN_IN_HEADER]: PRIVATE_SIGN_IN, 'x-home-agent': agent },
    body: JSON.stringify(body),
  });
  return r.ok ? await r.json() as Record<string, unknown> : fail();
}
export type AppReview = Extract<AppAccessReply, { op: 'prepare' }>;

export async function reviewApp(session: ReservedSession, path: string): Promise<AppReview> {
  const r = appAccessReply.parse(await ask('prepare', session.agent, { request: path }));
  // Sign only what is shown: the digest is recomputed here from the terms on screen.
  if (r.op !== 'prepare' || r.grant.owner !== session.agent || r.grant.method !== session.method ||
      appAccessDigest(r.grant) !== r.digest) return fail();
  return r;
}

async function sign(grant: AppAccessGrant, digest: Hex): Promise<Hex | undefined> {
  if (grant.method === 'passkey') {
    const { loadPasskey, signWithPasskey, signWithDiscoverablePasskey } = await import('../lib/passkey');
    return (loadPasskey() ? await signWithPasskey(digest)
      : await signWithDiscoverablePasskey(digest, undefined, { preferLocalDevice: true })).toLowerCase() as Hex;
  }
  if (grant.method === 'siwe-eoa') {
    const { isRemotePersonaSession, remoteSignerActive } = await import('../lib/remote-signer');
    const { personalSign } = await import('../lib/wallet');
    if (!grant.controller || remoteSignerActive() || isRemotePersonaSession()) return fail();
    return (await personalSign(grant.controller, digest)).toLowerCase() as Hex;
  }
  return undefined; // Email and Google: Home's key service signs these exact terms after this approval.
}

/** Approve and return the address that opens the app signed in. */
export async function allowApp(session: ReservedSession, path: string, review: AppReview): Promise<string> {
  const { grant, digest } = review;
  const signature = await sign(grant, digest);
  return returnTo(path, await ask('approve', session.agent, { request: path, nonce: grant.nonce, ...(signature && { signature }) }));
}
/** The same, under a permission given before and still running. Throws when there is none: then the person is asked. */
export const continueApp = async (session: ReservedSession, path: string): Promise<string> =>
  returnTo(path, await ask('continue', session.agent, { request: path }));

function returnTo(path: string, { redirect }: Record<string, unknown>): string {
  const asked = new URLSearchParams(path.slice(2)), back = new URL(String(redirect)), to = new URL(asked.get('redirect_uri')!);
  if (back.origin !== to.origin || back.pathname !== to.pathname || back.searchParams.get('state') !== asked.get('state') ||
      !back.searchParams.get('code')) return fail();
  forgetAppRequest();
  return back.href;
}
export async function allowedApps(agent: Hex) {
  const r = appAccessReply.parse(await ask('list', agent));
  return r.op === 'list' && r.owner === agent ? r.apps : fail();
}
export async function withdrawApp(agent: Hex, client_id: string) {
  if ((await ask('withdraw', agent, { client_id })).op !== 'withdraw') fail();
}
