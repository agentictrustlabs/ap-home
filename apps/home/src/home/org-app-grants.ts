// Spec 400 W2 (B4) — THE APP READ GRANTS AN ORGANIZATION ISSUED AT CONNECT (whitelabel `org_read_grant`), for its grants
// screen. Gather's host flow has each host org grant the Gather WORKSPACE a read of its own listing record
// (`vault:gather27:listing`, read only): that wire is minted in the org-connect ceremony (connect-client.ts /
// onboarding.ts `buildApprovedOrgReadDelegation`) and kept ONLY on the steward's org link in this Home
// (`related:<person>:<org>.readGrantDelegation`, server/oidc/grant.ts), where Gather reads it back through
// /connect/related-orgs. The org's own object never stores it, so the runtime's audit cannot list it — this does.
//
// Read-only here: nothing about how the wire is minted or stored changes. Revoking it is the org's own on-chain act
// (`revokeGrantedDelegation`), the same as every other on-chain row on the screen.
import type { Address, Hex } from '@agenticprimitives/types';
import { createPublicClient, http } from 'viem';
import { hashDelegation } from '@agenticprimitives/delegation';
import { CHAIN, CHAIN_ID, CONTRACTS, DEFAULT_RPC_URL } from '../lib/chain';
import type { DelegationWire } from '../lib/delegation';
import { getClient } from '../lib/oidc-clients';
import { readRelatedOrgs } from '../connect-client';
import type { GrantRow } from './grants-harness';

/** A grants-screen row that carries its own wire (the issuer revokes it directly, no runtime read). */
export type WiredGrantRow = GrantRow & { wire: DelegationWire };

const IS_REVOKED_ABI = [{ type: 'function', name: 'isRevoked', stateMutability: 'view', inputs: [{ type: 'bytes32' }], outputs: [{ type: 'bool' }] }] as const;

export const wireDigest = (w: DelegationWire): Hex => hashDelegation(
  { ...w, salt: BigInt(String(w.salt)), caveats: w.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms, args: (c.args ?? '0x') as Hex })) } as never,
  CHAIN_ID, CONTRACTS.delegationManager,
);

/**
 * The org-read-grant rows for `subject` in a `/connect/related-orgs` payload: each link to that org that carries an
 * org → app-workspace read grant FROM that org, one row per distinct grant. Pure (the chain's word is `revokedOf`).
 */
export async function orgReadGrantRows(
  orgs: ReadonlyArray<Record<string, unknown>>, subject: string,
  revokedOf: (digest: Hex) => Promise<boolean | null>,
  digestOf: (w: DelegationWire) => Hex = wireDigest,
): Promise<WiredGrantRow[]> {
  const want = subject.toLowerCase();
  const seen = new Set<string>();
  const rows: WiredGrantRow[] = [];
  for (const link of orgs) {
    if (String(link.orgAgent ?? '').toLowerCase() !== want) continue;
    const wire = link.readGrantDelegation as DelegationWire | null | undefined;
    if (!wire?.delegator || !wire.delegate || String(wire.delegator).toLowerCase() !== want) continue;
    let digest: Hex;
    try { digest = digestOf(wire); } catch { continue; }
    if (seen.has(digest.toLowerCase())) continue;
    seen.add(digest.toLowerCase());
    const clientId = String(link.requestedBy ?? '');
    const app = getClient(clientId);
    const cfg = app?.org_read_grant;
    const resources = cfg?.resources?.length ? cfg.resources.join(', ') : 'one record family';
    const revoked = await revokedOf(digest);
    rows.push({
      kind: 'app',
      holder: String(wire.delegate).toLowerCase(),
      ...(app?.name ? { holderName: `${app.name} workspace` } : clientId ? { holderName: clientId } : {}),
      what: `${cfg?.ops?.some((o) => o !== 'read') ? `keeps this organization's ${resources} records here, in its own vault (${[...new Set(cfg.ops)].join(', ')})` : `reads this organization's ${resources} record in place (read only)`}${app?.name && !cfg?.ops?.some((o) => o !== 'read') ? ` — how ${app.name} lists it` : ''}${revoked === null ? ' · the chain could not be asked whether it is revoked' : ''}`,
      digest,
      ...(typeof link.createdAt === 'number' ? { issuedAt: new Date(link.createdAt).toISOString() } : {}),
      revoked: revoked === true,
      source: `org_read_grant:${clientId}`,
      wire,
    });
  }
  return rows;
}

/** The org-read-grant rows for `subject`, from the session's own links and the chain. Empty on a failed read — the
 *  caller says so beside the rest (`error`). */
export async function orgAppReadGrants(token: string, subject: Address | string): Promise<{ ok: true; rows: WiredGrantRow[] } | { ok: false; error: string }> {
  try {
    const body = await readRelatedOrgs(token);
    const pc = createPublicClient({ chain: CHAIN, transport: http(DEFAULT_RPC_URL) });
    const revokedOf = async (digest: Hex): Promise<boolean | null> => {
      try { return (await pc.readContract({ address: CONTRACTS.delegationManager, abi: IS_REVOKED_ABI, functionName: 'isRevoked', args: [digest] })) as boolean; } catch { return null; }
    };
    return { ok: true, rows: await orgReadGrantRows(body.orgs ?? [], String(subject), revokedOf) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'the organization links could not be read' };
  }
}
