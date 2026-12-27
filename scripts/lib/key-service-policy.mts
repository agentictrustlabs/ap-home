// THE KEY SERVICE'S SIGNED CALLER POLICY as an AIMS input (spec 450 condition 3; spec 448 §P; ap-home spec 441 W6).
//
// faithkms `GET /v1/policy` states, for one tenant, every active caller, every signing key with the purposes some caller
// reaches it with, and which keys a raw 32-byte digest / an EIP-7702 authorization may be signed with — as a compact JWS
// (ES256K: secp256k1 over SHA-256 of the signing input, r||s) by the key service's POLICY SIGNER. The estate runtime
// publishes it unchanged at `GET /key-service/policy`. This file checks it the way a verifier would and turns it into
// the `keyService` fact, attested `{ kind: 'signature', signer, jws }`:
//   · the JWS recovers to the signer the town PINNED (`kms.policySigner`), never to one the document names alone;
//   · it is a caller policy for THIS estate's tenant;
//   · the value is DERIVED from the signed payload and nothing else. Every secp256k1 key of an estate's tenant holds a
//     role or a seat (relay, interactions-session, home-gate), so a raw digest or a 7702 authorization signable with ANY
//     key of the tenant — or by a derived (custodian) signer — answers `true`.
import { recoverAddress, sha256, toBytes, type Hex } from 'viem';

export interface KeyPolicyEnvelope { signer: string; jws: string; policy?: unknown }
export interface CallerPolicyV1 {
  type: 'akcs.caller-policy.v1';
  tenantId: string;
  issuedAt: string;
  rawDigestSigning: { keys: string[]; derivedSigners: boolean };
  eip7702AuthorizationSigning: { keys: string[]; derivedSigners: boolean };
  [k: string]: unknown;
}
export interface KeyServiceFactValue { signsRawDigestForRoleKeys: boolean; signsEip7702AuthorizationForRoleKeys: boolean }

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const b64urlBytes = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'base64url'));
const b64urlJson = (s: string): unknown => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

/** Verify a caller-policy JWS against the PINNED signer and return its payload. Throws on anything else. */
export async function verifyCallerPolicyJws(jws: string, pinnedSigner: string): Promise<CallerPolicyV1> {
  if (!ADDRESS.test(pinnedSigner ?? '')) throw new Error('no key-service policy signer is pinned (town profile kms.policySigner): a signature nobody pinned proves nothing');
  const parts = String(jws ?? '').split('.');
  if (parts.length !== 3) throw new Error('the key-service policy is not a compact JWS');
  const [h, p, s] = parts as [string, string, string];
  const header = b64urlJson(h) as { alg?: string; typ?: string; kid?: string };
  if (header.alg !== 'ES256K' || header.typ !== 'akcs-caller-policy+jws') throw new Error(`the key-service policy is not an ES256K caller policy (${header.alg}/${header.typ})`);
  const rs = b64urlBytes(s);
  if (rs.length !== 64) throw new Error('the key-service policy signature is not r||s');
  const hash = sha256(toBytes(`${h}.${p}`));
  const r = `0x${Buffer.from(rs.slice(0, 32)).toString('hex')}` as Hex;
  const sv = `0x${Buffer.from(rs.slice(32)).toString('hex')}` as Hex;
  let ok = false;
  for (const yParity of [0, 1]) {
    try { if ((await recoverAddress({ hash, signature: { r, s: sv, yParity } })).toLowerCase() === pinnedSigner.toLowerCase()) ok = true; } catch { /* next */ }
  }
  if (!ok) throw new Error(`the key-service policy is not signed by the pinned policy signer ${pinnedSigner}`);
  const payload = b64urlJson(p) as CallerPolicyV1;
  if (payload?.type !== 'akcs.caller-policy.v1') throw new Error('the signed document is not an akcs.caller-policy.v1');
  for (const k of ['rawDigestSigning', 'eip7702AuthorizationSigning'] as const) {
    const v = payload[k];
    if (!v || !Array.isArray(v.keys) || typeof v.derivedSigners !== 'boolean') throw new Error(`the caller policy's ${k} is malformed`);
  }
  if (typeof payload.tenantId !== 'string' || Number.isNaN(Date.parse(payload.issuedAt))) throw new Error('the caller policy names no tenant or time');
  return payload;
}

/** The AIMS `keyService` value, derived from the signed payload alone. Pure. */
export function keyServiceValue(p: CallerPolicyV1): KeyServiceFactValue {
  return {
    signsRawDigestForRoleKeys: p.rawDigestSigning.keys.length > 0 || p.rawDigestSigning.derivedSigners,
    signsEip7702AuthorizationForRoleKeys: p.eip7702AuthorizationSigning.keys.length > 0 || p.eip7702AuthorizationSigning.derivedSigners,
  };
}

/** Read the envelope from a URL (the runtime's `/key-service/policy`) or a file path. */
export async function readKeyPolicy(where: string, readFile: (p: string) => string): Promise<KeyPolicyEnvelope> {
  if (/^https:\/\//.test(where)) {
    const r = await fetch(where, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (r.status !== 200) throw new Error(`the key-service policy did not answer at ${where} (${r.status})`);
    return (await r.json()) as KeyPolicyEnvelope;
  }
  return JSON.parse(readFile(where)) as KeyPolicyEnvelope;
}
