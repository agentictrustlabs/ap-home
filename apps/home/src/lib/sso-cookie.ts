'use client';
// Parent-domain SSO session cookie (spec 232): scoped to `.<CONNECT_DOMAIN>` so ONE sign-in at any
// Impact page is shared across ALL `*.impact-agent.me` subdomains — "authenticated once, recognized
// everywhere under Impact." It mirrors the AgentSession (the same token already in per-origin
// localStorage); it only sticks on impact-agent.me hosts (dev / Vercel default hosts skip it, and
// localStorage covers those). Carries `via` too so credential-specific UI (e.g. the Google
// rotation action) survives a cross-subdomain restore.
//
// SPEC 445: the server-set HttpOnly recognition cookie (server/_lib/recognition.ts) now proves who is asking
// when a sign-in skips the sheet, and this one does not. This cookie still carries the bearer the portal and
// FedCM read, at the same exposure as the localStorage token; moving those off it is spec 445 W7.
import { CONNECT_DOMAIN } from './domain';
import { DEPLOYMENT_EPOCH } from './chain';

const NAME = 'ap_sso';
const PARENT = `.${CONNECT_DOMAIN}`;

/** A `.impact-agent.me` cookie only sticks on impact-agent.me hosts (apex or subdomain). */
function onImpactHost(): boolean {
  try {
    const h = window.location.hostname.toLowerCase();
    return h === CONNECT_DOMAIN || h.endsWith(`.${CONNECT_DOMAIN}`);
  } catch {
    return false;
  }
}

/** The longest the COOKIE may stay, whatever the token says (a decade-long operator token included). */
const SSO_MAX_AGE_CAP_SEC = 60 * 60 * 24 * 30;

/** THE COOKIE LIVES AS LONG AS THE BEARER IT CARRIES, never longer (audit 2026-12-02 P6-3): the token's own `exp`,
 *  capped at 30 days. A token with no readable `exp` (not a session) gets 0 — the cookie is not written. Before this the
 *  cookie stayed 30 days around a one-hour token, so an expired bearer sat in a script-readable, cross-site cookie. */
export function ssoCookieMaxAge(token: string, nowSec = Math.floor(Date.now() / 1000)): number {
  try {
    const seg = (token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/');
    const exp = (JSON.parse(atob(seg + '='.repeat((4 - (seg.length % 4)) % 4))) as { exp?: unknown }).exp;
    if (typeof exp !== 'number' || !Number.isFinite(exp)) return 0;
    return Math.max(0, Math.min(SSO_MAX_AGE_CAP_SEC, Math.floor(exp - nowSec)));
  } catch {
    return 0;
  }
}

// What must stay as it is until spec 445 W7 lands a server-set session cookie: the cookie is written and read by
// client script (the portal and RecognizedEnroll restore a session across subdomains from it), so it cannot be
// HttpOnly; and it is SameSite=None because FedCM's credentialed fetches to /fedcm/accounts and /fedcm/assertion are
// cross-site by construction (a Lax cookie is not sent). The per-origin localStorage copy (SESSION_KEY) has thirteen
// readers and goes with the same wave.
export function setSsoCookie(token: string, via: string, maxAgeSec = ssoCookieMaxAge(token)): void {
  try {
    if (maxAgeSec <= 0) return;
    const value = encodeURIComponent(JSON.stringify({ t: token, v: via, e: DEPLOYMENT_EPOCH }));
    if (!onImpactHost()) {
      // Dev / local-stack hosts (e.g. localhost:5373): the parent-domain cookie can't stick (wrong
      // Domain, and `Secure` never sets over http) — but recognition still READS this cookie
      // (RecognizedEnroll, the one-tap authorize, isSocialCustody checks). Skipping the write here,
      // as this used to, made a `#session=` handoff on localhost ping-pong enroll-entry ⇄
      // enroll-recognized forever: the React session context said signed-in while readSsoCookie()
      // said not. Keep a HOST-ONLY, Lax variant instead; FedCM's credentialed cross-site fetches
      // (the reason for SameSite=None below) don't apply on a dev host anyway.
      document.cookie = `${NAME}=${value}; Path=/; Max-Age=${maxAgeSec}; SameSite=Lax`;
      return;
    }
    // SameSite=None (with Secure) so the cookie rides on FedCM's credentialed cross-site fetches
    // (`/fedcm/accounts` + `/fedcm/assertion`), which are initiated for the relying app and therefore
    // cross-site — a Lax cookie would NOT be sent → the IdP couldn't see the session (401). The token is
    // short-lived + aud/iss-pinned + ERC-1271/JWKS-verified, so the relaxed SameSite is low-risk.
    document.cookie = `${NAME}=${value}; Domain=${PARENT}; Path=/; Max-Age=${maxAgeSec}; Secure; SameSite=None`;
  } catch {
    /* ignore */
  }
}

export function readSsoCookie(): { token: string; via: string; deploymentEpoch?: string } | null {
  try {
    const m = document.cookie.match(new RegExp(`(?:^|; )${NAME}=([^;]*)`));
    if (!m || !m[1]) return null;
    const o = JSON.parse(decodeURIComponent(m[1])) as { t?: string; v?: string; e?: string };
    return o?.t ? { token: o.t, via: o.v ?? 'sso', deploymentEpoch: o.e } : null;
  } catch {
    return null;
  }
}

export function clearSsoCookie(): void {
  try {
    if (!onImpactHost()) {
      // The dev-host host-only variant setSsoCookie wrote.
      document.cookie = `${NAME}=; Path=/; Max-Age=0; SameSite=Lax`;
      return;
    }
    // Must match the attributes `setSsoCookie` wrote. A Lax clear does not remove a None cookie.
    document.cookie = `${NAME}=; Domain=${PARENT}; Path=/; Max-Age=0; Secure; SameSite=None`;
    document.cookie = `${NAME}=; Domain=${PARENT}; Path=/; Max-Age=0; Secure; SameSite=Lax`;
  } catch {
    /* ignore */
  }
}
