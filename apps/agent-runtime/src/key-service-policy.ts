// THE KEY SERVICE'S SIGNED CALLER POLICY, passed through (spec 441 W6; agenticprimitives spec 450 condition 3).
//
// An estate's AIMS statement must say whether its key service will sign a raw 32-byte digest, or an EIP-7702
// authorization, with a key that holds a role or a seat (spec 448 §P). Only the key service knows, so only it says:
// faithkms `GET /v1/policy` answers, for the asking tenant, every active caller, every signing key with the purposes
// some caller reaches it with, and which keys a raw digest / a 7702 authorization may be signed with — as a JWS by its
// policy signer. This runtime holds a caller of that tenant (operation `status`), so it fetches the statement and
// publishes it UNCHANGED at `GET /key-service/policy`. Nothing here can alter it: a reader verifies the JWS against the
// policy signer it pinned, never against this Worker.
import { isAgenticKms, type AkcsEnv } from './akcs.js';

export interface KeyServicePolicyEnvelope { signer: string; jws: string; policy: Record<string, unknown> }

let cached: { at: number; body: KeyServicePolicyEnvelope } | null = null;
/** A statement is a snapshot; five minutes keeps a burst of readers from each costing the key service a signature. */
export const KEY_SERVICE_POLICY_TTL_MS = 300_000;

export function resetKeyServicePolicyCache(): void { cached = null; }

/** Fetch the tenant's signed caller policy from the key service. null when this runtime is not on agentic-kms. */
export async function fetchKeyServicePolicy(env: AkcsEnv, f: typeof fetch = fetch, now = Date.now()): Promise<KeyServicePolicyEnvelope | null> {
  if (!isAgenticKms(env)) return null;
  if (cached && now - cached.at < KEY_SERVICE_POLICY_TTL_MS) return cached.body;
  const base = (env.AKCS_BASE_URL ?? '').replace(/\/+$/, '');
  if (!base || !env.AKCS_TENANT_ID || !env.AKCS_TOKEN) throw new Error('the key service policy needs AKCS_BASE_URL, AKCS_TENANT_ID and AKCS_TOKEN');
  const r = await f(`${base}/v1/policy`, {
    method: 'GET',
    redirect: 'manual',
    headers: { authorization: `Bearer ${env.AKCS_TOKEN}`, 'x-akcs-tenant-id': env.AKCS_TENANT_ID, 'x-akcs-request-id': crypto.randomUUID() },
  });
  if (r.status !== 200) throw new Error(`the key service did not give its caller policy (${r.status})`);
  const body = (await r.json()) as Partial<KeyServicePolicyEnvelope>;
  if (typeof body.signer !== 'string' || typeof body.jws !== 'string' || !body.policy || typeof body.policy !== 'object') {
    throw new Error('the key service answered without a signed caller policy');
  }
  const out = { signer: body.signer, jws: body.jws, policy: body.policy as Record<string, unknown> };
  cached = { at: now, body: out };
  return out;
}
