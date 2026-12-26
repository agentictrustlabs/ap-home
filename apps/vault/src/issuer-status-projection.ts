// Spec 462 §6. Only the vault may open issuance records and replay private
// histories. The publisher receives an authenticated head and list slots.
import { validIssuerInventory } from '@ap-home/shared/estate-issuer';
import { credentialStatusHead, MIN_STATUS_LIST_ENTRIES, type CredentialStatusValue, type Hex32 } from '@agenticprimitives/verifiable-credentials';
import { eachInOrder, issuerStatusResources, issuerStatusStore, STATUS_RECORD_PREFIX } from './credential-status-store.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';

const statusPrefix = VAULT_RECORD_PREFIX + STATUS_RECORD_PREFIX;
const maxHeadAgeMs = 5 * 60_000;
type Inventory = Awaited<ReturnType<ReturnType<typeof issuerStatusStore>['histories']>>;
type Projection = { list: string; index: number; status: CredentialStatusValue };
type Head = Readonly<{
  type: 'CredentialStatusHeadV1'; issuer: string; sequence: number; count: number; inventoryDigest: Hex32;
}>;
type PublishedHead = Readonly<{
  issuer: string; sequence: number; count: number; inventoryDigest: string; freshUntilMs: number;
}>;

export interface VaultStatusSourceOptions {
  vault: Pick<DemoVault, 'readStored' | 'livePrefix'>;
  owner: string;
  chainId: number;
  expectedLists: readonly string[];
  now(): number;
  /** Trusted finality reader, bound at startup. It verifies the independent
   * commitment against the latest finalized state and checks the durable
   * operation journal on every call, including after process restarts.
   * Neither request data nor a surviving cache supplies these verdicts. */
  readFinalizedHead(issuer: string): Promise<{
    head: Head; authenticated: boolean; finalized: boolean; pending: boolean;
    observedAtMs: number; freshUntilMs: number;
  } | null>;
  /** Recheck the projector's live mandate and vault entitlement, including
   * withdrawal. Prefix decisions cover publication of this exact inventory
   * only. Each underlying record also needs explicit read permission. */
  authorizeRead(input: {
    issuer: string; head: Head; phase: 'current' | 'enumerate' | 'read' | 'release'; resource: string;
  }): Promise<boolean>;
  /** Inject Core restoreCredentialStatusSlots inside the vault. It verifies
   * all transitions, bindings and the independent inventory commitment. */
  restoreSlots(head: Head, histories: readonly Inventory[number][]): readonly Projection[];
}

function matches(a: Head, b: PublishedHead | Head) {
  return a.issuer === b.issuer && a.sequence === b.sequence &&
    a.count === b.count && a.inventoryDigest === b.inventoryDigest;
}

// The two status formats can have different random indices. Both must
// represent the same credential, exactly once each, in the same state.
function project(histories: Inventory, lists: readonly string[], slots: readonly Projection[]) {
  const states = new Map<string, Map<number, CredentialStatusValue>>(lists.map(id => [id, new Map()]));
  const result: Projection[] = [];
  for (const { list, index, status } of slots) {
    const entries = states.get(list);
    if (!entries || entries.has(index) || !Number.isSafeInteger(index) || index < 0 || index >= MIN_STATUS_LIST_ENTRIES ||
        !['valid', 'revoked', 'suspended'].includes(status)) throw Error('invalid_status_projection');
    entries.set(index, status);
    result.push({ list, index, status });
  }
  if (result.length !== histories.length * lists.length) throw Error('incomplete_status_projection');
  for (const history of histories) {
    const pair = history.slots;
    if (!Array.isArray(pair) || pair.length !== lists.length) throw Error('invalid_status_pair');
    let previous: CredentialStatusValue | undefined;
    for (const list of lists) {
      const slot = pair.find(s => s.list === list);
      const entries = states.get(list)!;
      const state = slot && entries.get(slot.index);
      if (!state || (previous && previous !== state)) throw Error('invalid_status_pair');
      entries.delete(slot.index);
      previous = state;
    }
  }
  // The vault's iteration order groups slots by holder. Only release
  // independent per-list order so a reader cannot reconstruct those pairs.
  return result.sort((a, b) => a.list === b.list ? a.index - b.index : a.list < b.list ? -1 : 1);
}

export function createVaultStatusSource(options: VaultStatusSourceOptions) {
  const { vault, owner, chainId, now, authorizeRead, readFinalizedHead, restoreSlots } = options;
  const store = issuerStatusStore({
    readStored: (address, resource) => vault.readStored(address, resource),
    livePrefix: (address, prefix) => vault.livePrefix(address, prefix),
    async writeGuarded() { throw Error('status_projection_read_only'); },
  }, owner, chainId);
  const address = owner.toLowerCase();
  const issuer = 'eip155:' + chainId + ':' + address;
  const lists = [...options.expectedLists];
  if (lists.length !== 2 || new Set(lists).size !== lists.length ||
      lists.some(id => typeof id !== 'string' || !/^[A-Za-z0-9:_-]{1,256}$/.test(id)))
    throw Error('invalid_status_lists');

  // Additional in-process guard for racing observations. Durable finality
  // comes from the reader, never from this watermark.
  let highest: Head | undefined;
  let conflict = false;

  async function observe() {
    const evidence = await readFinalizedHead(issuer);
    if (!evidence || evidence.authenticated !== true || evidence.finalized !== true || evidence.pending !== false)
      throw Error('status_head_unavailable');
    const { observedAtMs, freshUntilMs } = evidence;
    const { type, issuer: subject, sequence, count, inventoryDigest } = evidence.head;
    const at = now();
    if (type !== 'CredentialStatusHeadV1' || subject !== issuer || !Number.isSafeInteger(sequence) || sequence < 1 ||
        !validIssuerInventory(evidence.head,credentialStatusHead) ||
        typeof inventoryDigest !== 'string' || !/^0x[0-9a-f]{64}$/.test(inventoryDigest) ||
        !Number.isSafeInteger(at) || !Number.isSafeInteger(observedAtMs) || observedAtMs < 0 || observedAtMs > at ||
        !Number.isSafeInteger(freshUntilMs) || freshUntilMs <= at || freshUntilMs - observedAtMs > maxHeadAgeMs)
      throw Error('status_head_unavailable');
    const head = Object.freeze({ type, issuer, sequence, count, inventoryDigest });
    if (!highest || sequence > highest.sequence) {
      highest = head;
      conflict = false;
    } else if (sequence === highest.sequence && !matches(head, highest)) {
      conflict = true;
    }
    if (conflict || !matches(head, highest)) throw Error('status_head_conflict');
    return { head, observedAtMs, freshUntilMs };
  }

  // A cache hit still requires a full replay inside the vault. Counts and
  // row names can survive a history rewrite or a same-size substitution.
  async function read(expected?: PublishedHead) {
    const { head, observedAtMs, freshUntilMs } = await observe();
    const until = Math.min(freshUntilMs, expected?.freshUntilMs ?? freshUntilMs);
    const active = () => {
      const at = now();
      return Number.isSafeInteger(at) && at >= observedAtMs && at < until &&
        !!highest && !conflict && matches(head, highest);
    };
    if (expected && (!matches(head, expected) || !Number.isSafeInteger(expected.freshUntilMs) || !active()))
      throw Error('status_head_changed');
    const requireAccess = async (phase: Parameters<typeof authorizeRead>[0]['phase'], resource = statusPrefix) => {
      if (await authorizeRead({ issuer, head, phase, resource }) !== true || !active())
        throw Error('status_read_denied');
    };
    await requireAccess('current');
    await requireAccess('enumerate');
    const rows = await vault.livePrefix(address, statusPrefix);
    if (rows.length !== head.count || new Set(rows.map(r => r.resource)).size !== rows.length)
      throw Error('incomplete_status_inventory');

    // Each record keeps its own two access checks before it is opened; records are read a few at a time.
    const histories: Inventory = await eachInOrder(rows, async (row) => {
      if (!row.resource.startsWith(statusPrefix)) throw Error('invalid_status_record');
      const digest = row.resource.slice(statusPrefix.length) as Hex32;
      const { resource, issued } = issuerStatusResources(digest);
      await requireAccess('read', issued);
      await requireAccess('read', resource);
      const { history } = await store.load(digest);
      if (!history) throw Error('missing_status_record');
      return history;
    });
    const slots = project(histories, lists, restoreSlots(head, histories));
    await requireAccess('release');
    const latest = await observe();
    if (!matches(head, latest.head) || !active()) throw Error('status_head_changed');
    return {
      current: { issuer, sequence: head.sequence, count: head.count, inventoryDigest: head.inventoryDigest,
        freshUntilMs: Math.min(until, latest.freshUntilMs) },
      slots,
    };
  }

  return {
    async current(): Promise<PublishedHead | null> {
      try {
        return (await read()).current;
      } catch {
        return null;
      }
    },
    async restore(requested: PublishedHead): Promise<readonly Projection[]> {
      try {
        return (await read({ ...requested })).slots;
      } catch {
        // Vault and replay errors may contain private record identifiers.
        throw Error('status_projection_unavailable');
      }
    },
  };
}
