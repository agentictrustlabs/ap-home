// /connect/resolution — the Home's proxy to the live private-resolution Workers (spec 338 W6-b).
//
// WHY A PROXY AND NOT A DIRECT BROWSER CALL: `demo-publications` and `demo-resolver` gate their WRITE
// routes with operator bearer tokens. Those authenticate whoever runs the store — they are not
// authority, but they must not reach a browser, so the Home holds them server-side and forwards.
//
// WHAT THE HOME DOES **NOT** DO: sign. The publication and the grant arrive already signed by the
// principal's custody path (SIWE EOA / passkey SA / KMS), and the Workers verify those signatures
// ON-CHAIN before storing. If the Home signed on the user's behalf, the whole "the principal
// authorized this" claim would collapse into "the Home said so".
//
// So: the Home is a courier for the operator token. The authority over a grant or publication is its signature,
// verified at the Worker on chain; delegation at the origin (ADR-0056). What the Home decides is WHOSE session may
// spend the operator token on which agent's behalf (spec 448 rule 1, REVIEW2 HOME-integration B3): a publish or an
// issue only for an agent the session may act for (`mayActFor`, at custody grade), and a revoke only for a grant whose
// ISSUER the session may act for — the issuer read from this Home's own record of the grant it forwarded, keyed by the
// grant id's digest, never from the request. The resolver's revoke checks only the operator token, so without this any
// signed-in person could withdraw anyone's grant by id.

import { importJwks } from '@agenticprimitives/connect';
import type { Address } from 'viem';
import { verifySession } from '../_lib/home-session';
import { getServer, ownIssuer, resolveOrigin, type FnContext } from '../_lib/server-broker';
import { sessionMayActFor } from '../_lib/session-custody';

interface ResolutionEnv {
  /** Live Worker origins. Absent ⇒ the feature reports itself unconfigured rather than half-working. */
  PUBLICATIONS_URL?: string;
  RESOLVER_URL?: string;
  /** Operator bearers. Server-side ONLY — never sent to the browser. */
  PUBLISH_TOKEN?: string;
  ISSUE_TOKEN?: string;
}

export interface ResolutionConfig {
  publicationsUrl: string;
  resolverUrl: string;
  publishToken: string;
  issueToken: string;
}

/** Fail-closed on configuration: an unconfigured Home reports it, rather than silently no-op'ing. */
export function resolutionConfig(env: ResolutionEnv): ResolutionConfig | null {
  const publicationsUrl = (env.PUBLICATIONS_URL ?? '').trim();
  const resolverUrl = (env.RESOLVER_URL ?? '').trim();
  const publishToken = (env.PUBLISH_TOKEN ?? '').trim();
  const issueToken = (env.ISSUE_TOKEN ?? '').trim();
  if (!publicationsUrl || !resolverUrl || !publishToken || !issueToken) return null;
  return { publicationsUrl, resolverUrl, publishToken, issueToken };
}

export type ResolutionAction =
  | { action: 'publish'; publication: unknown }
  // `delegation` is present only when the issuer acts under an appointment; the resolver reads the
  // grant's SIGNED `authorityRef` to decide which case it is, never this field's presence.
  | { action: 'issue'; grant: unknown; delegation?: unknown }
  | { action: 'revoke'; grantId: string }
  | { action: 'read'; channelId: string };

async function forward(
  url: string,
  init: RequestInit,
): Promise<{ status: number; body: unknown }> {
  try {
    const res = await fetch(url, init);
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  } catch (e) {
    // A Worker we cannot reach is a failure, never an optimistic success.
    return { status: 502, body: { ok: false, error: 'upstream_unreachable', detail: String(e) } };
  }
}

/**
 * Handle one resolution action on behalf of an authenticated Home session.
 *
 * The session proves WHO is driving the Home UI. It does NOT authorize the publication or grant —
 * their own signatures do, verified on-chain by the Workers. What the session decides is whose operator-token spend
 * this is: only for an agent it may act for (see the header).
 */
export async function handleResolution(
  ctx: FnContext,
  token: string | undefined,
  payload: ResolutionAction,
  /** Test seam: the predicate (default: the runtime's `mayActFor` through `sessionMayActFor`). */
  deps: { mayActFor?: (account: Address) => Promise<boolean> } = {},
): Promise<{ status: number; body: unknown }> {
  const env = ctx.env as FnContext['env'] & ResolutionEnv;
  const cfg = resolutionConfig(env);
  if (!cfg) {
    return {
      status: 503,
      body: {
        ok: false,
        error: 'not_configured',
        detail: 'PUBLICATIONS_URL / RESOLVER_URL / PUBLISH_TOKEN / ISSUE_TOKEN are required on the Home.',
      },
    };
  }

  // Reads are safe for any caller that knows the channel id (the id IS the capability, spec 338 §9),
  // so they do not consume an operator token and need no session.
  if (payload.action === 'read') {
    return forward(
      `${cfg.publicationsUrl}/v1/publications?channelId=${encodeURIComponent(payload.channelId)}`,
      { method: 'GET' },
    );
  }

  // Everything below spends an operator token — require a live Home session, and one that may act for the agent the
  // action is about.
  if (!token) return { status: 401, body: { ok: false, error: 'unauthorized' } };
  try {
    const { jwks } = await getServer(env);
    const keys = await importJwks(jwks);
    const v = await verifySession(token, {
      keys,
      expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso',
      expectedIss: ownIssuer(ctx.request, env),
    }, env.AUTH_CODES);
    if (!v.ok) return { status: 401, body: { ok: false, error: 'unauthorized' } };
  } catch {
    return { status: 401, body: { ok: false, error: 'unauthorized' } };
  }
  const origin = resolveOrigin(ctx.request, env);
  const mayAct = deps.mayActFor ?? ((account: Address) => sessionMayActFor(env as never, token, origin, account));
  const notYours = (what: string) => ({ status: 403, body: { ok: false, error: 'not_yours', detail: `${what} This session may act only for its own agent, one its credential custodies on chain, or one it stewards — signed in with a custody credential.` } });

  const json = (t: string, b: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` },
    body: JSON.stringify(b),
  });

  switch (payload.action) {
    case 'publish': {
      // Already signed by the principal. The Worker re-verifies on-chain before storing.
      const agent = addressOf((payload.publication as { agentId?: unknown } | null)?.agentId);
      if (!agent) return { status: 400, body: { ok: false, error: 'malformed', detail: 'publication.agentId (CAIP-10) is required' } };
      if (!(await mayAct(agent))) return notYours('A publication is posted only for an agent you act for.');
      return forward(`${cfg.publicationsUrl}/v1/publications`, json(cfg.publishToken, payload.publication));
    }

    case 'issue': {
      // Already signed by the ISSUER over `grantBody()`. The Worker verifies that signature on-chain,
      // and — when the grant's signed `authorityRef` commits to one — re-hashes the delegation and
      // checks its caveats, revocation and signature too. The operator token only gates the write.
      const grant = (payload.grant ?? null) as { issuer?: unknown; grantId?: unknown; constraints?: { expiresAt?: unknown } } | null;
      const issuer = addressOf(grant?.issuer);
      const grantId = typeof grant?.grantId === 'string' ? grant.grantId : '';
      if (!issuer || !grantId) return { status: 400, body: { ok: false, error: 'malformed', detail: 'grant.issuer (CAIP-10) and grant.grantId are required' } };
      if (!(await mayAct(issuer))) return notYours('A grant is issued only by an agent you act for.');
      const out = await forward(
        `${cfg.resolverUrl}/v1/private/grants`,
        json(cfg.issueToken, { grant: payload.grant, delegation: payload.delegation }),
      );
      // The resolver verified the issuer's signature before accepting, so the issuer recorded here is the signer's.
      if (out.status >= 200 && out.status < 300 && (out.body as { ok?: unknown } | null)?.ok !== false) {
        const expires = Date.parse(String(grant?.constraints?.expiresAt ?? ''));
        const ttl = Math.max(60, Math.ceil(((Number.isFinite(expires) ? expires : Date.now() + 30 * 86_400_000) - Date.now()) / 1000) + 86_400);
        await env.AUTH_CODES.put(`resolution-grant:${await grantIdDigest(grantId)}`, JSON.stringify({ issuer }), { expirationTtl: ttl });
      }
      return out;
    }

    case 'revoke': {
      if (typeof payload.grantId !== 'string' || !payload.grantId) return { status: 400, body: { ok: false, error: 'malformed' } };
      // WHOSE grant this is comes from the record this Home kept when it forwarded the issue — never the request.
      const raw = await env.AUTH_CODES.get(`resolution-grant:${await grantIdDigest(payload.grantId)}`);
      const issuer = raw ? addressOf((JSON.parse(raw) as { issuer?: unknown }).issuer) : null;
      if (!issuer) return { status: 404, body: { ok: false, error: 'unknown_grant', detail: 'This Home has no record of issuing that grant, so it cannot say whose it is and will not revoke it.' } };
      if (!(await mayAct(issuer))) return notYours('A grant is revoked only by an agent that may act for its issuer.');
      return forward(
        `${cfg.resolverUrl}/v1/private/grants/revoke`,
        json(cfg.issueToken, { grantId: payload.grantId }),
      );
    }

    default:
      return { status: 400, body: { ok: false, error: 'malformed' } };
  }
}

/** The address a CAIP-10 id (`eip155:<chain>:0x…`) or a bare address names; null otherwise. */
function addressOf(v: unknown): Address | null {
  const m = String(v ?? '').match(/(?:^|:)(0x[0-9a-fA-F]{40})$/);
  return m ? (m[1]!.toLowerCase() as Address) : null;
}

/** The key this Home keeps a grant's issuer under: sha256 of the id, so the record never holds the capability itself. */
async function grantIdDigest(grantId: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(grantId));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ─── Route adapters (mirrors the other connect routes) ──────────────────────

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, authorization',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

const bearer = (request: Request): string | undefined =>
  request.headers.get('authorization')?.replace(/^Bearer /i, '') || undefined;

export const onRequestOptions = (): Response => new Response(null, { status: 204, headers: CORS });

/** GET ?channelId=… — a read; the channel id is itself the capability (spec 338 §9). */
export async function onRequestGet(ctx: FnContext): Promise<Response> {
  const url = new URL(ctx.request.url);
  const channelId = url.searchParams.get('channelId') ?? '';
  const { status, body } = await handleResolution(ctx, undefined, { action: 'read', channelId });
  return Response.json(body, { status, headers: { ...CORS, 'cache-control': 'no-store' } });
}

/** POST { action:'publish'|'issue'|'revoke', … } — spends an operator token, so it needs a session. */
export async function onRequestPost(ctx: FnContext): Promise<Response> {
  let payload: ResolutionAction;
  try {
    payload = (await ctx.request.json()) as ResolutionAction;
  } catch {
    return Response.json({ ok: false, error: 'malformed' }, { status: 400, headers: CORS });
  }
  const { status, body } = await handleResolution(ctx, bearer(ctx.request), payload);
  return Response.json(body, { status, headers: { ...CORS, 'cache-control': 'no-store' } });
}
