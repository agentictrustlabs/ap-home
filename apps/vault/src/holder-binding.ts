// Who may present a delegation at this vault, and which delegations are vault authority at all (spec 448 rule 2).
//
// A delegation token is signed by a session key. The vault serves it only when that key is the delegate of a
// principal-signed delegation:
//   - leaf form: the token carries a principal-signed session leaf whose delegate is the signing key (DEL-001);
//     the delegation package verifies the leaf (signature, revocation, audience admits the root's delegate);
//   - direct form: the root delegation's own delegate IS the signing key. The package verifies the token's
//     signature against `sessionKeyAddress` and the root's signature against its delegator, so the signer holds
//     the delegate key of a delegation the principal signed.
// There is no third form and no caller-selected mode: the body cannot turn the binding off.
//
// A delegation issued for another purpose is not vault authority, whatever key presents it: a session leaf
// (session-audience caveat), a vault-key authorization (VAULT_KEY_USE) and a presentation wire (PRESENTATION_SCOPE)
// are refused as the root. The vault evaluates the on-chain action caveats (value / targets / methods) as inert
// off chain, so the root must also carry a POSITIVE vault capability that the vault itself judges: a
// VAULT_RECORD_SCOPE caveat (judged per record by `vaultRecordScopeAllows`) or an MCP_TOOL_SCOPE caveat (judged
// against the route's tool name by the package evaluator). Entitlement administration is never granted by a
// record scope; it needs a tool scope naming the administration tool.
import {
  MCP_TOOL_SCOPE_ENFORCER,
  PRESENTATION_SCOPE_ENFORCER,
  SESSION_AUDIENCE_ENFORCER,
  VAULT_KEY_USE_ENFORCER,
  VAULT_RECORD_SCOPE_ENFORCER,
} from '@agenticprimitives/delegation';

export type VaultAuthorityKind = 'record' | 'entitlement-admin';

interface TokenCaveat { enforcer?: unknown }
interface TokenDelegation { delegator?: unknown; delegate?: unknown; caveats?: unknown }
export interface PresentedTokenClaims {
  delegation: { delegator: string; delegate: string; caveats: TokenCaveat[] };
  sessionKeyAddress: string;
  hasSessionLeaf: boolean;
}

function b64urlToString(s: string): string {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** The claims a token presents, read without verifying them. Every check made on them here only REFUSES; the
 *  package then verifies the same canonical bytes (token signature, root and leaf signatures, revocation). */
export function readPresentedClaims(token: unknown): PresentedTokenClaims | null {
  if (typeof token !== 'string') return null;
  const [head, sig, ...rest] = token.split('.');
  if (!head || !sig || rest.length) return null;
  try {
    const c = JSON.parse(b64urlToString(head)) as { delegation?: TokenDelegation; sessionKeyAddress?: unknown; sessionDelegation?: unknown };
    const d = c.delegation;
    if (!d || typeof d.delegator !== 'string' || typeof d.delegate !== 'string' || !Array.isArray(d.caveats)) return null;
    if (typeof c.sessionKeyAddress !== 'string') return null;
    return {
      delegation: { delegator: d.delegator, delegate: d.delegate, caveats: d.caveats as TokenCaveat[] },
      sessionKeyAddress: c.sessionKeyAddress,
      hasSessionLeaf: c.sessionDelegation !== undefined && c.sessionDelegation !== null,
    };
  } catch {
    return null;
  }
}

const NOT_VAULT_AUTHORITY: ReadonlyArray<[string, string]> = [
  [SESSION_AUDIENCE_ENFORCER.toLowerCase(), 'a session leaf'],
  [VAULT_KEY_USE_ENFORCER.toLowerCase(), 'a vault-key authorization'],
  [PRESENTATION_SCOPE_ENFORCER.toLowerCase(), 'a presentation wire'],
];

export type HolderBinding =
  | { ok: true; form: 'leaf' | 'direct' }
  | { ok: false; reason: string };

/** Decide whether a presented token may reach a vault handler of `kind`, and in which binding form the package
 *  must verify it. A refusal is final: there is no weaker form to fall back to. */
export function holderBinding(token: unknown, kind: VaultAuthorityKind): HolderBinding {
  const claims = readPresentedClaims(token);
  if (!claims) return { ok: false, reason: 'malformed delegation token' };
  const enforcers = claims.delegation.caveats.map((c) => (typeof c?.enforcer === 'string' ? c.enforcer.toLowerCase() : ''));
  for (const [enforcer, what] of NOT_VAULT_AUTHORITY) {
    if (enforcers.includes(enforcer)) return { ok: false, reason: `${what} is not vault authority` };
  }
  const recordScoped = enforcers.includes(VAULT_RECORD_SCOPE_ENFORCER.toLowerCase());
  const toolScoped = enforcers.includes(MCP_TOOL_SCOPE_ENFORCER.toLowerCase());
  if (kind === 'entitlement-admin' ? !toolScoped : !recordScoped && !toolScoped) {
    return {
      ok: false,
      reason: kind === 'entitlement-admin'
        ? 'entitlement administration needs a delegation whose tool scope names it'
        : 'the delegation carries no vault capability (a record scope or a tool scope)',
    };
  }
  if (claims.hasSessionLeaf) return { ok: true, form: 'leaf' };
  if (claims.delegation.delegate.toLowerCase() === claims.sessionKeyAddress.toLowerCase()) return { ok: true, form: 'direct' };
  return { ok: false, reason: "the token's signer is not the delegate of the presented delegation, and no session leaf binds it" };
}
