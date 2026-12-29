// Build the broker `Env` (the shape the ported Pages-Function bodies expect)
// from runtime settings and the selected atomic store. This is the ONLY runtime
// seam that changes between the Cloudflare Pages broker and the Vercel one — the
// endpoint logic in `server/**` is ported verbatim (spec 232 §3).
//
// `PROXY_SHARED_SECRET` is intentionally NOT set: on Vercel the route handler
// sees the real Host, so `resolveOrigin` degrades to `new URL(request.url).origin`
// — the per-person OP issuer is correct natively (no proxy hop, no secret).
import type { Env } from '../../server/_lib/server-broker';
import { DEMO_EDGE_ORIGIN_DEFAULT } from '../../src/lib/domain';
import { kv } from './kv';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { d1Broker, type BrokerDB } from './broker-d1';
import { mailboxGatewayBinding } from './mailbox-gateway';
import { privateAgentGatewayBinding } from './private-agent-gateway';

function authStore() {
  if (process.env.AP_HOME_STORAGE === 'd1') {
    const env = getCloudflareContext().env as unknown as { HOME_AUTH: BrokerDB };
    return d1Broker(env.HOME_AUTH);
  }
  if (process.env.AP_HOME_STORAGE) throw Error('Unsupported Home authentication store');
  return kv;
}

// Trim surrounding whitespace from env values — pasted dashboard values often carry a trailing
// space/newline, and e.g. a GOOGLE_REDIRECT_URI with a trailing space no longer EXACTLY matches
// the registered Google redirect URI (Google rejects it as invalid_request / secure-response-handling).
const t = (v: string | undefined): string | undefined => (v == null ? v : v.trim());

// A configured installation must retain the private account barrier even if
// a release accidentally drops the service binding. Leave legacy Homes alone.
function privateGate() {
  const gate = process.env.AP_HOME_STORAGE === 'd1'
    ? (getCloudflareContext().env as unknown as Pick<Env, 'PRIVATE_AGENT_GATE'>).PRIVATE_AGENT_GATE
    : privateAgentGatewayBinding(t(process.env.PRIVATE_AGENT_GATE_URL), t(process.env.PRIVATE_AGENT_GATE_TOKEN));
  if (!gate && process.env.AP_PRIVATE_AGENT_REQUIRED) throw Error('private_agent_binding_required');
  return gate;
}

export function makeEnv(): Env {
  // Don't throw here — only routes that actually mint/verify tokens need the key,
  // and `getServer()` throws on an empty key on demand (matching the original
  // Cloudflare broker). This lets key-free routes (e.g. openid-configuration
  // discovery) work without the signing secret.
  return {
    BROKER_PRIVATE_JWK: process.env.BROKER_PRIVATE_JWK ?? '',
    BROKER_KID: t(process.env.BROKER_KID),
    AUTH_CODES: authStore(),
    RPC_URL: t(process.env.RPC_URL),
    REDIRECT_URI_ALLOWLIST: t(process.env.REDIRECT_URI_ALLOWLIST),
    LINKEDIN_CLIENT_ID: t(process.env.LINKEDIN_CLIENT_ID),
    LINKEDIN_CLIENT_SECRET: t(process.env.LINKEDIN_CLIENT_SECRET),
    LINKEDIN_REDIRECT_URI: t(process.env.LINKEDIN_REDIRECT_URI) || t(process.env.VITE_LINKEDIN_REDIRECT_URI),
    GOOGLE_CLIENT_ID: t(process.env.GOOGLE_CLIENT_ID),
    GOOGLE_CLIENT_SECRET: t(process.env.GOOGLE_CLIENT_SECRET),
    GOOGLE_REDIRECT_URI: t(process.env.GOOGLE_REDIRECT_URI) ??
      (process.env.NEXT_PUBLIC_ACCOUNT_FIRST_HOME === '1' && process.env.NEXT_PUBLIC_HOME_ORIGIN
        ? process.env.NEXT_PUBLIC_HOME_ORIGIN + '/oidc/google/callback' : undefined),
    YOUVERSION_CLIENT_ID: t(process.env.YOUVERSION_CLIENT_ID),
    YOUVERSION_REDIRECT_URI: t(process.env.YOUVERSION_REDIRECT_URI),
    // Google × KMS custody (spec 235): the callback asks demo-a2a to derive the member's
    // KMS-custodied SA. Without these the callback degrades to login-grade (no custody).
    A2A_CUSTODY_URL: t(process.env.A2A_CUSTODY_URL),
    A2A_CUSTODY_BRIDGE_SECRET: t(process.env.A2A_CUSTODY_BRIDGE_SECRET),
    // Vault message-body path (spec 317). The edge defaults to the prod origin (mirrors next.config), so it
    // needs no Vercel var; `''` disables it (edge-less dev). The server enable-flag SA falls back to the
    // public var, so setting ONLY `NEXT_PUBLIC_DELIVERY_SERVICE_SA` turns on BOTH the client onboarding grant
    // and the server body-store — one variable, no drift between the two.
    DEMO_EDGE_URL: t(process.env.DEMO_EDGE_URL) ?? DEMO_EDGE_ORIGIN_DEFAULT,
    A2A_VAULT_URL: t(process.env.A2A_VAULT_URL),
    DELIVERY_SERVICE_SA: t(process.env.DELIVERY_SERVICE_SA) ?? t(process.env.NEXT_PUBLIC_DELIVERY_SERVICE_SA),
    // Email auth + invites (SendGrid). Unset ⇒ the sender logs instead of sending (deploy-safe).
    NAMING_GATE_PRIVATE_KEY: t(process.env.NAMING_GATE_PRIVATE_KEY),
    // Spec 460 §0b′ — the estate pays federation services (both optional; absent ⇒ no such feature).
    ESTATE_SERVICES_JSON: t(process.env.ESTATE_SERVICES_JSON),
    FEDERATED_PROTECTED_NAMING: process.env.FEDERATED_PROTECTED_NAMING,
    ESTATE_BADGE_GATE: process.env.AP_HOME_STORAGE === 'd1'
      ? (getCloudflareContext().env as unknown as Pick<Env, 'ESTATE_BADGE_GATE'>).ESTATE_BADGE_GATE : undefined,
    PRIVATE_AGENT_GATE: privateGate(),
    // Spec 465 §6.3 rule 2: the private mailbox challenge Worker and the pins its receipts are verified against.
    // A binding exists only on the Worker runtime. A Home elsewhere reaches the same service through its gateway
    // (MAILBOX_CHALLENGE_URL and MAILBOX_CHALLENGE_TOKEN). With neither, sign-in's code stays in this server's store.
    MAILBOX_CHALLENGE: process.env.AP_HOME_STORAGE === 'd1'
      ? (getCloudflareContext().env as unknown as Pick<Env, 'MAILBOX_CHALLENGE'>).MAILBOX_CHALLENGE
      : mailboxGatewayBinding(t(process.env.MAILBOX_CHALLENGE_URL), t(process.env.MAILBOX_CHALLENGE_TOKEN)),
    MAILBOX_RECEIPT_JWK: t(process.env.MAILBOX_RECEIPT_JWK),
    MAILBOX_RECEIPT_ESTATE: t(process.env.MAILBOX_RECEIPT_ESTATE),
    MAILBOX_RECEIPT_ORIGIN: t(process.env.MAILBOX_RECEIPT_ORIGIN),
    MAILBOX_RECEIPT_AUDIENCE: t(process.env.MAILBOX_RECEIPT_AUDIENCE),
    // Spec 465 D12: `true` ⇒ the estate issues Email Verified from the sign-in code's receipt. Off by default.
    ESTATE_EMAIL_CREDENTIAL: t(process.env.ESTATE_EMAIL_CREDENTIAL),
    // `true` ⇒ account-only Email Verified is offered beside it (docs/runbooks/account-only-email.md). Off by default.
    ESTATE_ACCOUNT_EMAIL: t(process.env.ESTATE_ACCOUNT_EMAIL),
    // The domain rule (naming-ticket.ts): on unless this says 'off' (off for end-to-end testing, the owner's choice).
    NAMING_DOMAIN_RULE: t(process.env.NAMING_DOMAIN_RULE),
    ESTATE_PAYMENT_GATE_PRIVATE_KEY: t(process.env.ESTATE_PAYMENT_GATE_PRIVATE_KEY),
    // The estate's gate in its key vault (server/_lib/estate-gate.ts): this Home's AKCS caller, confined to the one key
    // <id>-home-gate. Without these listed here the gate read as absent on Vercel (fr-estate-7: gate null).
    AKCS_BASE_URL: t(process.env.AKCS_BASE_URL),
    AKCS_TENANT_ID: t(process.env.AKCS_TENANT_ID),
    AKCS_TOKEN: t(process.env.AKCS_TOKEN),
    AKCS_HOME_GATE_KEY_ID: t(process.env.AKCS_HOME_GATE_KEY_ID),
    AKCS_ACCEPTED_PROTECTION_LEVELS: t(process.env.AKCS_ACCEPTED_PROTECTION_LEVELS),
    EMAIL_FROM: t(process.env.EMAIL_FROM),
    // Phone auth (Twilio Verify). Unset ⇒ a self-generated dev OTP is logged instead (deploy-safe).
    TWILIO_API_KEY: t(process.env.TWILIO_API_KEY),
    TWILIO_API_KEY_SECRET: t(process.env.TWILIO_API_KEY_SECRET),
    TWILIO_VERIFY_SERVICE_SID: t(process.env.TWILIO_VERIFY_SERVICE_SID),
    // Twilio Programmable Messaging (texts our own OTP — no Verify upgrade). Account SID + a From number.
    TWILIO_ACCOUNT_SID: t(process.env.TWILIO_ACCOUNT_SID),
    TWILIO_FROM_NUMBER: t(process.env.TWILIO_FROM_NUMBER),
    // Testing: echo the dev OTP in the response when a provider is UNCONFIGURED (a real SendGrid/Twilio
    // NEVER echoes). FAIL-CLOSED DEFAULT (audit 2026-07-13 CRIT-1): defaults OFF so a missing/misconfigured
    // provider is a fail-closed OUTAGE (no code delivered), NOT an OTP disclosure that mints a session/custody.
    // A developer testing with no provider must OPT IN explicitly via DEV_OTP_ECHO=true (never in production).
    DEV_OTP_ECHO: t(process.env.DEV_OTP_ECHO) ?? 'false',
    DEMO_SSO_AUD: t(process.env.DEMO_SSO_AUD),
    // How long a minted id_token lives. Unset → 7 days (see server/_lib/session-ttl.ts). Set it
    // LOWER in a deployment with real users: the token is a bearer credential with no revocation.
    ID_TOKEN_TTL_SECONDS: t(process.env.ID_TOKEN_TTL_SECONDS),
    // Shared demo people (Nathan, David…) custodied HERE so every app can sign them in and their
    // own portal can run ceremonies without a wallet. Demo keys only — never a real person's.
    // Off unless exactly "true" (audit 2026-12-02 CR-5): keys alone enable nothing. Passed UNTRIMMED, deliberately:
    // the builder writes these from the estate declaration (spec 448 §D), so " true " is a hand edit and reads as off.
    DEMO_PERSONAS_ENABLED: process.env.DEMO_PERSONAS_ENABLED,
    DEMO_PERSONA_SYSTEM_SIGNING: process.env.DEMO_PERSONA_SYSTEM_SIGNING,
    // What the estate is FOR and its demo steward (aims-w2 review B1): written by the builder from the declaration, read
    // only server-side by /connect/demo-steward-approve. Untrimmed like the two above: a hand edit reads as off.
    ESTATE_STAGE: process.env.ESTATE_STAGE,
    // The estate's pre-reset allowance (w2 defect 1), written by the builder from `vaultSettings` on a development estate
    // only: the delegation checks serve an account with no custody epoch only when this AND the stage say so. Untrimmed.
    LEGACY_VAULT_KEY_BINDINGS: process.env.LEGACY_VAULT_KEY_BINDINGS,
    DEMO_APPROVAL_STEWARD: t(process.env.DEMO_APPROVAL_STEWARD),
    DEMO_PERSONA_KEYS_STEWARD: t(process.env.DEMO_PERSONA_KEYS_STEWARD),
    DEMO_PERSONA_KEYS: t(process.env.DEMO_PERSONA_KEYS),
    DEMO_PERSONA_KEYS_EXTRA: t(process.env.DEMO_PERSONA_KEYS_EXTRA),
    DEMO_PERSONA_KEYS_ADDITIONAL: t(process.env.DEMO_PERSONA_KEYS_ADDITIONAL),
    DEMO_PERSONA_KEYS_ISL: t(process.env.DEMO_PERSONA_KEYS_ISL),
    DEMO_PERSONA_KEYS_FAMILY: t(process.env.DEMO_PERSONA_KEYS_FAMILY),
    DEMO_PERSONA_KEYS_MOVED: t(process.env.DEMO_PERSONA_KEYS_MOVED),
    DEMO_SIGNER_SECRET: t(process.env.DEMO_SIGNER_SECRET),
    ALLOWED_ISSUER_HOSTS: t(process.env.ALLOWED_ISSUER_HOSTS),
    // The sign-in limits' per-deployment overrides (server/_lib/signin-limits.ts limitFor): every SIGNIN_LIMIT_* as set.
    ...(Object.fromEntries(
      Object.entries(process.env).filter(([k, v]) => k.startsWith('SIGNIN_LIMIT_') && typeof v === 'string').map(([k, v]) => [k, t(v)]),
    ) as Record<string, string>),
  };
}
