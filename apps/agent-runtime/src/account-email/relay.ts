// The runtime's three calls out for account-only Email Verified: the issuer's record (vault host), the authority Worker,
// and the operator's status act. Private service bindings and the caller tokens the web-issued credentials already use.
import type { Hex } from 'viem';
import { evidenceCaller, type EvidenceEnv } from '../evidence/client.js';
import { senderCaller } from '../issuer-sender.js';
import type { AccountEmailStoreStep } from './home.js';
import type { AccountEmailKey, AccountStatusAct } from './key.js';
import type { AccountEmailOrder } from './order.js';
import { parseAccountEmailSettings } from './settings.js';
import { ACCOUNT_EMAIL_URLS } from './workers.js';

export interface AccountEmailRelayEnv extends EvidenceEnv {
  ACCOUNT_EMAIL?: string;
  ESTATE_MEMBERSHIP_ISSUER?: { fetch(request: Request): Promise<Response> };
  ESTATE_MEMBERSHIP_ISSUER_TOKEN?: string;
}
async function post(to: { fetch(r: Request): Promise<Response> } | undefined, url: string, token: string | undefined, body: unknown): Promise<unknown> {
  if (typeof to?.fetch !== 'function' || !token) throw Error('account_email_not_configured');
  const answer = await to.fetch(new Request(url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(28_000), headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  if (answer.status !== 200) throw Error('account_email_layer_refused');
  return answer.json();
}
export const accountEmailStore = (env: AccountEmailRelayEnv): AccountEmailStoreStep => async (step, body) =>
  ((await post(env.ESTATE_MEMBERSHIP_ISSUER, 'https://estate-membership-issuer.internal/v1/account-email/' + step, env.ESTATE_MEMBERSHIP_ISSUER_TOKEN?.trim(), body)) as { answer: Awaited<ReturnType<AccountEmailStoreStep>> }).answer;

export async function askAccountEmailAuthority(env: AccountEmailRelayEnv, order: AccountEmailOrder): Promise<Hex> {
  const { signature } = await post(env.ESTATE_CREDENTIAL_EVIDENCE, ACCOUNT_EMAIL_URLS.issue, evidenceCaller(env, 'issuer')?.token, order) as { signature?: unknown };
  if (typeof signature !== 'string' || !/^0x[0-9a-f]{130}$/.test(signature)) throw Error('account_email_signature_refused');
  return signature as Hex;
}

const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
const answer = (status: number, body: unknown) => Response.json(body, { status, headers });
/**
 * `POST /ops/account-email/status { member, act }` with the operator's own token. It can only take a credential away or
 * lift a suspension, and only the one this path issued to that person. `pending`: ask again.
 */
export async function accountEmailStatusRequest(env: AccountEmailRelayEnv, request: Request, key: () => AccountEmailKey): Promise<Response> {
  try {
    const token = /^Bearer ([\w-]{43,128})$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!env.ACCOUNT_EMAIL || ['cookie', 'origin', 'sec-fetch-site'].some((h) => request.headers.has(h)) ||
        !await senderCaller(token, parseAccountEmailSettings(env.ACCOUNT_EMAIL).callers.statusSha256)) return answer(403, { error: 'account_email_refused' });
    const text = await request.text(), body = JSON.parse(text.length <= 256 ? text : '') as { member?: unknown; act?: unknown };
    if (Object.keys(body).sort().join() !== 'act,member' || !['suspend', 'reinstate', 'revoke'].includes(String(body.act))) return answer(400, { error: 'invalid_action' });
    const store = accountEmailStore(env), held = await store('current', { member: body.member });
    if (!held?.credential) return answer(404, { error: 'account_email_not_held' });
    const state = await key().status(held.credential, body.act as AccountStatusAct, token);
    if (state === 'final' && body.act === 'revoke') await store('revoked', { operation: held.operation });
    return answer(200, { state });
  } catch (e) {
    const word = e instanceof Error && /^account_email_[a-z_]{3,40}$/.test(e.message) ? e.message : 'account_email_unavailable';
    console.warn(JSON.stringify({ kind: 'account_email_status_refused', error: word }));
    return answer(503, { error: 'account_email_unavailable' });
  }
}
