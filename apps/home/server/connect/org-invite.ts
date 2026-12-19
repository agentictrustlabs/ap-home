// POST /connect/org-invite/email — a steward invites someone to their org BY EMAIL (spec 315 invite;
// the invitation primitive, email-delivered). Creates a single-use, time-boxed invite token, stores it,
// and emails a join link. The steward must control the org (related-idx, same gate as the inbox/grant).
//
//   body: { org, email }  → { ok, delivery }
//
// The invitation is a bearer claim: whoever redeems the link + confirms that email joins the org as a
// MEMBER (authority-only, ADR-0025). Redemption lives in org-invite-redeem.ts. Email is delivered via the
// gated SendGrid sender (log-only until configured).
import { importJwks, verifyIdToken } from '@agenticprimitives/connect';
import { verifySession } from '../_lib/home-session';
import { demoSubjectAllowed } from '../_lib/demo-subject';
import { appMayBear } from '../_lib/person-bearer';
import type { HomeApiBearerRoute } from '../../src/whitelabel/schema';
import { getServer, resolveOrigin, ownIssuer, type FnContext } from '../_lib/server-broker';
import { verifiedStewardship } from '../_lib/steward-record';
import { sendEmail, inviteEmail, emailSendingEnabled } from '../_lib/email-sender';
import { emailHash } from '../../src/lib/kv-indexer';
import { orgVault } from '../lib/org-vault';
import { parseRoleOffer, type RoleOfferV1 } from '../../src/lib/org-role';
import { whitelabel } from '../../src/whitelabel/config';
import { AgentNamingClient } from '@agenticprimitives/agent-naming';
import { CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from '../../src/lib/chain';
import { nameLabel } from '../../src/lib/domain';
import type { Address } from '@agenticprimitives/types';
// Curated white-label entries AND member-registered ones (server/_lib/oidc-registry.ts).
import { isAllowedRelyingOriginAsync, resolveClient } from '../_lib/oidc-registry';

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization' };
const json = (b: unknown, s = 200): Response =>
  new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', ...cors } });

export const onRequestOptions = async (): Promise<Response> => new Response(null, { status: 204, headers: cors });

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const isAddress = (s: string): boolean => /^0x[0-9a-fA-F]{40}$/.test(s);

/** The authenticated caller: the person SA, plus the relying client_id when the ingress was an
 *  app id_token (null for a first-party Home session). The client_id is what scopes an app's
 *  `returnUrl` below — never a grant of authority (stewardship is still re-verified on-chain). */
export type InviteCaller = { person: string; clientId: string | null };

/** Resolve the caller person SA from a Home session OR a registered relying-app id_token
 *  (same ingress as /connect/inbox — e.g. hotspot-tracker / uupg-tracker). */
/** Options for `callerFromInviteAuth`. `acceptLoginToken`: also accept a relying app's LOGIN id_token, the one its
 *  sign-in returned, which carries that flow's nonce. D5 (spec 445) refuses a nonce-bearing id_token as an API bearer,
 *  because it was minted for a flow that had one. That stays the rule for every org-membership path. The app-invite
 *  MAILER opts in: a registered app whose people signed in with their own Home (social or passkey) holds no other
 *  token, and the mailer only sends a link on an origin registered for that very client. A login token is accepted
 *  only while fresh (`iat` within `maxLoginTokenAgeSec`, default one hour) and still unexpired, signature, iss and
 *  aud verified as for any other. */
export interface InviteAuthOptions {
  acceptLoginToken?: boolean;
  maxLoginTokenAgeSec?: number;
  /** The route an app's token must be listed for (`home_api_bearer`). Default `org-invite`. */
  appRoute?: HomeApiBearerRoute;
}

export async function callerFromInviteAuth(env: FnContext['env'], request: Request, opts: InviteAuthOptions = {}): Promise<InviteCaller | null> {
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const { jwks } = await getServer(env);
  const keys = await importJwks(jwks);
  const issOk = ownIssuer(request, env);
  const home = await verifySession(token, { keys, expectedAud: env.DEMO_SSO_AUD ?? 'demo-sso', expectedIss: issOk }, env);
  if (home.ok) {
    const person = (home.session.sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '').toLowerCase();
    return person ? { person, clientId: null } : null;
  }
  // Relying-app id_token (aud = registered client_id, e.g. uupg-tracker). Signature still pinned
  // to this Home's JWKS; stewardship is re-checked on-chain below — aud alone never grants control.
  let iss: string | undefined, aud: string | undefined, nonce: string | undefined, iat: number | undefined;
  try {
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob((token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))) as { iss?: string; aud?: string; nonce?: unknown; iat?: unknown };
    iss = typeof payload.iss === 'string' ? payload.iss : undefined;
    aud = typeof payload.aud === 'string' ? payload.aud : undefined;
    nonce = typeof payload.nonce === 'string' ? payload.nonce : undefined;
    iat = typeof payload.iat === 'number' ? payload.iat : undefined;
  } catch { return null; }
  if (!iss || !issOk(iss) || !aud || !(await resolveClient(env, aud))) return null;
  // An org-membership route is an act of the organization's steward: an app's token performs it only when the app's
  // curated entry lists the route (`home_api_bearer`; `org-invite` unless the caller names another, e.g. the mailer).
  if (!appMayBear(aud, opts.appRoute ?? 'org-invite')) return null;
  // D5 by default: an id_token as an API bearer must carry no nonce. A caller that opted in (the app-invite mailer)
  // also takes a fresh LOGIN token, verified against the nonce it carries. Never a stale one.
  let expectedNonce: string | null = null;
  if (nonce !== undefined) {
    if (!opts.acceptLoginToken) return null;
    const now = Math.floor(Date.now() / 1000);
    if (iat === undefined || iat > now + 60 || now - iat > (opts.maxLoginTokenAgeSec ?? 3600)) return null;
    expectedNonce = nonce;
  }
  const idv = await verifyIdToken(token, { keys, expectedIss: iss, expectedAud: aud, expectedNonce /* spec 445 D5: null unless this caller accepts a fresh login token */ });
  if (!idv.ok || !(await demoSubjectAllowed(env, idv.claims, 'id-token'))) return null;
  const sub = (idv.claims.canonical_agent_id ?? idv.claims.sub ?? '') as string;
  const person = (sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '').toLowerCase();
  return person ? { person, clientId: aud } : null;
}

/** Steward-control gate (same as the inbox `?agent` scope): the org is in the person's managed set. */
export async function controlsOrg(env: FnContext['env'], request: Request, org: string): Promise<boolean> {
  return !!(await stewardControl(env, request, org));
}

/**
 * The same gate, returning WHAT IT VERIFIED: the caller and the org's stewardship wire.
 *
 * A write to an agent-keyed org record (`org.invite:agent:<sa>`) rides the caller's session AND that wire
 * — `orgVault`'s own doc says absent means "fails closed at the agent". Every route here had already
 * verified the wire in order to answer "may you?", then dropped it on the floor and called
 * `orgVault(env, org)` with neither, so the write was refused with `unauthorized: bridge envelope
 * missing`. `org-decide.ts` fixed its own instance by taking the wire from the request BODY; that works,
 * but it asks the client for something the server just proved to itself, and every new route gets to
 * rediscover the same failure. Returning it from the gate means answering "may you?" and "with what?" in
 * one place.
 */
export async function stewardControl(
  env: FnContext['env'],
  request: Request,
  org: string,
): Promise<{ person: string; stewardship: unknown; session: string } | null> {
  const caller = await callerFromInviteAuth(env, request);
  if (!caller) return null;
  // gcid #37: never from a member's link, nor for a person the server saw join as a member (steward-record.ts).
  const stewardship = await verifiedStewardship(env, caller.person, org);
  if (!stewardship) return null;
  const auth = request.headers.get('authorization') ?? '';
  return { person: caller.person, stewardship, session: auth.startsWith('Bearer ') ? auth.slice(7) : '' };
}

async function stewardsOrg(env: FnContext['env'], person: string, org: string): Promise<boolean> {
  // SEC-H2 — authority comes from an ON-CHAIN stewardship delegation, NOT the self-writable KV
  // `relationship` field. The stewardship wire lives in the related link (a cache reconciled from
  // the person's vault relationships.data); we re-verify it against the chain (ERC-1271 by the org +
  // unrevoked + stewardship caveat shape), so a fabricated link can't confer control. A member (who
  // only holds a member-access grant, no stewardship wire) fails closed.
  // gcid #37: and only from a link that may carry stewardship (not a member's; steward-record.ts).
  return !!(await verifiedStewardship(env, person, org));
}

/** An invite can name where the invitee continues once they've joined (Field Workspace, a tracker).
 *  CN-1: the URL origin must be a registered relying-app redirect origin — never an attacker-chosen
 *  host. A relying-app id_token may only send people back to THAT app. A Home session (the ceremony
 *  that can mint the member-access grant) may send them to any registered app the steward named. */
async function appReturnUrl(
  env: FnContext['env'],
  clientId: string | null,
  raw: string | undefined,
): Promise<{ url: string; appName: string | null } | null> {
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'))) return null;
  if (clientId) {
    const client = await resolveClient(env, clientId);
    if (!client) return null;
    const origins = new Set(client.redirect_uris.map((u) => { try { return new URL(u).origin; } catch { return ''; } }));
    if (!origins.has(url.origin)) return null;
    return { url: url.toString().slice(0, 500), appName: client.name ?? null };
  }
  if (!(await isAllowedRelyingOriginAsync(env, raw))) return null;
  return { url: url.toString().slice(0, 500), appName: appNameForOrigin(url.origin, null) };
}

function appNameForOrigin(origin: string, prefer: string | null): string | null {
  const hits = whitelabel.relyingApps.filter((app) =>
    app.redirect_uris.some((u) => { try { return new URL(u).origin === origin; } catch { return false; } }),
  );
  const named =
    (prefer ? hits.find((a) => a.client_id === prefer) : undefined)
    ?? hits.find((a) => a.client_id === 'field-app')
    ?? hits[0];
  return named?.name ?? null;
}

export const onRequestPost = async ({ request, env }: FnContext): Promise<Response> => {
  const body = (await request.json().catch(() => null)) as
    | {
        org?: string;
        email?: string;
        memberAccessDelegation?: { delegator?: string; delegate?: string; signature?: string };
        /** Spec 410 §8 — the organization's side of the membership credential, for the invitee to countersign. */
        relationshipOffer?: { subject?: string; object?: string; digest?: string };
        /** Where the invitee continues after joining — validated against a registered app origin. */
        returnUrl?: string;
        /** Optional client_id when the steward is on a Home session and naming the destination app. */
        app?: string;
        /** Spec 427 §3.2 — the role this organization offers with the invitation (a snapshot of its own definition). */
        orgRole?: unknown;
      }
    | null;
  const org = (body?.org ?? '').toLowerCase();
  const email = (body?.email ?? '').trim().toLowerCase();
  if (!isAddress(org) || !EMAIL_RE.test(email)) return json({ error: 'org (SA) + valid email required' }, 400);
  // The offered role is ids and words only (spec 427 invariant 6) — refused here, before anything is sent.
  let orgRole: RoleOfferV1 | null = null;
  if (body?.orgRole !== undefined && body.orgRole !== null) {
    const parsed = parseRoleOffer(body.orgRole);
    if (!parsed.ok) return json({ error: parsed.error, code: 'invalid_role_offer' }, 400);
    orgRole = parsed.offer;
  }
  const caller = await callerFromInviteAuth(env, request);
  if (!caller || !(await stewardsOrg(env, caller.person, org))) {
    return json({ error: 'you must steward this organization to invite' }, 403);
  }
  const namedApp = caller.clientId ?? (typeof body?.app === 'string' ? body.app : null);
  const returned = await appReturnUrl(env, namedApp, body?.returnUrl);
  if (body?.returnUrl && !returned) return json({ error: 'returnUrl must be an origin registered for your app' }, 400);
  const returnUrl = returned?.url ?? null;
  const appName = returned?.appName ?? (namedApp ? ((await resolveClient(env, namedApp))?.name ?? null) : null);
  /*
    spec 321 W2 — the pre-signed member-access grant (org → the invitee's counterfactual home, from
    /org-invite/predict). REQUIRED, where it used to be optional.

    Without it the invitee gets a working home and no membership: they accept, land in the org, and
    are refused with "this organization has not authorized you to join — an invite (member-access
    grant) or stewardship is required". The invitation looked issued at every step and admitted
    nobody, which is the worst shape a credential-adjacent artifact can take — it fails at the far
    end, to the person who did nothing wrong, long after the steward believed they had invited them.

    An invite that cannot admit is not an invite, so this refuses to mint one.

    WHO CAN SUPPLY IT. Signing org → invitee needs the ORG's custody, reached through the steward's
    credential (`signHashFor(via, orgSA, { token })`). That is a Home session. A RELYING APP cannot
    produce it — it authenticates as the person and holds no custody — so the refusal names the
    ceremony rather than implying the caller did something wrong.
  */
  const mad = body?.memberAccessDelegation;
  if (!mad) {
    return json(
      {
        error:
          'an invitation needs a signed member-access grant, or it creates a home that the organization will not admit. ' +
          'Minting one takes the organization\u2019s custody, reached through the steward\u2019s credential at their Home.',
        code: 'member_access_grant_required',
        org,
      },
      409,
    );
  }
  if ((mad.delegator ?? '').toLowerCase() !== org) return json({ error: 'memberAccessDelegation delegator must be the org' }, 400);

  const orgName = await new AgentNamingClient({
    rpcUrl: (env.RPC_URL || DEFAULT_RPC_URL), chainId: CHAIN_ID,
    registry: CONTRACTS.agentNameRegistry, universalResolver: CONTRACTS.agentNameUniversalResolver,
  }).reverseResolve(org as Address).then((n) => (n ? nameLabel(n) : null)).catch(() => null);

  const token = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  // spec 323 W2.3 — SELF-DESCRIBING invite: the org SA rides the LINK, and the single record lives
  // in the ORG VAULT (`org.invite:<token>`, KEK-encrypted, delegation-gated) with an explicit
  // `expiresAt` (7d). The old KV `orginvite:<token>→{org}` pointer is GONE — a second Home redeems
  // by reading the org vault at (org, token) directly (portability; no demo-sso-next KV dependency).
  // The vault write is REQUIRED now (not best-effort): without it the invite has no record at all.
  const expiresAt = Date.now() + 60 * 60 * 24 * 7 * 1000;
  // Creating the invitation is the org acting: the runtime requires the steward's session and stewardship
  // delegation for the token record (security audit H-02, 2026-11-04).
  const stewardBearer = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  const stewardLinkRaw = await env.AUTH_CODES.get(`related:${caller.person}:${org}`);
  const stewardWire = stewardLinkRaw ? (JSON.parse(stewardLinkRaw) as { stewardshipDelegation?: unknown }).stewardshipDelegation : undefined;
  const vault = await orgVault(env, org, stewardBearer || undefined, stewardWire);
  if (!vault) return json({ error: 'org vault storage not enabled — a steward must enable it before inviting' }, 409);
  // `ServerVaultTransport.set` THROWS on refusal, and this call was not guarded — so any vault
  // denial became a bare 500 with no body from the endpoint that creates invitations. A caller
  // could not tell a refusal from an outage, and the steward gate had already passed, so the
  // obvious explanations were all wrong ones. The write is still REQUIRED (an invite with no
  // record is not an invite); what changes is that its failure says so.
  try {
    await vault.set(`org.invite:${token}`, {
      emailHash: await emailHash(email), createdAt: Date.now(), expiresAt, status: 'pending',
      ...(mad ? { memberAccessDelegation: mad } : {}),
      ...(body?.relationshipOffer && (body.relationshipOffer.object ?? '').toLowerCase() === org && (body.relationshipOffer.subject ?? '').toLowerCase() === (mad?.delegate ?? '').toLowerCase() ? { relationshipOffer: body.relationshipOffer } : {}),
      ...(returnUrl ? { returnUrl } : {}),
      ...(appName ? { appName } : {}),
      ...(namedApp ? { app: namedApp } : {}),
      ...(orgRole ? { orgRole } : {}),
      invitedBy: caller.person.toLowerCase(),
    });
  } catch (e) {
    return json(
      { error: `could not record the invitation in the organization's vault: ${e instanceof Error ? e.message : String(e)}` },
      502,
    );
  }
  // THE ROLE RIDES TO THE JOIN ON THE AGENT-KEYED RECORD (spec 427 §3.3). A membership records the role the
  // organization offered, and the object reads that from `org.invite:agent:<member>` — the one record it can find
  // from the member alone. An emailed invitation is keyed by its token, so when it offers a role the same grant
  // and the same offer are also written against the address the grant was minted FOR (the invitee's predicted
  // home, `mad.delegate`): the record an in-app invitation writes, and nothing a redeemer could not already get.
  // It needs the steward's session and wire (an agent-keyed record is a steward's act); a caller without them
  // still sends the invitation, and is told the role did not travel rather than left to find out at the join.
  let roleOnInvite: boolean | undefined;
  if (orgRole) {
    roleOnInvite = false;
    try {
      const invitee = (mad.delegate ?? '').toLowerCase();
      const bearer = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
      const linkRaw = await env.AUTH_CODES.get(`related:${caller.person}:${org}`);
      const stewardship = linkRaw ? (JSON.parse(linkRaw) as { stewardshipDelegation?: unknown }).stewardshipDelegation : undefined;
      const agentVault = isAddress(invitee) && bearer ? await orgVault(env, org, bearer, stewardship) : null;
      if (agentVault) {
        await agentVault.set(`org.invite:agent:${invitee}`, { delegation: mad, createdAt: Date.now(), status: 'pending', invitedBy: caller.person.toLowerCase(), orgRole, viaEmailInvite: true });
        roleOnInvite = true;
      }
    } catch { /* reported below — the invitation itself stands */ }
  }

  const join = new URL(`/invite/${token}`, resolveOrigin(request, env));
  join.searchParams.set('o', org);
  if (namedApp) join.searchParams.set('app', namedApp);
  const joinUrl = join.toString();
  // Sent AS THE ORGANIZATION through the Worker rail (Cloudflare Email Service) under the steward's own
  // session — the Worker re-derives stewardship for itself and threads a copy into the org's inbox.
  const session = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  // "Not interested" lands on the Worker (the token is the credential); the inviter sees the answer.
  const declineUrl = env.A2A_CUSTODY_URL?.trim() ? `${env.A2A_CUSTODY_URL.trim().replace(/\/$/, '')}/invite/decline?org=${org}&token=${token}` : null;
  const sent = await sendEmail(env, inviteEmail(email, joinUrl, orgName ?? 'the organization', whitelabel.brand.name, appName, declineUrl), session ? { session, as: org } : undefined);
  if (!sent.ok) return json({ error: `could not send invite: ${sent.error}` }, 502);
  return json({ ok: true, delivery: emailSendingEnabled(env) ? 'sent' : 'logged', ...(appName ? { appName } : {}), ...(roleOnInvite !== undefined ? { roleOnInvite } : {}) });
};
