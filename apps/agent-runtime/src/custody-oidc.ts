// THE GATE — OIDC-subject custody (spec 235 §5; #2 per-subject signer, provider-neutral — Google OR YouVersion).
//
// demo-a2a is the SOLE holder of the master, so it is the ONLY party that can
// derive a member's per-subject custodian C_sub and compute their Smart Agent
// address. These helpers are the security boundary for the custody endpoints in
// index.ts (canonical `/custody/oidc/*`; `/custody/google/*` is the deprecated alias):
//
//   /custody/oidc/resolve            (broker → a2a, bridge-secret) — derive only
//   /custody/oidc/bootstrap-and-claim (client → a2a, custody session) — deploy + claim
//   /custody/oidc/sign                (client → a2a, custody session) — sign a digest
//
// Invariants enforced here (spec 235 §9):
//   - A client-facing call NEVER derives/signs without a JWKS-verified,
//     custody-grade, iss/aud-pinned OIDC session for that exact (iss,sub).
//   - The OIDC (iss,sub) is read from the VERIFIED session, never the body.
//   - The SA we act for is DERIVED from (iss,sub) — never client-supplied; the
//     caller can only ask us to act for the agent their session already proves.
//   - JWKS fetch failure is fail-closed (ADR-0013: no silent fallback).

import { verifyAgentSession, verifyIdToken, importJwks, type VerifyKey } from '@agenticprimitives/connect';
import { deriveSubjectSigner, type AgenticKmsConfig, type KmsBackend } from '@agenticprimitives/key-custody';
import { createKmsViemAccount } from '@agenticprimitives/key-custody/kms-viem';
import type { AuditSink } from '@agenticprimitives/audit';
import type { Address, Hex } from '@agenticprimitives/types';
import { createPublicClient, http } from 'viem';
import { recoveredSessionCurrent, type RecoveryEnv } from './custody-oidc-recovery.js';

export interface OidcSubject {
  iss: string;
  sub: string;
}

/**
 * Parse an `oidcFacetId` (`"<iss>#<sub>"`, e.g.
 * `"https://accounts.google.com#1234"`). `iss` is an https URL (no `#`); split
 * on the LAST `#` so a `#` in the issuer can't shift the boundary.
 */
export function parseOidcPrincipalId(id: string): OidcSubject | null {
  const at = id.lastIndexOf('#');
  if (at <= 0 || at === id.length - 1) return null;
  const iss = id.slice(0, at);
  const sub = id.slice(at + 1);
  if (!iss || !sub) return null;
  return { iss, sub };
}

/** CAIP-10 eip155 id for an address on a chain (lowercased — the canonical form). */
export function caip10(chainId: number, address: Address): string {
  return `eip155:${chainId}:${address.toLowerCase()}`;
}

/** Length-aware constant-time string compare for the server-to-server bridge secret. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ─── Broker JWKS (cached, fail-closed) ────────────────────────────────────

interface JwksCache {
  url: string;
  keys: VerifyKey[];
  at: number;
}
let jwksCache: JwksCache | null = null;
const JWKS_TTL_MS = 5 * 60_000;

/**
 * Fetch + cache the broker's ES256 JWKS. Throws (fail-closed) when the JWKS is
 * unreachable or malformed — the gate maps that to a 503, never a bypass.
 */
async function brokerKeys(jwksUrl: string): Promise<VerifyKey[]> {
  const now = Date.now();
  if (jwksCache && jwksCache.url === jwksUrl && now - jwksCache.at < JWKS_TTL_MS) {
    return jwksCache.keys;
  }
  const res = await fetch(jwksUrl, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`broker JWKS fetch failed: HTTP ${res.status}`);
  const jwks = (await res.json()) as Parameters<typeof importJwks>[0];
  if (!jwks?.keys?.length) throw new Error('broker JWKS has no keys');
  const keys = await importJwks(jwks);
  jwksCache = { url: jwksUrl, keys, at: now };
  return keys;
}

export type GateResult =
  | { ok: true; subject: OidcSubject; sessionSub: string; rotation: number; issuedAt: number }
  | { ok: false; status: number; error: string };

export interface VerifyCustodySessionOpts {
  recovery?: RecoveryEnv;
  jwksUrl: string;
  // A predicate (or string / string[]) — the broker signs the apex AND every `<label>.<domain>` home
  // with the SAME key, so a custody session minted on a per-handle subdomain must verify here too
  // (mirrors the broker's own `ownIssuer` widening; exact-string-only 401'd cross-subdomain sessions).
  expectedIss: string | readonly string[] | ((iss: string) => boolean);
  expectedAud: string;
}

/**
 * Verify a client-supplied Google custody session against the broker JWKS and
 * enforce the custody-grade gate. On success, returns the OIDC subject read
 * from the VERIFIED session (`principal.id`) plus the session's claimed SA
 * (`sub`, CAIP-10) — the caller cross-checks the latter against the derived SA.
 */
export async function verifyCustodySession(token: string, opts: VerifyCustodySessionOpts): Promise<GateResult> {
  if (!token) return { ok: false, status: 401, error: 'missing session' };
  let keys: VerifyKey[];
  try {
    keys = await brokerKeys(opts.jwksUrl);
  } catch {
    return { ok: false, status: 503, error: 'broker JWKS unavailable (fail-closed)' };
  }
  const v = await verifyAgentSession(token, {
    keys,
    expectedIss: opts.expectedIss,
    expectedAud: opts.expectedAud,
  });
  if (!v.ok) return { ok: false, status: 401, error: `invalid session: ${v.reason}` };
  const s = v.session;
  // Custody-grade gate: only an on-chain-confirmed, custody-grade OIDC session
  // may move a member's KMS custodian (spec 235 §5 step 1).
  if (s.principal.kind !== 'oidc') return { ok: false, status: 403, error: 'session principal is not oidc' };
  if (s.principal.role !== 'custody-grade') return { ok: false, status: 403, error: 'session is not custody-grade' };
  if (s.assurance !== 'onchain-confirmed') return { ok: false, status: 403, error: 'session is not onchain-confirmed' };
  const subject = parseOidcPrincipalId(s.principal.id);
  if (!subject) return { ok: false, status: 400, error: 'malformed oidc principal id' };
  // Rotation (spec 235 §5b) is a broker-signed derivation input — derive the matching key.
  const rotation = s.rotation === undefined ? 0 : s.rotation;
  if (!Number.isSafeInteger(rotation) || rotation < 0 || !Number.isSafeInteger(s.iat)
    || (opts.recovery && !(await recoveredSessionCurrent(opts.recovery, s.sub, s.iat, subject, rotation)))) {
    return { ok: false, status: 403, error: 'custody session continuity unavailable' };
  }
  return { ok: true, subject, sessionSub: s.sub, rotation, issuedAt: s.iat };
}

// ─── Per-subject custodian ─────────────────────────────────────────────────

export interface SubjectCustodian {
  /** The per-subject custodian address C_sub. */
  cSub: Address;
  /** Sign a 32-byte digest (e.g. a userOp hash) with C_sub. Returns a 65-byte
   *  EIP-191-wrapped ECDSA sig — accepted by AgentAccount._verifyEcdsa. */
  sign: (digest: Hex) => Promise<Hex>;
}

/**
 * Derive the per-subject custodian for a verified OIDC subject. `masterHex` is
 * `A2A_CUSTODY_ROOT_KEY` from the Worker env (passed explicitly — Workers
 * don't populate `process.env` for the master). The production guard on
 * the general local signer still applies for workstation keys. Declared estates
 * use the explicit-root path with a separate signing audit.
 */
export async function deriveSubjectCustodian(
  subject: OidcSubject,
  /** The in-process derivation master. Meaningful ONLY for local derivation — under `agentic-kms` the
   *  master lives in AKCS and never enters this process, so callers there pass nothing. */
  masterHex: string | undefined,
  opts: { backend?: KmsBackend; localSubjectCustody?: 'explicit-root'; auditSink?: AuditSink; rotation?: number; agenticKms?: AgenticKmsConfig } = {},
): Promise<SubjectCustodian> {
  const backend = opts.backend ?? 'local-aes';
  // Fail closed and say which value is missing. A local backend without a master cannot derive anything,
  // and defaulting one would mint custody keys from a value nobody chose.
  if (backend !== 'agentic-kms' && !masterHex) {
    throw new Error(
      `[demo-a2a] custody derivation on "${backend}" requires A2A_CUSTODY_ROOT_KEY. It is optional only ` +
        'under agentic-kms, where AKCS derives C_sub from the tenant signing seed (ADR-0013: no fallback).',
    );
  }
  // agentic-kms: the master never enters this process — AKCS derives C_sub from the tenant signing
  // seed (the legacy master imported via ceremony) with the identical v1 scheme. No fallback.
  const signerBackend = deriveSubjectSigner({
    subject: { iss: subject.iss, sub: subject.sub, rotation: opts.rotation },
    backend,
    localSubjectCustody: opts.localSubjectCustody,
    ...(backend === 'agentic-kms' ? { agenticKms: opts.agenticKms } : { config: { derivationSecretHex: masterHex! } }),
    auditSink: opts.auditSink, // G-2: every C_sub signature emits key-custody.sign
  });
  const acct = await createKmsViemAccount(signerBackend);
  return {
    cSub: acct.address,
    sign: async (digest) => (await acct.signMessage({ message: { raw: digest } })) as Hex,
  };
}

/** The mark the Home puts on every session a demo persona's key authenticated (spec 448 rule 3; ap-home
 *  `server/_lib/demo-provenance.ts`): `principal.madeBy === "demo-persona"`, carried in the signed payload. */
export const DEMO_SESSION_MARK = 'demo-persona';

export type CustodianCheck = (account: Address, credential: Address) => Promise<boolean>;

/** `isCustodian(credential)` on the account itself, read from the chain this runtime is configured for. */
export function chainCustodianReader(env: { RPC_URL?: string }): CustodianCheck | null {
  if (!env.RPC_URL) return null;
  const abi = [{ type: 'function', name: 'isCustodian', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }] }] as const;
  return async (account, credential) => {
    const pub = createPublicClient({ transport: http(env.RPC_URL) });
    return (await pub.readContract({ address: account as `0x${string}`, abi, functionName: 'isCustodian', args: [credential as `0x${string}`] })) === true;
  };
}

/** Every passkey session must still control the original account. A successful
 * result applies only to this request, including after an account recovery. */
async function passkeySessionCurrent(env: RecoveryEnv, sub: string, sa: Address, digest: unknown): Promise<boolean> {
  const chain = Number(env.CHAIN_ID);
  if (!env.RPC_URL || !Number.isSafeInteger(chain) || chain <= 0 || String(chain) !== env.CHAIN_ID ||
      sub !== `eip155:${chain}:${sa}` || /^0x0{40}$/.test(sa) ||
      typeof digest !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(digest)) return false;
  try {
    const client = createPublicClient({ transport: http(env.RPC_URL, { retryCount: 0 }), cacheTime: 0 });
    if (await client.getChainId() !== chain) return false;
    const abi = [{ type: 'function', name: 'hasPasskey', stateMutability: 'view', inputs: [{ type: 'bytes32' }], outputs: [{ type: 'bool' }] }] as const;
    return (await client.readContract({ address: sa, abi, functionName: 'hasPasskey', args: [digest as Hex], blockTag: 'latest' })) === true;
  } catch {
    return false;
  }
}

/**
 * A DEMO-MARKED session stands for its subject only when the persona's key (the session's `siwe-eoa` credential)
 * custodies that subject ON CHAIN (spec 448 §D, audit CR-5): the persona itself, or any organization, treasury or
 * service agent her key custodies. Anything else — `as=` someone her key does not custody, a marked principal that
 * names no EOA, a chain that cannot be read — is refused. An unmarked session is not judged here.
 */
export async function demoSessionHolds(sa: Address, principal: { kind: string; id: string; madeBy?: string }, isCustodian: CustodianCheck | null): Promise<boolean> {
  if (principal.madeBy !== DEMO_SESSION_MARK) return true;
  const eoa = principal.kind === 'siwe-eoa' ? principal.id.match(/0x[0-9a-fA-F]{40}$/)?.[0]?.toLowerCase() : undefined;
  if (!eoa || !isCustodian) return false;
  // CR-5. Custody may change between requests, even within a single Worker isolate.
  // Do not reuse an earlier successful read after a revocation or a reader failure.
  try { return (await isCustodian(sa, eoa as Address)) === true; }
  catch { return false; }
}

/**
 * THE DEMO TAIL (audit 2026-12-02 CR-5, HOME-integration review item 6). A Home issued before the deploy that marks demo
 * sessions (`principal.madeBy`) issued demo sessions WITHOUT the mark, valid up to `HOME_SESSION_TTL` (12 h), and an
 * unmarked session is not judged by `demoSessionHolds`. With `SESSION_PROVENANCE_CUTOVER` set to the Home's deploy
 * instant (unix seconds or an ISO date), a session carrying NO provenance claim and issued before it must sign in again.
 * Unset: no cut-over. It is declared per estate (`runtimeSettings` in the estate declaration, written into the runtime's
 * vars by `deriveVars`); it covers runtime sessions and relying tokens. The deploy also rotates the Home's session-signing key,
 * which is what ends the Home's own sessions and old relying-app id_tokens. A value that does not parse refuses every
 * unmarked session rather than none (fail closed).
 */
export function predatesProvenance(madeBy: unknown, iat: number | undefined, cutover: string | undefined): boolean {
  const c = (cutover ?? '').trim();
  if (!c || madeBy !== undefined) return false;
  const at = /^\d+$/.test(c) ? Number(c) : Math.floor(Date.parse(c) / 1000);
  if (!Number.isFinite(at)) return true;
  return typeof iat !== 'number' || iat < at;
}

/** GENERAL Home-session verification (spec 322 W2 — the interaction skills' caller gate): any
 *  principal kind (passkey / oidc / wallet), broker-JWKS-verified. Returns the session's SA.
 *  Distinct from verifyCustodySession, which additionally enforces the custody-grade OIDC gate.
 *  Every route that takes a person's session takes it here, so the demo rule (`demoSessionHolds`) is applied here,
 *  once, for all of them: a demo-marked session is a session exactly for what the persona's key custodies on chain. */
export async function verifyHomeSession(
  token: string,
  env: RecoveryEnv & { ESTATE_ID?: string; BROKER_JWKS_URL?: string; BROKER_ISS?: string; DEMO_SSO_AUD?: string; RPC_URL?: string; SESSION_PROVENANCE_CUTOVER?: string },
  opts: { isCustodian?: CustodianCheck } = {},
): Promise<{ ok: true; sa: Address; caip: string; principal: { kind: string; id: string; madeBy?: string; role?: string } } | { ok: false; status: number; error: string }> {
  if (!env.BROKER_JWKS_URL || !env.BROKER_ISS || !env.DEMO_SSO_AUD) return { ok: false, status: 503, error: 'broker gate not configured' };
  if (!token) return { ok: false, status: 401, error: 'missing session' };
  let keys: VerifyKey[];
  try {
    keys = await brokerKeys(env.BROKER_JWKS_URL);
  } catch {
    return { ok: false, status: 503, error: 'broker JWKS unavailable (fail-closed)' };
  }
  // Accept the broker apex AND any single-label `<handle>.<registrable-domain>` home origin (spec 232):
  // the broker signs them all with the same key, so a session minted on a per-handle subdomain must
  // verify here too. Derive the REGISTRABLE DOMAIN (last two labels) from BROKER_ISS — NOT its full
  // hostname. Using the full host (e.g. `www.impact-agent.me`) made every `<handle>.impact-agent.me`
  // session 401 with "iss mismatch" on record.get/put (profile + channels broken on the subdomain home).
  // Mirrors ownConnectIssuer() in index.ts.
  const issRaw = env.BROKER_ISS.replace(/\/$/, '');
  let base = issRaw.replace(/^https?:\/\//, '').toLowerCase();
  try {
    const parts = new URL(issRaw).hostname.toLowerCase().split('.');
    base = parts.length >= 2 ? parts.slice(-2).join('.') : parts.join('.');
  } catch { /* keep the stripped host */ }
  const issOk = (v: string): boolean => {
    try {
      const h = new URL(v).hostname.toLowerCase();
      return h === base || (h.endsWith('.' + base) && /^[a-z0-9-]+$/.test(h.slice(0, -(base.length + 1))));
    } catch { return false; }
  };
  const v = await verifyAgentSession(token, { keys, expectedIss: issOk, expectedAud: env.DEMO_SSO_AUD });
  if (!v.ok) return { ok: false, status: 401, error: `invalid session: ${v.reason}` };
  const sa = (typeof v.session.sub === 'string' ? v.session.sub : '').match(/0x[0-9a-fA-F]{40}$/)?.[0] as Address | undefined;
  if (!sa) return { ok: false, status: 400, error: 'no SA in session sub' };
  const raw = v.session.principal as { kind?: unknown; id?: unknown; madeBy?: unknown; role?: unknown } | undefined;
  if (env.ESTATE_ID && raw?.madeBy === DEMO_SESSION_MARK)
    return { ok: false, status: 403, error: 'demo sessions are disabled for deployed estates' };
  if (predatesProvenance(raw?.madeBy, v.session.iat, env.SESSION_PROVENANCE_CUTOVER)) return { ok: false, status: 401, error: 'this session was issued before sessions said how they were made — sign in again' };
  // `role` says whether the principal is a custody credential at all (`custody-grade`); `stands-for.ts` reads it.
  const principal = { kind: String(raw?.kind ?? ''), id: String(raw?.id ?? ''), ...(raw?.madeBy !== undefined ? { madeBy: String(raw.madeBy) } : {}), ...(typeof raw?.role === 'string' ? { role: raw.role } : {}) };
  if (env.OIDC_RECOVERY_APPROVALS !== undefined) {
    const subject = principal.kind === 'oidc' ? parseOidcPrincipalId(principal.id) : undefined;
    if (subject === null || !(await recoveredSessionCurrent(env, v.session.sub, v.session.iat, subject, v.session.rotation))) {
      return { ok: false, status: 403, error: 'session continuity unavailable' };
    }
  }
  if (principal.madeBy === DEMO_SESSION_MARK && env.ESTATE_STAGE !== 'development') {
    return { ok: false, status: 403, error: 'demo sessions require a development estate' };
  }
  if (!(await demoSessionHolds(sa, principal, opts.isCustodian ?? chainCustodianReader(env)))) {
    return { ok: false, status: 403, error: 'a demo persona\'s session stands only for an agent her key custodies on chain' };
  }
  if (principal.kind === 'passkey' && !(await passkeySessionCurrent(env, v.session.sub, sa, raw?.id))) {
    return { ok: false, status: 403, error: 'session passkey custody unavailable' };
  }
  return { ok: true, sa, caip: v.session.sub, principal };
}

/**
 * A HOME SESSION THAT REACHES THE PERSON'S OWN RECORDS (audit CR-5, runtime half). The same verification every route
 * uses (`verifyHomeSession`, which holds a demo-marked session to what the persona's key custodies on chain). Kept as
 * its own name so the own-records routes say which rule they rely on; `isCustodian` is the chain read.
 */
export async function verifyOwnRecordsSession(
  token: string,
  env: RecoveryEnv & { ESTATE_ID?: string; BROKER_JWKS_URL?: string; BROKER_ISS?: string; DEMO_SSO_AUD?: string; RPC_URL?: string },
  isCustodian: CustodianCheck,
): Promise<{ ok: true; sa: Address; caip: string } | { ok: false; status: number; error: string }> {
  const who = await verifyHomeSession(token, env, { isCustodian });
  if (!who.ok) return who;
  return { ok: true, sa: who.sa, caip: who.caip };
}

// Only send an already verified token back to the configured Home. Never derive
// the destination from the token. Workers support manual redirect handling.
async function activeRelyingSession(broker: string, token: string): Promise<boolean> {
  try {
    const home = new URL(broker);
    if (home.protocol !== 'https:' || home.username || home.password || home.pathname !== '/' ||
        home.search || home.hash) return false;
    const response = await fetch(home.origin + '/connect/session-status', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'cache-control': 'no-store' },
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200 || response.redirected) return false;
    const status: unknown = await response.json();
    return !!status && typeof status === 'object' && 'active' in status && status.active === true;
  } catch {
    return false;
  }
}

/** Home confirms that the signed audience is a registered client, the session
 * is still active and any demo subject is still eligible. Downstream handlers
 * separately check which operations this particular app may perform. */
export async function verifyRelyingIdToken(
  token: string,
  env: RecoveryEnv & { ESTATE_ID?: string; BROKER_JWKS_URL?: string; BROKER_ISS?: string; SESSION_PROVENANCE_CUTOVER?: string },
  // spec 341 §4.3 — `clientId` is the VERIFIED `aud`: which relying app is calling. It was already
  // verified here (`expectedAud`) and then thrown away, which is why per-app anything was impossible.
  // It is the key a per-app read grant is stored and revoked under; without it every app is
  // indistinguishable at the gate and revocation can only be all-or-nothing.
): Promise<{ ok: true; sa: Address; caip: string; clientId: string } | { ok: false; status: number; error: string }> {
  if (!env.BROKER_JWKS_URL || !env.BROKER_ISS) return { ok: false, status: 503, error: 'broker gate not configured' };
  if (!token) return { ok: false, status: 401, error: 'missing session' };
  let keys: VerifyKey[];
  try {
    keys = await brokerKeys(env.BROKER_JWKS_URL);
  } catch {
    return { ok: false, status: 503, error: 'broker JWKS unavailable (fail-closed)' };
  }
  // Peek iss + aud (unverified), gate iss to THIS Home, THEN verify sig/iss/aud/exp against those values.
  let iss: string | undefined, aud: string | undefined, nonce: string | null = null, madeBy: unknown;
  try {
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob((token.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))) as { iss?: string; aud?: string; nonce?: unknown; made_by?: unknown };
    madeBy = payload.made_by;
    iss = typeof payload.iss === 'string' ? payload.iss : undefined;
    aud = typeof payload.aud === 'string' ? payload.aud : undefined;
    nonce = typeof payload.nonce === 'string' && payload.nonce.length > 0 ? payload.nonce : null;
  } catch {
    return { ok: false, status: 401, error: 'unparseable id_token' };
  }
  const issRaw = env.BROKER_ISS.replace(/\/$/, '');
  let base = issRaw.replace(/^https?:\/\//, '').toLowerCase();
  try {
    const parts = new URL(issRaw).hostname.toLowerCase().split('.');
    base = parts.length >= 2 ? parts.slice(-2).join('.') : parts.join('.');
  } catch { /* keep stripped host */ }
  const issOk = (v?: string): boolean => {
    if (!v) return false;
    try {
      const h = new URL(v).hostname.toLowerCase();
      return h === base || (h.endsWith('.' + base) && /^[a-z0-9-]+$/.test(h.slice(0, -(base.length + 1))));
    } catch { return false; }
  };
  if (!issOk(iss) || !aud) return { ok: false, status: 401, error: 'id_token iss/aud not accepted' };
  // D5 (spec 445 decision 8): the nonce expectation is STATED — and for an id_token arriving as an API bearer the
  // statement is the token's OWN nonce. The nonce binds the token to the sign-in that requested it, and the relying app
  // checked it there; no flow of this Worker sent one, so there is nothing to compare. Stating `null` ("must carry
  // none") refused every REAL sign-in (an OIDC flow always sets one) while demo-signin tokens passed: Field's
  // attention read on faithnet, 2026-11-15 (the Home's twin, person-bearer.ts, fixed in #149).
  const r = await verifyIdToken(token, { keys, expectedIss: iss!, expectedAud: aud, expectedNonce: nonce });
  if (!r.ok) return { ok: false, status: 401, error: `invalid id_token: ${r.reason}` };
  if (env.ESTATE_ID && madeBy === DEMO_SESSION_MARK) return {ok:false,status:403,error:'demo sessions are disabled for deployed estates'};
  if (!Number.isSafeInteger(r.claims.iat) || r.claims.iat <= 0 || r.claims.iat > Math.floor(Date.now() / 1000) + 60) {
    return { ok: false, status: 401, error: 'invalid identity token issue time' };
  }
  if (predatesProvenance(madeBy, r.claims.iat, env.SESSION_PROVENANCE_CUTOVER)) {
    return { ok: false, status: 401, error: 'identity token predates session provenance — sign in again' };
  }
  if (madeBy === DEMO_SESSION_MARK && env.ESTATE_STAGE !== 'development') {
    return { ok: false, status: 403, error: 'demo tokens require a development estate' };
  }
  if (aud === 'wanderwell-studio' && madeBy === DEMO_SESSION_MARK)
    return {ok:false,status:403,error:'Studio business custody requires a personal connection.'};
  const sub = (r.claims.canonical_agent_id ?? r.claims.sub ?? '') as string;
  const sa = sub.match(/0x[0-9a-fA-F]{40}$/)?.[0] as Address | undefined;
  if (!sa) return { ok: false, status: 400, error: 'no SA in id_token sub' };
  if (!(await recoveredSessionCurrent(env, sub, r.claims.iat))) {
    return { ok: false, status: 403, error: 'session continuity unavailable' };
  }
  if (!(await activeRelyingSession(env.BROKER_ISS, token))) {
    return { ok: false, status: 401, error: 'Home did not confirm an active app session' };
  }
  return { ok: true, sa, caip: sub, clientId: aud! };
}
