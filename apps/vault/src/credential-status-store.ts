// Spec 462 §6. Storage port for an issuer's already authorized status act.
// Keep this inside the entitlement boundary. No general set_vault_record access.
import { credentialDigestOf, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { VaultRevConflictError } from './db.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';

export const STATUS_RECORD_PREFIX = 'credential.status:';
export const PUBLICATION_RECORD_PREFIX = 'credential.publication:';
export const reservedIssuerResource = (resource: string) =>
  [STATUS_RECORD_PREFIX, PUBLICATION_RECORD_PREFIX].some(key => resource.startsWith(VAULT_RECORD_PREFIX + key));
const prefix = VAULT_RECORD_PREFIX + STATUS_RECORD_PREFIX;
const hash = (d: string) => /^0x[0-9a-f]{64}$/.test(d);
type Store = Pick<DemoVault, 'readStored' | 'writeGuarded' | 'livePrefix'>;

/** How many of an inventory's records are read at once. */
export const INVENTORY_READS = 8;
/**
 * `run` over every item, at most `INVENTORY_READS` at a time, results in the items' order. The same reads and the
 * same checks as one after the other: the first failure is thrown and no result is returned. A replay of the
 * inventory reads two records per credential; in sequence its time grew with every credential issued (spec 466 L5).
 */
export async function eachInOrder<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => { for (let i = next++; i < items.length; i = next++) out[i] = await run(items[i]!); };
  await Promise.all(Array.from({ length: Math.min(INVENTORY_READS, items.length) }, worker));
  return out;
}

export function issuerStatusResources(digest: Hex32) {
  if (!hash(digest)) throw Error('invalid_status_digest');
  return { resource: prefix + digest, issued: VAULT_RECORD_PREFIX + 'credential.issued:' + digest };
}

// Only the binding and revision are needed here. Transition semantics belong to the
// versioned credential engine, which produces the replacement inside the trusted act.
interface StoredHistory {
  readonly type: 'CredentialStatusHistoryV1';
  readonly issuer: string;
  readonly credentialDigest: Hex32;
  readonly issuanceDigest: Hex32;
  readonly events: readonly unknown[];
  readonly slots?: readonly { list: string; index: number }[];
}

export function issuerStatusStore(vault: Store, owner: string, chainId: number) {
  if (!/^0x[0-9a-f]{40}$/i.test(owner) || /^0x0{40}$/i.test(owner) ||
      !Number.isSafeInteger(chainId) || chainId < 1) throw Error('invalid_status_issuer');
  const address = owner.toLowerCase();
  const issuer = 'eip155:' + chainId + ':' + address;

  async function load(digest: Hex32) {
    const { resource, issued } = issuerStatusResources(digest);
    const [record, status] = await Promise.all([vault.readStored(address, issued), vault.readStored(address, resource)]);
    const data = record?.data as Record<string, unknown> | null;
    if (!record || record.deleted || data?.type !== 'ap.issuance.v1' || data.digest !== digest)
      throw Error('status_issuance_missing');
    if (status?.deleted) throw Error('status_history_deleted');
    const issuanceDigest = credentialDigestOf(data);
    const check = (history: StoredHistory, revision: number) => {
      if (history?.type !== 'CredentialStatusHistoryV1' || history.issuer !== issuer ||
          history.credentialDigest !== digest || history.issuanceDigest !== issuanceDigest ||
          !Array.isArray(history.events) || history.events.length !== revision) throw Error('status_binding_mismatch');
    };
    const current = status ? status.data as StoredHistory : null;
    if (status) check(current!,status.rev);
    const rev = status?.rev ?? -1;
    // A stale writer can never overwrite another change, including a withdrawal
    // accepted just after the caller's entitlement check.
    async function commit(next: StoredHistory): Promise<'written' | 'conflict'> {
      check(next,rev + 1);
      if (current && credentialDigestOf(current) !== credentialDigestOf({ ...next, events:next.events.slice(0,-1) }))
        throw Error('status_history_rewrite');
      try {
        await vault.writeGuarded(address, resource, next, {
          expectRev:rev, guard:{resource:issued,rev:record!.rev},
        });
        return 'written';
      } catch (e) {
        if (e instanceof VaultRevConflictError) return 'conflict';
        throw e;
      }
    }
    return { history:current, issuanceDigest, commit };
  }

  // Feed only into restoreCredentialStatusSlots with the independently verified
  // current commitment. Enumeration alone cannot detect a missing record.
  async function histories() {
    const rows = await vault.livePrefix(address,prefix);
    return eachInOrder(rows, async (row): Promise<StoredHistory> => {
      if (!row.resource.startsWith(prefix)) throw Error('invalid_status_inventory');
      const { history } = await load(row.resource.slice(prefix.length) as Hex32);
      if (!history) throw Error('incomplete_status_inventory');
      return history;
    });
  }
  return { load, histories };
}
