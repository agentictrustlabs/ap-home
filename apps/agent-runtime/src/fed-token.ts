// Federated user-data token custody (spec 265). Per-person YouVersion OAuth tokens, ENVELOPE-encrypted
// at rest (a fresh AES-GCM data key per record, itself wrapped by the KMS backend) and stored in the
// FED_TOKENS KV keyed by the person SA. Read ONLY here, server-side — the plaintext token is NEVER
// returned to a relying app or grantee; the youversion read-proxy uses it to fetch data and returns only
// the data. AAD binds each record to its (sa, provider) so a ciphertext can't be moved to another person.
import { buildKeyProvider, type A2AKeyProvider, type KmsBackend } from '@agenticprimitives/key-custody';
import type { Address } from '@agenticprimitives/types';
import { agenticKmsConfig, type AkcsEnv } from './akcs.js';

export interface FederatedTokens {
  access: string;
  refresh: string | null;
  /** Absolute holder consent deadline for a static MCP credential, sealed with the token. */
  consentExpiresAt?: number;
}

interface StoredFedToken {
  provider: FederatedProvider;
  edk: string;       // base64 encrypted data key (KMS-wrapped)
  keyId: string;
  keyVersion: string;
  iv: string;        // base64 AES-GCM IV
  ct: string;        // base64 AES-GCM ciphertext of JSON(FederatedTokens)
  exp: number;       // access-token expiry (unix sec) — non-sensitive metadata, stored in clear
  scope: string | null;
  appKey: string;    // the YouVersion App Key (public client_id) — needed for refresh + the X-YVP-App-Key header
}

const b64 = (u: Uint8Array): string => btoa(String.fromCharCode(...u));
const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const fresh = (u: Uint8Array): Uint8Array<ArrayBuffer> => { const o = new Uint8Array(u.byteLength); o.set(u); return o; };

interface FedEnv { FED_TOKENS?: KVNamespace }

/** The envelope-encryption provider, selected by env exactly like `sessionManagerFor` — GCP KMS in
 *  production, local-aes in dev (which fail-closes under NODE_ENV=production per its own guard). */
type EnvelopeEnv = AkcsEnv & { AKCS_MCP_ENVELOPE_TOKEN?: string; GCP_KMS_ENCRYPT_KEY_NAME?: string; GCP_SERVICE_ACCOUNT_JSON?: string };

/** AKCS ENVELOPE key purpose for federated tokens (an ACTIVE envelope key with this purpose must exist). */
export const FED_TOKEN_ENVELOPE_PURPOSE = 'fed-token';

function envelopeProvider(env: EnvelopeEnv, provider: FederatedProvider): A2AKeyProvider {
  const backend = (env.A2A_KMS_BACKEND as KmsBackend | undefined) || ((process.env.A2A_KMS_BACKEND as KmsBackend | undefined) || 'local-aes');
  if (backend === 'agentic-kms') {
    // Envelope data keys wrapped inside AKCS; no fallback if it is unreachable (ADR-0013).
    const dedicated = provider.startsWith('mcp:') ? env.AKCS_MCP_ENVELOPE_TOKEN : undefined;
    const credentials = dedicated === undefined ? env : { ...env, AKCS_TOKEN: dedicated.trim() };
    return buildKeyProvider({ backend: 'agentic-kms', agenticKms: agenticKmsConfig(credentials, { envelopePurpose: FED_TOKEN_ENVELOPE_PURPOSE }) });
  }
  return backend === 'gcp-kms' && env.GCP_KMS_ENCRYPT_KEY_NAME && env.GCP_SERVICE_ACCOUNT_JSON
    ? buildKeyProvider({ backend: 'gcp-kms', config: { cryptoKeyName: env.GCP_KMS_ENCRYPT_KEY_NAME, serviceAccountJson: env.GCP_SERVICE_ACCOUNT_JSON } })
    : buildKeyProvider({ backend: 'local-aes' });
}

function aad(sa: Address, provider: FederatedProvider = 'youversion'): Record<string, string> {
  return { purpose: 'fed-token', provider, sa: sa.toLowerCase() };
}

/** One record per (provider, person). `youversion` keeps its historical key; a CONNECTOR (spec 400 W4 — Google Calendar
 *  first) is keyed `connector:<provider>:<sa>`. */
export type FederatedProvider = 'youversion' | 'google-calendar' | 'google-gmail' | 'google-drive' | 'google-contacts' | `mcp:${string}`;
const key = (sa: Address, provider: FederatedProvider = 'youversion'): string => provider === 'youversion' ? `youversion:${sa.toLowerCase()}` : `connector:${provider}:${sa.toLowerCase()}`;

/** Envelope-encrypt + store a person's YouVersion tokens, keyed by their SA. `expiresInSec` from the
 *  provider's `expires_in`; we stamp an absolute expiry. */
export async function storeFederatedToken(
  env: FedEnv & EnvelopeEnv,
  sa: Address,
  tokens: FederatedTokens,
  expiresInSec: number | null,
  scope: string | null,
  appKey: string,
  provider: FederatedProvider = 'youversion',
): Promise<void> {
  if (!env.FED_TOKENS) throw new Error('FED_TOKENS not configured');
  const envelope = envelopeProvider(env, provider);
  const aadContext = aad(sa, provider);
  const { plaintextDataKey, encryptedDataKey, keyId, keyVersion } = await envelope.generateSessionDataKey({ aadContext });
  const cryptoKey = await crypto.subtle.importKey('raw', fresh(plaintextDataKey), { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, new TextEncoder().encode(JSON.stringify(tokens))));
  const exp = Math.floor(Date.now() / 1000) + (expiresInSec && expiresInSec > 0 ? expiresInSec : 3000);
  const rec: StoredFedToken = { provider, edk: b64(encryptedDataKey), keyId, keyVersion, iv: b64(iv), ct: b64(ct), exp, scope, appKey };
  await env.FED_TOKENS.put(key(sa, provider), JSON.stringify(rec));
}

/** Load + decrypt a person's tokens, or null when none stored. `exp` is the access-token expiry so the
 *  caller can decide to refresh. */
export async function loadFederatedToken(
  env: FedEnv & EnvelopeEnv,
  sa: Address,
  provider: FederatedProvider = 'youversion',
): Promise<{ tokens: FederatedTokens; exp: number; scope: string | null; appKey: string } | null> {
  if (!env.FED_TOKENS) return null;
  const raw = await env.FED_TOKENS.get(key(sa, provider));
  if (!raw) return null;
  const rec = JSON.parse(raw) as StoredFedToken;
  const envelope = envelopeProvider(env, provider);
  const plaintextDataKey = await envelope.decryptSessionDataKey({
    encryptedDataKey: unb64(rec.edk), aadContext: aad(sa, provider), keyId: rec.keyId, keyVersion: rec.keyVersion,
  });
  const cryptoKey = await crypto.subtle.importKey('raw', fresh(plaintextDataKey), { name: 'AES-GCM' }, false, ['decrypt']);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fresh(unb64(rec.iv)) }, cryptoKey, fresh(unb64(rec.ct)));
  const tokens = JSON.parse(new TextDecoder().decode(pt)) as FederatedTokens;
  return { tokens, exp: rec.exp, scope: rec.scope, appKey: rec.appKey };
}

/** Delete a person's stored tokens (YouVersion unlink). */
export async function deleteFederatedToken(env: FedEnv, sa: Address, provider: FederatedProvider = 'youversion'): Promise<void> {
  await env.FED_TOKENS?.delete(key(sa, provider));
}

// ─── VaultGrant data-scope records (spec 265 W3) ──────────────────────────────
// Which YouVersion data types a person has granted an app to read. Stored in the SAME KV with a `grant:`
// prefix, keyed by (person SA, app delegate). Written under the person's authority (Connect, bridge);
// read by the youversion read routes to gate each data type per app.

/** The grantable YouVersion data types (our internal scope vocabulary — distinct from the OAuth scope
 *  strings like `read_highlights`). YouVersion's Platform API exposes exactly ONE user-data resource:
 *  highlights (read per Bible chapter). There is NO notes / bookmarks / saved-verses API — the SDK
 *  "notes" are scripture footnotes, not personal notes — so we do not invent grant types with no backing
 *  read endpoint or OAuth scope. */
export type YouVersionDataScope = 'highlights';
export const YOUVERSION_DATA_SCOPES: YouVersionDataScope[] = ['highlights'];

const grantKey = (person: Address, app: Address): string => `grant:${person.toLowerCase()}:${app.toLowerCase()}`;

export async function setYouVersionGrant(env: FedEnv, person: Address, app: Address, scopes: YouVersionDataScope[]): Promise<void> {
  if (!env.FED_TOKENS) throw new Error('FED_TOKENS not configured');
  const clean = scopes.filter((s) => YOUVERSION_DATA_SCOPES.includes(s));
  if (clean.length === 0) { await env.FED_TOKENS.delete(grantKey(person, app)); return; } // empty = revoke
  await env.FED_TOKENS.put(grantKey(person, app), JSON.stringify({ scopes: clean }));
}

export async function getYouVersionGrant(env: FedEnv, person: Address, app: Address): Promise<YouVersionDataScope[]> {
  if (!env.FED_TOKENS) return [];
  const raw = await env.FED_TOKENS.get(grantKey(person, app));
  if (!raw) return [];
  try { return (JSON.parse(raw) as { scopes?: YouVersionDataScope[] }).scopes ?? []; } catch { return []; }
}
