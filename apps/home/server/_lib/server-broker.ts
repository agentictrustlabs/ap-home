// Shared helper for the server-side (Pages Function) Connect broker. Files/dirs
// starting with `_` are NOT routed by Pages, so this is a plain module.
//
// The broker SIGNING KEY lives server-side here (an env secret), never in the
// browser — that is the whole point of the broker being a server (ADR-0014).
// The directory + issuance/verification logic is the SAME broker-core the
// in-browser demo uses; only the key source + the transport differ.

import { publishJwks } from '@agenticprimitives/connect';
import { signerFromPrivateJwk } from '../../src/lib/broker-core';
export { resolveOrigin, ownIssuer } from './origin';
import { buildRealDirectory } from '../../src/lib/real-directory';
import { createKvIndexer } from '../../src/lib/kv-indexer';
import { isAllowedClientOrigin } from '../../src/lib/oidc-clients';

/** Minimal Cloudflare KV surface (avoids a @cloudflare/workers-types dep). */
export interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number; onlyIfGreater?: boolean }): Promise<void>;
  delete(key: string): Promise<void>;
  /** Read AND delete in ONE atomic step (Redis GETDEL): of two concurrent takes of a key exactly one gets the value.
   *  Single-use records (an OIDC login attempt, spec 445) are spent through this, never through get + delete. The
   *  Vercel adapter implements it; a KV without it cannot hold a single-use record. */
  take?(key: string): Promise<string | null>;
  /** Create a permanent generation counter only when no value already exists. */
  createIfAbsent?(key: string, value: string): Promise<boolean>;
  /** Change or delete a record only if it still has the expected bytes. Replacements keep the original expiry. */
  compareAndSet?(key: string, expected: string, replacement: string | null): Promise<boolean>;
  /** Cloudflare-KV-shaped prefix listing. The Vercel adapter backs it with Upstash SCAN (app/_lib/kv.ts).
   *  Used to enumerate a custodian's `related:<sa>:*` records (demo-selves). Cursor-paged; a batch may be
   *  partial or empty, so callers loop until `list_complete`. */
  list(opts?: { prefix?: string; cursor?: string; limit?: number }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>;
  /** Atomic increment with an expiry set on first use (Upstash INCR + EXPIRE NX). Optional: test KVs omit it.
   *  Counts one-time-code tries and sign-in limits without a read-modify-write race (security audit H-05). */
  incr?(key: string, ttlSeconds: number): Promise<number>;
  /** Seconds remaining on a live counter. Reading it must never renew the window. */
  ttl?(key: string): Promise<number | null>;
}

export interface Env {
  /** Spec 470. Optional private service, never a browser-provided URL. */
  PRIVATE_AGENT_GATE?: import('@ap-home/shared/private-agent').PrivateAgentGate;
  /** ES256 (ECDSA P-256) PRIVATE JWK (JSON string). Secret: `wrangler pages secret put BROKER_PRIVATE_JWK`. */
  BROKER_PRIVATE_JWK: string;
  /** Key id published in the JWKS. */
  BROKER_KID?: string;
  /** Single-use auth-code store (CN-9) + the persistent login-facet index
   *  (`facet:` keys; spec 227 §5). `[[kv_namespaces]]` binding in wrangler.toml. */
  AUTH_CODES: KVNamespace;
  /** Base Sepolia RPC for on-chain resolution. Defaults to the public endpoint. */
  RPC_URL?: string;
  /** Comma-separated exact-match relying-site redirect URIs (CN-1). */
  REDIRECT_URI_ALLOWLIST?: string;
  /** Shared secret with the `*.impact-agent.io` subdomain-router Worker
   *  (spec 231). When a request carries `X-Proxy-Secret` matching this AND an
   *  `X-Forwarded-Host`, the broker derives its issuer origin from that host —
   *  so the per-person OP `iss` stays `https://<handle>.impact-agent.io` even
   *  though the Worker proxies to this pages.dev origin. The secret gate
   *  prevents direct-to-pages.dev issuer spoofing. See functions/_lib/origin.ts. */
  PROXY_SHARED_SECRET?: string;

  // ─── Google OIDC (real). See OIDC-SETUP.md. ────────────────────────
  /** Google OAuth 2.0 Client ID (public-ish; set as a Pages env var/secret). */
  GOOGLE_CLIENT_ID?: string;
  LINKEDIN_CLIENT_ID?: string;
  LINKEDIN_CLIENT_SECRET?: string;
  LINKEDIN_REDIRECT_URI?: string;
  /** Google OAuth 2.0 Client SECRET — server-side only; `wrangler pages secret put`. */
  GOOGLE_CLIENT_SECRET?: string;
  /** Must EXACTLY match the redirect URI registered in Google Cloud Console,
   *  e.g. https://<your-connect-origin>/oidc/google/callback */
  GOOGLE_REDIRECT_URI?: string;

  // ─── YouVersion Platform OIDC (real). developers.youversion.com/sign-in-apis ──
  /** YouVersion App Key — the PUBLIC PKCE client_id (set as a Pages env var). There is NO client
   *  secret: YouVersion is a public PKCE client, so only the App Key + redirect URI are needed. */
  YOUVERSION_CLIENT_ID?: string;
  /** Must EXACTLY match the callback URL registered in the YouVersion Platform Portal,
   *  e.g. https://www.impact-agent.me/oidc/youversion/callback */
  YOUVERSION_REDIRECT_URI?: string;

  // ─── Google × KMS custody (spec 235) ───────────────────────────────
  /** demo-a2a base URL for the server-to-server custody RESOLVE call (e.g.
   *  `https://<a2a-worker>`). The broker can't hold the master, so during the
   *  OIDC callback it asks demo-a2a to derive the member's KMS-custodied SA.
   *  When unset, Google stays login-grade only (no custody path). */
  A2A_CUSTODY_URL?: string;
  /** Shared secret for the resolve call — must match demo-a2a's
   *  `A2A_CUSTODY_BRIDGE_SECRET`. */
  A2A_CUSTODY_BRIDGE_SECRET?: string;
  /** The Personal-Home `aud` for which Google sign-in mints a CUSTODY-grade,
   *  KMS-custodied session. Defaults to `'demo-sso'`. Relying-app auds stay
   *  login-grade (they onboard members through the Personal Home). */
  DEMO_SSO_AUD?: string;
  /** How long a minted id_token stays valid, in seconds. Unset → SESSION_TTL_DEFAULT (7 days).
   *  It is a BEARER credential with no revocation path, so the value is a deliberate trade between
   *  how often a person re-authenticates and how long a leaked token keeps working. */
  ID_TOKEN_TTL_SECONDS?: string;

  // ─── Vault message-body path (spec 317) ───────────────────────────
  /** The Agentic Edge origin (assertion signer) the server-side vault body-store routes `/mcp/vault/*`
   *  through. Defaults to the prod edge (`DEMO_EDGE_ORIGIN_DEFAULT`, mirroring `next.config`) — you do NOT
   *  set it on Vercel; override only for an edge-less local dev. */
  DEMO_EDGE_URL?: string;
  /** Direct demo-a2a origin serving `/mcp/vault/*` — used ONLY for an edge-less deploy (`DEMO_EDGE_URL=''`). */
  A2A_VAULT_URL?: string;
  /** The provisioned delivery-service SA (spec 317 §3.4). Its PRESENCE is the vault-body ENABLE flag. Derived
   *  from `NEXT_PUBLIC_DELIVERY_SERVICE_SA` when the server-only var is unset, so ONE Vercel var enables both
   *  the client onboarding grant AND the server body-store. */
  DELIVERY_SERVICE_SA?: string;

  // ─── Email auth + invites (SendGrid) ───────────────────────────────
  /** SendGrid API key — its presence flips the email sender from log-only to live. Secret. */
  /** ap-town spec 431 — the naming gate: the key this Home signs claim tickets with. Absent ⇒ the gate answers 503
   *  and nothing is bought. The priced subregistries come from NEXT_PUBLIC_CONTRACTS_JSON. */
  NAMING_GATE_PRIVATE_KEY?: string;
  /** Spec 460 §0b′ — the estate pays federation services: the `federation.coin` addresses and the estate's `credits`
   *  rules, as ONE JSON document (shape: src/lib/estate-services.ts; example: docs/examples). Absent ⇒ the feature
   *  does not exist on this Home and nothing changes (spec 460 §0d). Data, not a secret. */
  ESTATE_SERVICES_JSON?: string;
  FEDERATED_PROTECTED_NAMING?: string;
  ESTATE_BADGE_GATE?: { fetch(request: Request): Promise<Response> };
  /** Spec 465 §6.3 rule 2 — the estate's private mailbox challenge Worker (a service binding). Present ⇒ the sign-in
   *  code is made, mailed and checked THERE and this server never holds it; absent ⇒ sign-in is unchanged. A switch
   *  between two mechanisms, never a fallback (server/_lib/mailbox-challenge.ts). */
  MAILBOX_CHALLENGE?: import('./mailbox-challenge').MailboxChallengeBinding;
  /** The four pins a challenge receipt is verified against: the receipt key's PUBLIC JWK, and the estate, Home origin
   *  and audience the receipt must name. Data, not secrets. Required when MAILBOX_CHALLENGE is bound. */
  MAILBOX_RECEIPT_JWK?: string;
  MAILBOX_RECEIPT_ESTATE?: string;
  MAILBOX_RECEIPT_ORIGIN?: string;
  MAILBOX_RECEIPT_AUDIENCE?: string;
  /** Spec 465 D12 — `true` turns on Email Verified as this estate observed it (server/connect/estate-credentials.ts):
   *  the Home asks for it with the sign-in code's receipt. Off unless it says `true`; it also needs MAILBOX_CHALLENGE
   *  and the four pins above. Data. */
  ESTATE_EMAIL_CREDENTIAL?: string;
  /** `true` offers account-only Email Verified (server/connect/estate-account-email.ts). Off by default. */
  ESTATE_ACCOUNT_EMAIL?: string;
  /** The domain rule: a label whose .com/.org exists needs a verified email there. On unless this is 'off'. Data. */
  NAMING_DOMAIN_RULE?: string;
  /** Spec 460 §0b′ — the estate's PAYMENT GATE key: signs one `EstateCredits.Payment` at the moment a person pays.
   *  Its address is what the estate's treasury configures as `gate`. Absent ⇒ the estate pays nothing. Secret. */
  ESTATE_PAYMENT_GATE_PRIVATE_KEY?: string;
  /** The estate's gate in its key vault (estate-gate.ts): this Home's AKCS caller, confined to <id>-home-gate. */
  AKCS_BASE_URL?: string;
  AKCS_TENANT_ID?: string;
  AKCS_TOKEN?: string;
  AKCS_HOME_GATE_KEY_ID?: string;
  AKCS_ACCEPTED_PROTECTION_LEVELS?: string;
  /** Verified SendGrid sender address (e.g. no-reply@impact-agent.me) — required to actually send. */
  EMAIL_FROM?: string;

  // ─── Phone auth (Twilio Verify) ────────────────────────────────────
  /** Twilio API key SID (SK…) + secret — presence flips SMS verification from dev-OTP to Twilio Verify. */
  TWILIO_API_KEY?: string;
  TWILIO_API_KEY_SECRET?: string;
  /** Twilio Verify Service SID (VA…) — the configured Verify service. */
  TWILIO_VERIFY_SERVICE_SID?: string;
  /** Twilio Account SID (AC…) + a From (a +1… number or MG… Messaging Service SID) — enables Programmable
   *  Messaging delivery of our own dev OTP (trial-friendly, no Verify upgrade). */
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_FROM_NUMBER?: string;
  /** Testing convenience: when `'true'` AND the provider is UNCONFIGURED, the email/phone start routes
   *  echo the self-generated dev OTP in the response (so a tester needn't read server logs). OFF by
   *  default — a CONFIGURED provider (SendGrid/Twilio) NEVER echoes. Never enable on a real deployment. */
  DEV_OTP_ECHO?: string;

  // ─── Demo accounts (shared demo people, custodied here) ────────────
  /** The switch for every demo-persona route (/connect/demo-personas, demo-signin, demo-sign, persona-sign,
   *  demo-selves, demo-provision, and the persona branches of fedcm/library/naming-ticket/cardroom). OFF unless
   *  exactly "true"; DEMO_PERSONA_KEYS without it is inert. Never set on an estate that holds real people. */
  DEMO_PERSONAS_ENABLED?: string;
  /** "true" lets a roster persona flagged `systemRole: true` sign through persona-sign / demo-sign. Default off. */
  DEMO_PERSONA_SYSTEM_SIGNING?: string;
  /** The estate declaration's stage (`development` | `production`), written by the builder. Only exactly
   *  "development" lets /connect/demo-steward-approve sign (aims-w2 review B1). */
  ESTATE_STAGE?: string;
  /** `allow-until-rebind` on a development estate that declares it (w2 defect 1): with ESTATE_STAGE, lets the delegation
   *  checks serve an account whose implementation has no custody epoch (fresh reads only). Absent everywhere else. */
  LEGACY_VAULT_KEY_BINDINGS?: string;
  /** A development estate's declared demo steward (its Smart Agent), written by the builder from the declaration. */
  DEMO_APPROVAL_STEWARD?: string;
  /** The demo steward persona's roster entry on its own (additive, like DEMO_PERSONA_KEYS_EXTRA): an existing Home's
   *  unreadable roster secret need not be re-typed to add it. */
  DEMO_PERSONA_KEYS_STEWARD?: string;
  /** JSON registry of the seeded DEMO personas this Home custodies: either the apps' seed shape
   *  `{handle: {sa, eoaPrivateKey, name, blurb, custodies?, systemRole?}}` or a flat `{"0x<sa>": "0x<privateKey>"}`
   *  map. Read only when DEMO_PERSONAS_ENABLED=true — demo keys ONLY (see server/_lib/demo-custody.ts). */
  DEMO_PERSONA_KEYS?: string;
  /** Personas added on their own, merged under DEMO_PERSONA_KEYS (additive only — see demo-custody.ts). */
  DEMO_PERSONA_KEYS_EXTRA?: string;
  /** A separately managed additive roster; existing primary/extra identities always win. */
  DEMO_PERSONA_KEYS_ADDITIONAL?: string;
  /** Independent additive scientist roster; never replaces an existing identity or handle. */
  DEMO_PERSONA_KEYS_ISL?: string;
  /** AP Family's independently managed demo custodian; additive only, no existing handle replacement. */
  DEMO_PERSONA_KEYS_FAMILY?: string;
  /** Demo personas whose accounts moved to new contracts: the handle signs in as the new account, and the earlier account
   *  stays under `<handle>-before`. Never re-keys an address (demo-custody.ts). */
  DEMO_PERSONA_KEYS_MOVED?: string;
  /** Shared secret a demo APP presents to `PUT /connect/demo-sign` when it runs a ceremony on a demo
   *  person's behalf (org deploy, vault-key, admissions) — there is no person session in those flows.
   *  Unset ⇒ that route is off (the session-gated /connect/persona-sign is unaffected). */
  DEMO_SIGNER_SECRET?: string;

  /** SEC-006: comma-separated allowlist of inbound `Host` headers the broker will
   *  mint id_tokens for. Wildcards like `*.impact-agent.me` match exactly one label.
   *  When unset, defaults to the production patterns (impact-agent.me + its subdomains
   *  + localhost). A request with a foreign Host is rejected — the broker will never
   *  sign `iss=<attacker-host>`. */
  ALLOWED_ISSUER_HOSTS?: string;
}

/** Pages Function context (the subset these handlers use). */
export interface FnContext {
  request: Request;
  env: Env;
}

export async function getServer(env: Env) {
  if (!env.BROKER_PRIVATE_JWK) {
    throw new Error('BROKER_PRIVATE_JWK is not set. Generate one (see CLAUDE.md) and `wrangler pages secret put BROKER_PRIVATE_JWK`.');
  }
  const signer = await signerFromPrivateJwk(JSON.parse(env.BROKER_PRIVATE_JWK), env.BROKER_KID ?? 'broker-1');
  // Real Base Sepolia resolution (spec 227 §5): live naming + on-chain custody +
  // a persistent KV login-facet index. Replaces the in-memory demo directory.
  const directory = buildRealDirectory({ rpcUrl: env.RPC_URL, indexer: createKvIndexer(env.AUTH_CODES) });
  const jwks = await publishJwks([signer]);
  return { signer, directory, jwks };
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** CORS headers for the cross-origin OIDC endpoints (/token, /jwks) — reflects the request
 *  Origin ONLY if it's a registered client origin (spec 230 §8.10; not a broad `*`).
 *
 *  `alsoAllowed` admits an origin the CALLER already resolved — used by the endpoints that
 *  consult the member-registered client registry (`server/_lib/oidc-registry.ts`), which is a KV
 *  read and therefore async. Passing the verdict in keeps this helper synchronous for its 200-odd
 *  existing call sites while letting the OIDC endpoints answer for self-registered apps too. It
 *  defaults to `false`, so a caller that does not opt in behaves exactly as before. */
export function corsHeaders(request: Request, alsoAllowed = false): Record<string, string> {
  const origin = request.headers.get('Origin') ?? '';
  if (!origin || !(isAllowedClientOrigin(origin) || alsoAllowed)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, GET, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
}

/** json() + CORS for a registered client origin. See `corsHeaders` for `alsoAllowed`. */
export function jsonCors(body: unknown, request: Request, status = 200, alsoAllowed = false): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...corsHeaders(request, alsoAllowed) },
  });
}

/** CORS preflight (204). See `corsHeaders` for `alsoAllowed`. */
export function preflight(request: Request, alsoAllowed = false): Response {
  return new Response(null, { status: 204, headers: corsHeaders(request, alsoAllowed) });
}
