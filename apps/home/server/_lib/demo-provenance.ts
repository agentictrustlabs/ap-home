// DEMO PROVENANCE — every session or token whose authentication came from a demo key says so, on every issuer.
//
// A demo persona's custodian key lives in this Home (demo-custody.ts) and signs whatever a persona session asks
// (persona-sign). So a challenge signature that some other issuer verifies — with-name, step-up, a SIWE sign-in, a
// relying app's delegation at /oidc/grant — can have come from a demo key as easily as from demo-signin itself. A mark
// on one mint protects nothing if another issuer mints an unmarked session backed by the same key (spec 448 rule 3,
// audit 2026-12-02 CR-5 review). The rule here is one sentence: a Home session's principal carries
// `madeBy: "demo-persona"`, and an id_token the claim `made_by: "demo-persona"`, whenever
//   · the credential that authenticated is a roster persona's custodian key, or
//   · it was minted from a session or token that already carries the mark.
// Verifiers (the runtime, relying apps) read the mark; this module only makes sure it is never missing.
import { mintIdToken } from '@agenticprimitives/connect';
import type { Hex } from 'viem';
import type { Env } from './server-broker';
import { demoCustodianAddress, listDemoPersonas } from './demo-custody';
import { candidateCredentials } from './signing-credential';

export const DEMO_MARK = 'demo-persona' as const;

/** Is `address` a roster persona's custodian key on this Home? (An empty roster — demo people off — is "no".) */
export function isDemoKey(env: Env, address: string | null | undefined): boolean {
  const a = String(address ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(a)) return false;
  return listDemoPersonas(env).some((p) => demoCustodianAddress(p).toLowerCase() === a);
}

/** Was `signature` over `hash` made by a roster persona's key? Read from the signature (ECDSA recovery). */
export async function demoKeySigned(env: Env, hash: Hex, signature: Hex | string | undefined): Promise<boolean> {
  if (!signature || !listDemoPersonas(env).length) return false;
  for (const c of await candidateCredentials(hash, signature as Hex)) if (c.kind === 'eoa' && isDemoKey(env, c.address)) return true;
  return false;
}

type PrincipalLike = { kind?: string; id?: string; madeBy?: string } | null | undefined;

/** Does this session principal come from a demo key — marked at mint, or a wallet session whose wallet is one? */
export function principalIsDemo(env: Env, principal: PrincipalLike): boolean {
  if (!principal) return false;
  if (principal.madeBy === DEMO_MARK) return true;
  return principal.kind === 'siwe-eoa' && isDemoKey(env, principal.id);
}

/** The principal, marked when its credential is a demo key. */
export function withDemoMark<P extends { kind: string; id: string }>(env: Env, principal: P): P & { madeBy?: typeof DEMO_MARK } {
  return principalIsDemo(env, principal) ? { ...principal, madeBy: DEMO_MARK } : principal;
}

/** Does this id_token's payload carry the mark? (Read only after the token verified.) */
export function idTokenIsDemo(token: string): boolean {
  try {
    const seg = token.split('.')[1] ?? '';
    const p = JSON.parse(atob(seg.replace(/-/g, '+').replace(/_/g, '/'))) as { made_by?: unknown };
    return p.made_by === DEMO_MARK;
  } catch {
    return false;
  }
}

type MintInput = Parameters<typeof mintIdToken>[0];
type Signer = Parameters<typeof mintIdToken>[1];

const b64url = (bytes: Uint8Array): string => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** `mintIdToken`, plus `made_by: "demo-persona"` when `demo`. The connect package's minter takes no extra claim, so
 *  the marked form is built here with the SAME header, payload fields and signature scheme (JWS, alg pinned to the
 *  signer's key), so every verifier of an id_token verifies a marked one unchanged. */
export async function mintIdTokenWithProvenance(input: MintInput, signer: Signer, demo: boolean, demoCustodian?: string): Promise<string> {
  if (!demo) return mintIdToken(input, signer);
  if (demoCustodian !== undefined && !/^0x[0-9a-f]{40}$/i.test(demoCustodian)) throw new Error('Invalid demo custodian');
  const nowSec = Math.floor((input.now?.() ?? Date.now()) / 1000);
  const payload = {
    iss: input.iss,
    sub: input.sub,
    aud: input.aud,
    iat: nowSec,
    exp: nowSec + input.ttlSeconds,
    canonical_agent_id: input.sub,
    ...(input.nonce ? { nonce: input.nonce } : {}),
    ...(input.agentName ? { agent_name: input.agentName } : {}),
    ...(input.email ? { email: input.email } : {}),
    ...(input.name ? { name: input.name } : {}),
    made_by: DEMO_MARK,
    // Preserve the public wallet that authenticated this session when the issuing flow knows it.
    ...(demoCustodian ? { demo_custodian: demoCustodian.toLowerCase() } : {}),
  };
  const header = { alg: signer.alg, kid: signer.kid, typ: 'JWT' };
  const enc = new TextEncoder();
  const signingInput = `${b64url(enc.encode(JSON.stringify(header)))}.${b64url(enc.encode(JSON.stringify(payload)))}`;
  const params = signer.alg === 'EdDSA' ? { name: 'Ed25519' } : { name: 'ECDSA', hash: 'SHA-256' };
  const sig = await globalThis.crypto.subtle.sign(params, signer.privateKey, enc.encode(signingInput));
  return `${signingInput}.${b64url(new Uint8Array(sig))}`;
}
