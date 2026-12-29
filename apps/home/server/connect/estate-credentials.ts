// POST /connect/estate-credentials — ONE request for the credentials this estate issues to the signed-in person
// (Ring 0 spec 465 D11, D12, §6.3: "one email, one code, two credentials").
//
//   body   { action: 'connect' | 'status' }, or { action: 'connect', begin: true } at the birth of an agent (spec 466 L7):
//          the runtime then keeps the request open while the estate's part runs, before the person's vault is ready
//   reply  { enabled: true, emailOffered, results: { member: <view>, email?: <view> } }
//          or the runtime's own refusal, unchanged: 404 not_configured (this estate issues nothing), 401, 403, 409, 503.
//
// The person's agent runtime runs the ceremony (`POST /session/estate-membership`): it asks the estate's issuer, keeps
// a credential only once it verifies, and answers with a view. This route adds the one thing the browser must never
// hold: the MAILBOX CHALLENGE RECEIPT the sign-in code left on this server. It is read here for the session's own
// subject (never an agent named in a body), sent to the runtime, and never returned.
//
//   connect, a receipt is held          types ['member','email'] + the receipt   → both credentials
//   connect, no receipt                 types ['member','email']                 → Estate Member; Email Verified is
//                                       (a passkey sign-in, or 300 s have passed)  reported as it is held, not asked for
//   the estate does not issue email     types ['member']                         → exactly the request the page made before
//   the estate attests its own names    'name' is added                          → Name Registered, from the registry itself
//
// `ESTATE_EMAIL_CREDENTIAL` is the switch for the email type. It is off unless it says `true`, and it also needs the
// mailbox challenge binding and its four pins: a Home whose sign-in code is still made on this server has no receipt
// to issue from. Nothing here issues, approves or verifies a credential, and a failure never falls back to another path.
//
// WAITING FOR PUBLICATION. The estate delivers a credential only against its latest confirmed status publication, so
// the runtime may answer `pending` for longer than a receipt lives. The receipt that opened a pending issuance is kept
// here (server-side, by agent) so a later request can collect what was signed. An expired receipt opens nothing at any
// checking layer; the issuer uses it only to find the issuance already in flight. It is deleted once the credential is held.
//
// Never log the receipt.
import { importJwks } from '@agenticprimitives/connect';
import { estateCredentialKeysAt } from '@ap-home/shared/estate-credential-types';
import type { MembershipStanding, MembershipView } from '@ap-home/shared/estate-membership';
import { isMailboxReceiptPayload, receiptAgent } from '@ap-home/shared/mailbox-receipt';
import { verifySession } from '../_lib/home-session';
import { mailboxPins, readMailboxReceipt, type MailboxEnv } from '../_lib/mailbox-challenge';
import { getServer, ownIssuer, resolveOrigin, type FnContext, type KVNamespace } from '../_lib/server-broker';

const json = (b: unknown, s = 200): Response =>
  new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store' } });

export interface EstateCredentialsEnv extends MailboxEnv {
  AUTH_CODES: KVNamespace;
  DEMO_SSO_AUD?: string;
  A2A_CUSTODY_URL?: string;
  /** `true` turns on Email Verified as this estate observed it. Anything else, or absent: the estate issues no email credential. */
  ESTATE_EMAIL_CREDENTIAL?: string;
}

export interface EstateCredentialsDeps {
  /** The verified Home session's subject (the person's agent as CAIP-10), or null. */
  session(request: Request, env: EstateCredentialsEnv, token: string): Promise<string | null>;
  /** The person's agent runtime, or null when this Home does not know where it is. */
  runtime(env: EstateCredentialsEnv): string | null;
  fetch: typeof fetch;
  /** Unix seconds. */
  now(): number;
}

/** Does this estate issue Email Verified from its own sign-in challenge? The switch, the binding and all four pins. */
export const estateEmailOffered = (env: EstateCredentialsEnv): boolean =>
  env.ESTATE_EMAIL_CREDENTIAL?.trim() === 'true' && !!env.MAILBOX_CHALLENGE && !!mailboxPins(env);

/** How long a receipt is kept for an issuance that is waiting for the estate's status publication. */
export const WAITING_RECEIPT_SECONDS = 24 * 60 * 60;
const waitingKey = (agent: string): string => `estate-email-waiting:${agent}`;

async function waitingReceipt(kv: KVNamespace, agent: string): Promise<string | null> {
  const raw = await kv.get(waitingKey(agent));
  if (!raw) return null;
  try {
    const jws = (JSON.parse(raw) as { jws?: unknown }).jws;
    return typeof jws === 'string' && jws.length <= 2048 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jws) ? jws : null;
  } catch { return null; }
}

/** The receipt's own agent, read without trusting it: used only to refuse keeping a receipt under another agent's key. */
function namedAgent(jws: string): string | null {
  try {
    const payload = JSON.parse(atob(jws.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as unknown;
    return isMailboxReceiptPayload(payload) ? payload.agent : null;
  } catch { return null; }
}

const STANDINGS: readonly MembershipStanding[] = ['valid', 'suspended', 'revoked', 'expired', 'unknown'];
const isoTime = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));
/** Only the view's own fields reach the browser, whatever the runtime sent. Null when it is not a view. */
function viewOf(v: unknown): MembershipView | null {
  const r = v as Record<string, unknown> | null;
  if (!r || typeof r !== 'object' || typeof r.held !== 'boolean') return null;
  return {
    held: r.held,
    ...(r.pending === true ? { pending: true as const } : {}),
    ...(r.pending === true && r.signed === true ? { signed: true as const } : {}),
    ...(STANDINGS.includes(r.standing as MembershipStanding) ? { standing: r.standing as MembershipStanding } : {}),
    ...(typeof r.issuer === 'string' && r.issuer.length <= 256 ? { issuer: r.issuer } : {}),
    ...(isoTime(r.validFrom) ? { validFrom: r.validFrom } : {}),
    ...(isoTime(r.validUntil) ? { validUntil: r.validUntil } : {}),
    ...(typeof r.name === 'string' && /^[a-z0-9-]{1,63}\.me$/.test(r.name) ? { name: r.name } : {}),
  };
}

export const estateCredentialsDeps: EstateCredentialsDeps = {
  session: async (request, env, token) => {
    const { jwks } = await getServer(env as never);
    const v = await verifySession(token, { keys: await importJwks(jwks), expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso', expectedIss: ownIssuer(request, env as never) }, env.AUTH_CODES as never);
    return v.ok ? String(v.session.sub) : null;
  },
  // The same place the browser's `/a2a/*` requests are sent (next.config.mjs).
  runtime: (env) => (env.A2A_CUSTODY_URL ?? process.env.DEMO_A2A_URL ?? '').trim().replace(/\/$/, '') || null,
  fetch: (...args) => fetch(...args),
  now: () => Math.floor(Date.now() / 1000),
};

export function makeEstateCredentials(deps: EstateCredentialsDeps = estateCredentialsDeps) {
  return async ({ request, env }: { request: Request; env: unknown }): Promise<Response> => {
    const e = env as EstateCredentialsEnv;
    const token = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token) return json({ error: 'session_required' }, 401);
    const body = (await request.json().catch(() => null)) as { action?: unknown; begin?: unknown } | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'action' && k !== 'begin') ||
        (body.action !== 'connect' && body.action !== 'status') ||
        (Object.hasOwn(body, 'begin') && (body.begin !== true || body.action !== 'connect'))) return json({ error: 'invalid_action' }, 400);
    const action = body.action;
    const sub = await deps.session(request, e, token).catch(() => null);
    const agent = sub ? receiptAgent(sub) : null;
    if (!agent) return json({ error: 'session_required' }, 401);
    const runtime = deps.runtime(e);
    if (!runtime) return json({ error: 'credential_action_unavailable' }, 503);

    const emailOffered = estateEmailOffered(e);
    // The receipt of this session's own subject: the fresh one the code left, else the one a pending issuance waits on.
    let fresh: string | null = null;
    let receipt: string | null = null;
    if (emailOffered && action === 'connect') {
      fresh = await readMailboxReceipt(e.AUTH_CODES, e, agent, deps.now());
      receipt = fresh ?? await waitingReceipt(e.AUTH_CODES, agent);
    }
    const nameOffered = estateCredentialKeysAt(resolveOrigin(request, e as never)).includes('name');
    const command = { action, types: ['member', ...(emailOffered ? ['email'] : []), ...(nameOffered ? ['name'] : [])], ...(receipt ? { receipt } : {}), ...(body.begin === true ? { begin: true } : {}) };

    let answer: Response;
    try {
      answer = await deps.fetch(`${runtime}/session/estate-membership`, {
        method: 'POST', redirect: 'error', cache: 'no-store',
        headers: {
          authorization: 'Bearer ' + token, 'content-type': 'application/json',
          // The runtime admits this Home's own origin, and its CSRF token is the browser's: it is forwarded, not minted.
          origin: resolveOrigin(request, e as never),
          ...(request.headers.get('x-csrf-token') ? { 'x-csrf-token': request.headers.get('x-csrf-token')! } : {}),
        },
        body: JSON.stringify(command),
      });
    } catch {
      return json({ error: 'credential_action_unavailable' }, 503);
    }
    const text = await answer.text().catch(() => '');
    let data: Record<string, unknown> | null = null;
    try { data = text && text.length <= 20_000 ? JSON.parse(text) as Record<string, unknown> : null; } catch { data = null; }
    if (!answer.ok) {
      // The runtime's refusal, by its word only. Nothing else it said is relayed.
      const error = typeof data?.error === 'string' && /^[a-z][a-z _]{1,48}$/.test(data.error) ? data.error : 'credential_action_unavailable';
      const home = error === 'canonical_home_required' && typeof data?.home === 'string' ? { home: data.home } : {};
      return json({ error, ...home }, [400, 401, 403, 404, 409, 503].includes(answer.status) ? answer.status : 503);
    }
    const results = data?.results as Record<string, unknown> | undefined;
    const member = viewOf(results?.member);
    const email = emailOffered ? viewOf(results?.email) : null;
    const name = nameOffered ? viewOf(results?.name) : null;
    if (!member || (emailOffered && !email) || (nameOffered && !name)) return json({ error: 'credential_action_unavailable' }, 503);

    if (email && receipt) {
      // Keep the receipt while the estate still owes this person a credential it has signed; drop it once it is held.
      try {
        if (email.held) await e.AUTH_CODES.delete(waitingKey(agent));
        else if (email.pending && fresh && namedAgent(fresh) === agent)
          await e.AUTH_CODES.put(waitingKey(agent), JSON.stringify({ jws: fresh }), { expirationTtl: WAITING_RECEIPT_SECONDS });
      } catch { /* the view is still true; a later code can collect the credential */ }
    }
    return json({ enabled: true, emailOffered, ...(data?.issuanceUnavailable === true && { issuanceUnavailable: true }),
      results: { member, ...(email ? { email } : {}), ...(name ? { name } : {}) } });
  };
}

export const onRequestPost = (ctx: FnContext): Promise<Response> => makeEstateCredentials()(ctx);
