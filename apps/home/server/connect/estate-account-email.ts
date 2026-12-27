// POST /connect/estate-account-email — a person's ACCOUNT-ONLY Email Verified (docs/runbooks/account-only-email.md).
// Its own credential beside the web-issued one (estate-credentials.ts), under its own approval, for listed residents.
//
//   body   { action: 'status' | 'connect' | 'export' }
//   reply  { enabled: false }                     this Home does not offer it, or not to this person
//          { enabled: true, view }                AccountEmailView
//          { enabled: true, file }                AccountEmailFile: an export, checked and valid now
//          the runtime's refusal, by its word: 401, 403, 409, 503
//
// `ESTATE_ACCOUNT_EMAIL` must say `true`; the runtime then decides who is listed. Like the web-issued route, this one
// adds the mailbox receipt the code left on this server, for the session's own subject, and never returns or logs it.
import type { AccountEmailFile, AccountEmailStanding, AccountEmailView } from '@ap-home/shared/account-email';
import { receiptAgent } from '@ap-home/shared/mailbox-receipt';
import { readMailboxReceipt } from '../_lib/mailbox-challenge';
import { resolveOrigin, type FnContext } from '../_lib/server-broker';
import { estateCredentialsDeps, estateEmailOffered, type EstateCredentialsDeps, type EstateCredentialsEnv } from './estate-credentials';

export interface AccountEmailHomeEnv extends EstateCredentialsEnv { ESTATE_ACCOUNT_EMAIL?: string }
const json = (b: unknown, s = 200): Response => Response.json(b, { status: s, headers: { 'cache-control': 'private, no-store' } });

const STANDINGS: readonly AccountEmailStanding[] = ['valid', 'suspended', 'revoked', 'expired', 'unknown'];
const time = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));
function viewOf(v: unknown): AccountEmailView | null {
  const r = v as Record<string, unknown> | null;
  if (!r || typeof r !== 'object' || typeof r.held !== 'boolean') return null;
  return { held: r.held, ...(r.pending === true ? { pending: true } : {}), ...(r.codeNeeded === true ? { codeNeeded: true } : {}),
    ...(STANDINGS.includes(r.standing as AccountEmailStanding) ? { standing: r.standing as AccountEmailStanding } : {}),
    ...(typeof r.issuer === 'string' && /^did:pkh:eip155:\d+:0x[0-9a-f]{40}$/.test(r.issuer) ? { issuer: r.issuer } : {}),
    ...(time(r.validFrom) ? { validFrom: r.validFrom } : {}), ...(time(r.validUntil) ? { validUntil: r.validUntil } : {}) };
}

function fileOf(v: unknown): AccountEmailFile | null {
  const f = (v as { file?: Record<string, unknown> } | null)?.file, object = (o: unknown): o is object => !!o && typeof o === 'object' && !Array.isArray(o);
  return f && object(f.credential) && object(f.agreement) && typeof f.anchorSalt === 'string' && /^0x[0-9a-f]{64}$/.test(f.anchorSalt)
    ? { credential: f.credential, anchorSalt: f.anchorSalt, agreement: f.agreement } : null;
}

export function makeEstateAccountEmail(deps: EstateCredentialsDeps = estateCredentialsDeps) {
  return async ({ request, env }: { request: Request; env: unknown }): Promise<Response> => {
    const e = env as AccountEmailHomeEnv;
    if (e.ESTATE_ACCOUNT_EMAIL?.trim() !== 'true' || !estateEmailOffered(e)) return json({ enabled: false });
    const token = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token) return json({ error: 'session_required' }, 401);
    const body = await request.json().catch(() => null) as { action?: unknown } | null;
    if (!body || typeof body !== 'object' || Object.keys(body).join() !== 'action' || !['connect', 'status', 'export'].includes(String(body.action))) return json({ error: 'invalid_action' }, 400);
    const sub = await deps.session(request, e, token).catch(() => null), agent = sub ? receiptAgent(sub) : null;
    if (!agent) return json({ error: 'session_required' }, 401);
    const runtime = deps.runtime(e);
    if (!runtime) return json({ error: 'credential_action_unavailable' }, 503);
    const receipt = body.action === 'connect' ? await readMailboxReceipt(e.AUTH_CODES, e, agent, deps.now()) : null;
    try {
      const answer = await deps.fetch(`${runtime}/session/estate-account-email`, {
        method: 'POST', redirect: 'error', cache: 'no-store',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', origin: resolveOrigin(request, e as never),
          ...(request.headers.get('x-csrf-token') ? { 'x-csrf-token': request.headers.get('x-csrf-token')! } : {}) },
        body: JSON.stringify({ action: body.action, ...(receipt ? { receipt } : {}) }),
      });
      const text = await answer.text(), data = JSON.parse(text.length <= 40_000 ? text : 'null') as { error?: unknown } | null;
      if (answer.status === 404 && data?.error === 'not_configured') return json({ enabled: false });
      if (!answer.ok) return json({ error: typeof data?.error === 'string' && /^[a-z][a-z _]{1,48}$/.test(data.error) ? data.error : 'credential_action_unavailable' }, [400, 401, 403, 409].includes(answer.status) ? answer.status : 503);
      const file = body.action === 'export' ? fileOf(data) : null;
      if (file) return json({ enabled: true, file });
      const view = viewOf(data);
      return view ? json({ enabled: true, view }) : json({ error: 'credential_action_unavailable' }, 503);
    } catch { return json({ error: 'credential_action_unavailable' }, 503); }
  };
}
export const onRequestPost = (ctx: FnContext): Promise<Response> => makeEstateAccountEmail()(ctx);
