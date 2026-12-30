// Keys made through the key service's RUNNING API (`POST /v1/keys`), not through its operator tool on the CVM.
//
// The operator tool is a fresh process: it must unseal through attestation, and the CVM has no way out, so every key it
// makes costs a temporary NAT gateway and several `az vm run-command` round trips (minutes). The running service is
// already unsealed and makes the same key in under a second. An estate's vault caller holds `key-create` in its own
// tenant (faithkms `estate-vault` profile), so once the tenant and that caller exist, every later key of the estate can
// be made here. The tenant itself and the callers still need the operator tool: the service has no route for them.
//
// Nothing here falls back silently into a different key: a refusal is returned to the caller, who then uses the
// operator path, which makes the same key under the same name and purpose.
import { createHash, randomUUID } from 'node:crypto';
import { mintToken, type CvmRun, type Kms, type KmsState } from './kms.mts';

export interface ApiKey { name: string; purpose: string; algorithm: 'SECP256K1' | 'P256' }
export interface ApiKeyResult { name: string; keyId?: string; existed: boolean }
export interface KeyApi { baseUrl: string; tenantId: string; token: string; fetch?: typeof fetch; timeoutMs?: number }

const NAME = /^[a-z][a-z0-9-]{1,127}$/;
const PURPOSE = /^[a-z][a-z0-9:-]{1,127}$/;
const KEY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The key service's origin, https only: the caller's token travels on it. */
export function keyApiOrigin(url: string | undefined): string | null {
  if (!url) return null;
  try { const u = new URL(url); return u.protocol === 'https:' && !u.username && !u.search && !u.hash && (u.pathname === '/' || u.pathname === '') ? u.origin : null; } catch { return null; }
}

/** The request the key service accepts for one signing key. Pure. Protection level is the node's own: CVM_WRAPPED. */
export function keyRequest(k: ApiKey): Record<string, string> {
  if (!NAME.test(k.name) || !PURPOSE.test(k.purpose)) throw new Error(`"${k.name}" / "${k.purpose}" is not a key name and purpose`);
  return { externalName: k.name, kind: 'SIGNING', algorithm: k.algorithm, purpose: k.purpose, protectionLevel: 'CVM_WRAPPED' };
}

/** One key. 201 → its id; 409 → it exists already (the service keeps one key per name in a tenant) and its id is not
 *  told here; anything else throws with the service's code, never with the token. */
export async function createKeyByApi(api: KeyApi, key: ApiKey): Promise<ApiKeyResult> {
  const origin = keyApiOrigin(api.baseUrl);
  if (!origin) throw new Error('the key service address is not an https origin');
  const body = Buffer.from(JSON.stringify(keyRequest(key)));
  const requestId = randomUUID();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), api.timeoutMs ?? 15_000);
  let res: Response;
  try {
    res = await (api.fetch ?? fetch)(`${origin}/v1/keys`, {
      method: 'POST', body, signal: ctrl.signal, redirect: 'manual', cache: 'no-store',
      headers: {
        authorization: `Bearer ${api.token}`, 'content-type': 'application/json',
        'x-akcs-tenant-id': api.tenantId, 'x-akcs-request-id': requestId, 'x-akcs-timestamp': new Date().toISOString(),
        'x-akcs-body-sha256': createHash('sha256').update(body).digest('base64url'), 'idempotency-key': randomUUID(),
      },
    });
  } catch (e) {
    throw new Error(`the key service did not answer (request ${requestId}): ${e instanceof Error ? e.name : 'error'}`);
  } finally { clearTimeout(timer); }
  if (res.status === 409) return { name: key.name, existed: true };
  const json = await res.json().catch(() => ({})) as { keyId?: unknown; externalName?: unknown; purpose?: unknown; error?: { code?: unknown } };
  if (res.status !== 201) throw new Error(`the key service refused to make ${key.name}: HTTP ${res.status} ${String(json.error?.code ?? '').replace(/[^A-Z_]/g, '').slice(0, 40)} (request ${requestId})`);
  // The answer must be for the key that was asked for: an id alone proves nothing about which key it names.
  if (typeof json.keyId !== 'string' || !KEY_ID.test(json.keyId) || json.externalName !== key.name || json.purpose !== key.purpose)
    throw new Error(`the key service answered ${key.name} with a different key`);
  return { name: key.name, keyId: json.keyId, existed: false };
}

/**
 * Makes the estate's missing keys through the API, before a step that would otherwise open the unseal path for them.
 * Returns what it made, or `null` with the reason when the API route is not available: no address, no tenant yet, no
 * vault caller yet, or a refusal. On `null` the step carries on as it always did. The vault caller's token is minted
 * for this and returned to nobody; the step mints its own where it needs one.
 */
export async function makeKeysByApi(o: {
  run: CvmRun; kms: Kms; id: string; baseUrl: string | undefined; state: KmsState; keys: readonly ApiKey[];
  fetch?: typeof fetch; mint?: typeof mintToken; say?: (line: string) => void;
}): Promise<{ made: ApiKeyResult[] } | { made: null; why: string }> {
  const missing = o.keys.filter((k) => !o.state.keys[k.name]);
  if (!missing.length) return { made: [] };
  const origin = keyApiOrigin(o.baseUrl);
  if (!origin) return { made: null, why: 'no key service address' };
  if (!o.state.tenant || !o.state.callers.includes(`${o.id}-vault`)) return { made: null, why: 'the tenant or its vault caller is not there yet' };
  try {
    const token = (o.mint ?? mintToken)(o.run, o.kms, o.id, `${o.id}-vault`);
    const made: ApiKeyResult[] = [];
    // One after the other: a refusal of the first says the route is closed, and nothing else is then asked for.
    for (const k of missing) made.push(await createKeyByApi({ baseUrl: origin, tenantId: o.id, token, fetch: o.fetch }, k));
    o.say?.(`made through the key service's API: ${made.map((m) => m.name + (m.existed ? ' (was there)' : '')).join(', ')}`);
    return { made };
  } catch (e) {
    return { made: null, why: e instanceof Error ? e.message : 'refused' };
  }
}
