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
// against the route's tool name by the package evaluator). Entitlement administration is granted only by a tool scope
// naming the administration tool or by a record scope naming `vault:entitlements.admin` (judged in the route).
import {
  DATA_SCOPE_ENFORCER,
  MCP_TOOL_SCOPE_ENFORCER,
  ROOT_AUTHORITY,
  PRESENTATION_SCOPE_ENFORCER,
  SESSION_AUDIENCE_ENFORCER,
  VAULT_KEY_USE_ENFORCER,
  VAULT_RECORD_SCOPE_ENFORCER,
  decodeVaultRecordScopeTerms,
} from '@agenticprimitives/delegation';

export type VaultAuthorityKind = 'record' | 'entitlement-admin';

interface TokenCaveat { enforcer: string; terms: string }
interface TokenDelegation { delegator: string; delegate: string; authority: string; caveats: TokenCaveat[] }
export interface PresentedTokenClaims {
  delegation: TokenDelegation;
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

function address(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0+$/.test(value);
}

// Both supported forms are signed directly by the owner. The token verifier
// receives one grant and an optional DEL-001 leaf, never a parent proof chain.
// A child wire's parent digest alone cannot establish its inherited limits.
function ownerWire(value: unknown): value is TokenDelegation {
  const d = value as Partial<TokenDelegation> | undefined;
  return address(d?.delegator) && address(d.delegate)
    && typeof d.authority === 'string' && d.authority.toLowerCase() === ROOT_AUTHORITY
    && Array.isArray(d.caveats) && d.caveats.every(c => address(c?.enforcer)
      && typeof c.terms === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(c.terms));
}

// Only the grant's data, record and tool scopes reach the handlers. A session
// leaf carrying its own such limits must never silently lose those restrictions.
const NON_SESSION_SCOPES = new Set([
  DATA_SCOPE_ENFORCER, VAULT_RECORD_SCOPE_ENFORCER, MCP_TOOL_SCOPE_ENFORCER,
  VAULT_KEY_USE_ENFORCER, PRESENTATION_SCOPE_ENFORCER,
].map(enforcer => enforcer.toLowerCase()));

function sessionPurpose(leaf: TokenDelegation): boolean {
  const enforcers = leaf.caveats.map(c => c.enforcer.toLowerCase());
  return enforcers.filter(e => e === SESSION_AUDIENCE_ENFORCER.toLowerCase()).length === 1
    && !enforcers.some(e => NON_SESSION_SCOPES.has(e));
}

/** The claims a token presents, read without verifying them. Every check made on them here only REFUSES; the
 *  package then verifies the same canonical bytes (token signature, root and leaf signatures, revocation). */
export function readPresentedClaims(token: unknown): PresentedTokenClaims | null {
  if (typeof token !== 'string') return null;
  const [head, sig, ...rest] = token.split('.');
  if (!head || !sig || rest.length) return null;
  try {
    const c = JSON.parse(b64urlToString(head)) as {
      sub?: unknown; delegation?: unknown; sessionKeyAddress?: unknown; sessionDelegation?: unknown;
    };
    if (!ownerWire(c.delegation) || !address(c.sessionKeyAddress) || !address(c.sub)
      || c.sub.toLowerCase() !== c.delegation.delegator.toLowerCase()) return null;
    if (c.sessionDelegation !== undefined
      && (!ownerWire(c.sessionDelegation) || !sessionPurpose(c.sessionDelegation))) return null;
    return {
      delegation: c.delegation,
      sessionKeyAddress: c.sessionKeyAddress,
      hasSessionLeaf: c.sessionDelegation !== undefined,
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
  const enforcers = claims.delegation.caveats.map((c) => c.enforcer.toLowerCase());
  for (const [enforcer, what] of NOT_VAULT_AUTHORITY) {
    if (enforcers.includes(enforcer)) return { ok: false, reason: `${what} is not vault authority` };
  }
  // A record scope is vault authority only when it names something. A scope caveat whose terms decode to no grant
  // is surfaced by the verifier as NO `recordScopes` at all, which the matcher reads as unrestricted — so a marker that
  // grants zero records would otherwise unlock every record (audit CR-3). Such a caveat, or one that does not decode,
  // refuses the whole token; a grant with no resource or no op counts for nothing.
  let recordScoped = false;
  for (const c of claims.delegation.caveats) {
    if (c.enforcer.toLowerCase() !== VAULT_RECORD_SCOPE_ENFORCER.toLowerCase()) continue;
    let grants: ReadonlyArray<{ resources: readonly string[]; ops: readonly string[] }>;
    try {
      grants = decodeVaultRecordScopeTerms(c.terms as `0x${string}`);
    } catch {
      return { ok: false, reason: 'a record scope that does not decode is not vault authority' };
    }
    if (grants.length === 0) return { ok: false, reason: 'a record scope that grants no record is not vault authority' };
    if (grants.some((g) => g.resources.length > 0 && g.ops.length > 0)) recordScoped = true;
  }
  const toolScoped = enforcers.includes(MCP_TOOL_SCOPE_ENFORCER.toLowerCase());
  // Entitlement administration takes either capability too: a tool scope naming the tool, or a record scope the route
  // then judges against `vault:entitlements.admin` (the handler refuses a record scope that names only data records).
  if (!recordScoped && !toolScoped) {
    return {
      ok: false,
      reason: kind === 'entitlement-admin'
        ? 'entitlement administration needs a delegation whose tool scope names it, or whose record scope names vault:entitlements.admin'
        : 'the delegation carries no vault capability (a record scope or a tool scope)',
    };
  }
  if (claims.hasSessionLeaf) return { ok: true, form: 'leaf' };
  if (claims.delegation.delegate.toLowerCase() === claims.sessionKeyAddress.toLowerCase()) return { ok: true, form: 'direct' };
  return { ok: false, reason: "the token's signer is not the delegate of the presented delegation, and no session leaf binds it" };
}
