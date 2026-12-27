// Spec 462 §6. Storage port for an issuer's already authorized status act.
// Keep this inside the entitlement boundary. No general set_vault_record access.
import { credentialDigestOf, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { VaultRevConflictError } from './db.js';
import { VAULT_RECORD_PREFIX, type DemoVault, type StoredVaultRecord, type VaultPage } from './vault.js';

export const STATUS_RECORD_PREFIX = 'credential.status:';
export const PUBLICATION_RECORD_PREFIX = 'credential.publication:';
export const reservedIssuerResource = (resource: string) =>
  [STATUS_RECORD_PREFIX, PUBLICATION_RECORD_PREFIX].some(key => resource.startsWith(VAULT_RECORD_PREFIX + key));
const prefix = VAULT_RECORD_PREFIX + STATUS_RECORD_PREFIX;
const issuedPrefix = VAULT_RECORD_PREFIX + 'credential.issued:';
const hash = (d: string) => /^0x[0-9a-f]{64}$/.test(d);
type Store = Pick<DemoVault, 'readStored' | 'writeGuarded' | 'page'>;

/** A write of this record is coming: its data key can be asked for now. A hint. It decides nothing and never throws. */
export interface KeyAhead { keyAhead?(owner: string, resource: string): void }

/** How many of an inventory's records are opened at once. */
export const INVENTORY_READS = 8;
/**
 * `run` over every item, at most `INVENTORY_READS` at a time, results in the items' order. The same reads and the
 * same checks as one after the other: the first failure is thrown, nothing more is started and no result is returned.
 */
export async function eachInOrder<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    try { for (let i = next++; i < items.length; i = next++) out[i] = await run(items[i]!); }
    catch (e) { next = items.length; throw e; }
  };
  await Promise.all(Array.from({ length: Math.min(INVENTORY_READS, items.length) }, worker));
  return out;
}

/** The most pages one prefix read takes: more than a full status list's entries would need. */
const MAX_PAGES = 300;
/**
 * Every live record under `under`, still sealed, one round trip per page (vault.ts `page`; 500 records). It replaces an
 * enumeration followed by a read per record: the database is far from the caller, so the trips were the cost and
 * they grew with every credential issued (spec 466 §2).
 */
export async function sealedRecords(vault: Pick<DemoVault, 'page'>, owner: string, under: string, companion?: string): Promise<VaultPage['rows']> {
  const out: VaultPage['rows'] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { rows, next } = await vault.page(owner, under, { ...(companion ? { companion } : {}), ...(after ? { after } : {}) });
    out.push(...rows);
    if (next === null) return out;
    after = next;
  }
  throw Error('vault_prefix_too_large');
}

export function issuerStatusResources(digest: Hex32) {
  if (!hash(digest)) throw Error('invalid_status_digest');
  return { resource: prefix + digest, issued: issuedPrefix + digest };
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

  /** The checks on one credential's two records, however they were read. */
  function bind(digest: Hex32, record: StoredVaultRecord | null, status: StoredVaultRecord | null) {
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
    return { current, issuanceDigest, check };
  }

  async function load(digest: Hex32) {
    const { resource, issued } = issuerStatusResources(digest);
    const [record, status] = await Promise.all([vault.readStored(address, issued), vault.readStored(address, resource)]);
    const { current, issuanceDigest, check } = bind(digest, record, status);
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

  // Every live history with its issuance record, fetched together and still sealed. `read` opens the two and makes
  // the checks `load` makes: neither deleted, the issuance record present and exact, the history bound to it, its
  // revision equal to the stored one. Decryption binds each row to its own owner and name.
  async function inventory() {
    return (await sealedRecords(vault, address, prefix, issuedPrefix)).map((row) => {
      if (!row.resource.startsWith(prefix)) throw Error('invalid_status_inventory');
      const digest = row.resource.slice(prefix.length) as Hex32;
      const { resource, issued } = issuerStatusResources(digest);
      if (row.companion && row.companion.resource !== issued) throw Error('invalid_status_inventory');
      return { resource, issued, async read(): Promise<StoredHistory> {
        const [record, status] = await Promise.all([row.companion?.open() ?? null, row.open()]);
        const { current } = bind(digest, record, status);
        if (!current) throw Error('incomplete_status_inventory');
        return current;
      } };
    });
  }
  // Feed only into restoreCredentialStatusSlots with the independently verified
  // current commitment. Enumeration alone cannot detect a missing record.
  const histories = async () => eachInOrder(await inventory(), (row) => row.read());
  return { load, inventory, histories };
}
