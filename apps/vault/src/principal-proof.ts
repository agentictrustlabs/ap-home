// principal-proof.ts — KC-1b (seam audit) proof-of-principal for the demo authorization
// endpoint (`POST /oauth/token`).
//
// The open mint used to accept an arbitrary `principal` from the request body and issue a bearer that
// authorizes reading THAT principal's data — with no proof the caller controls the principal SA. On a
// publicly-reachable deployment (workers.dev) that is a one-request cross-principal PII read (KC-1b).
//
// Fix: the caller MUST prove control of the principal by signing a freshness-bound challenge that binds
// every mint parameter (principal + audience + issuedAt + scopes + fields + ttl). We verify the signature
// via the SAME deployed UniversalSignatureValidator demo-mcp uses everywhere else (ERC-1271/6492/ECDSA/
// WebAuthn), so any connection strategy the principal SA supports works. Fail-closed (ADR-0013): no
// validator, no proof, a stale timestamp, or an invalid signature all reject — no mint.

import { createPublicClient, http, keccak256, toBytes, type Address } from 'viem';
// The UniversalSignatureValidator ABI lives in `chain-state-viem` — ONE declaration, so a
// signature check here cannot drift from the one the authority reader makes.
import { verifySignatureClassified } from '@ap-home/shared/classified-signature';

/** UniversalSignatureValidator `isValidSig` — same ABI as the vault-key + credential verifiers. */

export interface PrincipalProofEnv {
  RPC_URL: string;
  UNIVERSAL_SIGNATURE_VALIDATOR?: string;
}

/** Parameters the mint request signs over. `proof` is the principal SA's signature over the challenge. */
export interface MintProofInput {
  principal: string;
  audience: string;
  /** Unix seconds the proof was created — bounded against replay by MINT_PROOF_MAX_SKEW_SECONDS. */
  issuedAt: number;
  scopes?: string[];
  fields?: string[];
  ttlSeconds?: number;
}

/** ±window (seconds) the `issuedAt` must fall within of server time — bounds signature replay. */
export const MINT_PROOF_MAX_SKEW_SECONDS = 300;

/**
 * Canonical mint challenge. Binds EVERY mint parameter so a captured proof can't be replayed to mint for
 * a different principal, audience, scope set, field set, or ttl. The principal SA signs `keccak256` of this
 * byte string; the client MUST reproduce it exactly (principal lowercased, values joined as below).
 */
export function mintChallengeHash(i: MintProofInput): `0x${string}` {
  const canonical = [
    'demo-mcp:oauth-mint:v1',
    i.principal.toLowerCase(),
    i.audience,
    String(i.issuedAt),
    (i.scopes ?? []).join(','),
    (i.fields ?? []).join(','),
    i.ttlSeconds === undefined ? '' : String(i.ttlSeconds),
  ].join('\n');
  return keccak256(toBytes(canonical));
}

/**
 * Core ERC-1271 control-proof check: `signer` must have signed `hash`, verified via the deployed
 * UniversalSignatureValidator. Fail-closed: no validator, no/malformed proof, or a verification error/false
 * result all reject. The freshness bound is the caller's responsibility (both callers below check it before
 * building `hash`, so a stale challenge can never reach here).
 */
async function verifyControlProofHash(
  env: PrincipalProofEnv,
  signer: string,
  hash: `0x${string}`,
  proof: string | undefined,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const usv = env.UNIVERSAL_SIGNATURE_VALIDATOR?.trim();
  if (!usv) return { ok: false, reason: 'signature_validator_unconfigured' };
  if (!proof || !/^0x[0-9a-fA-F]+$/.test(proof)) return { ok: false, reason: 'principal_proof_required' };
  const client = createPublicClient({ transport: http(env.RPC_URL) });
  let valid = false;
  // The class of the signer is read first; a chain that cannot be read is a verification ERROR (the helper itself answers
  // false for a failed code read, so the failure is observed here, once, on the same read it makes).
  let codeReadFailed = false;
  const probed = {
    getCode: async (a: { address: Address }) => { try { return await client.getCode(a); } catch (e) { codeReadFailed = true; throw e; } },
    readContract: (a: never) => client.readContract(a),
  };
  try {
    valid = await verifySignatureClassified(probed, { signer, digest: hash, signature: proof }, { usv });
    if (codeReadFailed) return { ok: false, reason: 'proof_verification_error' };
  } catch {
    return { ok: false, reason: 'proof_verification_error' };
  }
  return valid ? { ok: true } : { ok: false, reason: 'proof_invalid' };
}

/**
 * The OAuth door's authority, re-asked AT CALL TIME (audit P1-7). A bearer minted from this proof carries no authority of
 * its own: each call asks the chain whether the principal still accepts the signature that authorized the mint. A
 * recovery that retired the credential which signed it (recovery re-approves nothing) ends every bearer minted from it,
 * at once. Freshness was checked at mint; the bearer's own expiry bounds the rest.
 */
export async function verifyMintProofStillValid(
  env: PrincipalProofEnv,
  input: MintProofInput,
  proof: string | undefined,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  return verifyControlProofHash(env, input.principal, mintChallengeHash(input), proof);
}

/**
 * Verify the caller controls `principal` by checking the ERC-1271 signature over the mint challenge.
 * Fail-closed: any missing input, stale timestamp, verification error, or false result → not ok.
 */
export async function verifyPrincipalControlProof(
  env: PrincipalProofEnv,
  input: MintProofInput,
  proof: string | undefined,
  nowSeconds: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!Number.isFinite(input.issuedAt)) return { ok: false, reason: 'issued_at_required' };
  if (Math.abs(nowSeconds - input.issuedAt) > MINT_PROOF_MAX_SKEW_SECONDS) return { ok: false, reason: 'proof_stale' };
  return verifyControlProofHash(env, input.principal, mintChallengeHash(input), proof);
}

/**
 * Canonical provision challenge (`mcp-provision-unauth-prod`, 2026-07-04 self-audit). The vault-key
 * provision endpoint wields an ADMIN GCP-KMS credential and creates a real, cost-bearing per-owner KEK. It
 * must NOT provision for an arbitrary body-supplied `owner`: the caller signs this challenge with the owner
 * SA to prove control before any key is created. Binds `owner` + `issuedAt` (freshness).
 */
export function provisionChallengeHash(owner: string, issuedAt: number): `0x${string}` {
  return keccak256(toBytes(['demo-mcp:vault-key-provision:v1', owner.toLowerCase(), String(issuedAt)].join('\n')));
}

/**
 * Verify the caller controls `owner` before provisioning that owner's vault KEK. Same ERC-1271 gate as the
 * mint proof; fail-closed on missing/stale/invalid proof.
 */
export async function verifyProvisionControlProof(
  env: PrincipalProofEnv,
  owner: string,
  issuedAt: number,
  proof: string | undefined,
  nowSeconds: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!Number.isFinite(issuedAt)) return { ok: false, reason: 'issued_at_required' };
  if (Math.abs(nowSeconds - issuedAt) > MINT_PROOF_MAX_SKEW_SECONDS) return { ok: false, reason: 'proof_stale' };
  return verifyControlProofHash(env, owner, provisionChallengeHash(owner, issuedAt), proof);
}

/**
 * Canonical revoke challenge (audit P1-3). Withdrawing the vault's permission to wield an owner's key is the owner's
 * act: the caller signs this with the owner SA. It names the owner, the server, the AUTHORIZATION being withdrawn (its
 * signed EIP-712 digest), a one-time nonce and `issuedAt` — so a proof withdraws exactly the binding it names, on this
 * vault, once, while fresh; it can never withdraw a replacement binding the owner made since.
 */
export function revokeChallengeHash(owner: string, serverId: string, authorizationDigest: string, nonce: string, issuedAt: number): `0x${string}` {
  return keccak256(toBytes(['demo-mcp:vault-key-revoke:v2', owner.toLowerCase(), serverId, authorizationDigest.toLowerCase(), nonce, String(issuedAt)].join('\n')));
}

/** Verify the caller controls `owner` before withdrawing that owner's vault-key authorization. Fail-closed like the
 *  others. The nonce is spent by the caller after this succeeds (single use). */
export async function verifyRevokeControlProof(
  env: PrincipalProofEnv,
  owner: string,
  serverId: string,
  authorizationDigest: string,
  nonce: string,
  issuedAt: number,
  proof: string | undefined,
  nowSeconds: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!Number.isFinite(issuedAt)) return { ok: false, reason: 'issued_at_required' };
  if (Math.abs(nowSeconds - issuedAt) > MINT_PROOF_MAX_SKEW_SECONDS) return { ok: false, reason: 'proof_stale' };
  return verifyControlProofHash(env, owner, revokeChallengeHash(owner, serverId, authorizationDigest, nonce, issuedAt), proof);
}
