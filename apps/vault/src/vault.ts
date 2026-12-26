// demo-mcp's encrypted Vault adapter (spec 277 Phase 2; per-person keying spec 278 P4).
//
// Implements the `@agenticprimitives/vault` `Vault` interface with envelope
// encryption: payloads are AES-256-GCM sealed (sealEnvelope) under a per-object
// DEK wrapped by the OWNER's KEK (the injected `wrapper`), and stored in the D1
// `vault_objects` table (base64 ciphertext + wrapped DEK + crypto metadata).
// No plaintext PII at rest. The PII/org seeds are materialized + sealed on
// first read (the legacy plaintext person_pii/org_sensitive/vault_records tables
// were dropped in migration 0006). The tool handlers call vault.read/write only.
//
// Crypto backend: the wrapper is built per-person by `resolvePersonVault`
// (src/vault-key.ts → `selectVaultKeyProvider`), which resolves the owner's
// `VaultKeyBinding` and wields that person's GCP Cloud KMS KEK. There is NO
// global key (VKB-D1) — no binding ⇒ fail-closed (`vault_key_unauthorized`).
// This adapter never selects a backend; it just seals/opens under the wrapper
// it is handed (see the per-person construction note at `createDemoVault`).

import type { Vault, VaultObject, VaultReadRequest, VaultWriteRequest,
  VaultQueryRequest, VaultRef, VaultClassification, DekWrapper } from '@agenticprimitives/vault';
import { sealEnvelope, openEnvelope, projectFields } from '@agenticprimitives/vault';
import {
  type Profile,
  buildSeedProfile,
  getVaultObjectRow,
  putVaultObjectRow,
  removeVaultObjectRow,
  tombstoneVaultObjectRow,
  listVaultObjectRows,
  queryVaultObjectRows,
  getVaultObjectRowAny,
  putVaultObjectRowGuarded,
  liveVaultResources,
  liveVaultResourcesWithPrefix,
  vaultObjectPage,
  revToken,
  type VaultObjectRow,
} from './db.js';

export const RESOURCE_PROFILE = 'profile';
export const RESOURCE_PERSON_PII = 'person-pii';
export const RESOURCE_ORG_SENSITIVE = 'org-sensitive';
/** Generic per-agent vault records are addressed as `vault:<recordType>`. */
export const VAULT_RECORD_PREFIX = 'vault:';

const CLASSIFICATION: Record<string, VaultClassification> = {
  [RESOURCE_PROFILE]: 'pii.low',
  [RESOURCE_PERSON_PII]: 'pii.sensitive',
  [RESOURCE_ORG_SENSITIVE]: 'regulated.high',
};
const DEFAULT_CLASSIFICATION: VaultClassification = 'internal';

export function classificationFor(resource: string): VaultClassification {
  return CLASSIFICATION[resource] ?? DEFAULT_CLASSIFICATION;
}

function b64encode(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}
function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// spec 278 P4 — there is NO `demoVault(env)` global anymore. A single global
// DEK-wrapping key that decrypts every owner is exactly what VKB-D1 forbids. The
// Vault is built per-person from that person's KEK via `resolvePersonVault`
// (src/vault-key.ts), which calls `createDemoVault(db, perPersonWrapper)` below.

/** A record as stored, for the paged Library index: decrypted, never assembled; `rev` is `revToken` (-2 deleted). */
export interface StoredVaultRecord { data: unknown; rev: number; deleted: boolean }
/** A record fetched and not opened: `open` decrypts it with the same checks `readStored` makes. */
export interface SealedVaultRecord { resource: string; open(): Promise<StoredVaultRecord> }
/** One page of a prefix read: each live record, with its companion when one was asked for. */
export interface VaultPage { rows: Array<SealedVaultRecord & { companion: SealedVaultRecord | null }>; next: string | null }
/** What the paged Library index needs of the store beyond the `Vault` interface: versions, and writes guarded by them. */
export interface CatalogVaultExt {
  readStored(owner: string, resource: string): Promise<StoredVaultRecord | null>;
  /** Seal and write only if `expectRev` / `guard` hold (one atomic statement); else VaultRevConflictError. */
  writeGuarded(owner: string, resource: string, data: unknown, cond: { expectRev?: number; guard?: { resource: string; rev: number }; requireLive?: readonly string[] }): Promise<void>;
  live(owner: string, resources: readonly string[]): Promise<Set<string>>;
  tombstone(owner: string, resource: string): Promise<void>;
  /** Remove the row for good (db.ts `removeVaultObjectRow`): derived, bounded records only. */
  remove(owner: string, resource: string): Promise<void>;
  /** The record's version (`revToken`) without opening it. */
  revOf(owner: string, resource: string): Promise<number>;
  /** Live resources starting with `prefix`, with when each was last written. */
  livePrefix(owner: string, prefix: string): Promise<Array<{ resource: string; updated_at: string }>>;
  /** The live records starting with `prefix`, still sealed, in one statement per page (db.ts `vaultObjectPage`). */
  page(owner: string, prefix: string, opts?: { companion?: string; after?: string }): Promise<VaultPage>;
}
export type DemoVault = Vault & CatalogVaultExt;

/** The encrypted adapter (wrapper injected — testable + KMS-swappable). */
export function createDemoVault(db: D1Database, wrapper: DekWrapper): DemoVault {
  async function sealRow(owner: string, resource: string, classification: VaultClassification, data: unknown) {
    const sealed = await sealEnvelope({ owner, resource, classification, data, wrapper });
    return {
      owner_address: owner,
      resource,
      classification,
      ciphertext_b64: b64encode(sealed.ciphertext),
      wrapped_dek_b64: b64encode(sealed.wrappedDek),
      crypto_meta: JSON.stringify(sealed.envelope.crypto),
    };
  }
  async function seal(owner: string, resource: string, classification: VaultClassification, data: unknown): Promise<void> {
    await putVaultObjectRow(db, await sealRow(owner, resource, classification, data));
  }
  async function open(row: VaultObjectRow): Promise<unknown> {
    return openEnvelope<unknown>({
      envelope: { owner: row.owner_address, resource: row.resource, classification: row.classification as VaultClassification, crypto: JSON.parse(row.crypto_meta) },
      ciphertext: b64decode(row.ciphertext_b64),
      wrappedDek: b64decode(row.wrapped_dek_b64),
      wrapper,
    });
  }

  const stored = async (row: VaultObjectRow): Promise<StoredVaultRecord> =>
    row.deleted_at ? { data: null, rev: revToken(row), deleted: true } : { data: await open(row), rev: revToken(row), deleted: false };
  const sealed = (row: VaultObjectRow): SealedVaultRecord => ({ resource: row.resource, open: () => stored(row) });

  return {
    async readStored(owner: string, resource: string): Promise<StoredVaultRecord | null> {
      const row = await getVaultObjectRowAny(db, owner, resource);
      return row ? stored(row) : null;
    },
    async page(owner: string, prefix: string, opts: { companion?: string; after?: string } = {}): Promise<VaultPage> {
      const { rows, next } = await vaultObjectPage(db, owner, prefix, opts);
      return { rows: rows.map(({ row, companion }) => ({ ...sealed(row), companion: companion && sealed(companion) })), next };
    },
    async writeGuarded(owner: string, resource: string, data: unknown, cond: { expectRev?: number; guard?: { resource: string; rev: number }; requireLive?: readonly string[] }): Promise<void> {
      await putVaultObjectRowGuarded(db, await sealRow(owner, resource, classificationFor(resource), data), cond);
    },
    async live(owner: string, resources: readonly string[]): Promise<Set<string>> {
      return liveVaultResources(db, owner, resources);
    },
    async remove(owner: string, resource: string): Promise<void> {
      await removeVaultObjectRow(db, owner, resource);
    },
    async tombstone(owner: string, resource: string): Promise<void> {
      await tombstoneVaultObjectRow(db, owner, resource);
    },
    async revOf(owner: string, resource: string): Promise<number> {
      return revToken(await getVaultObjectRowAny(db, owner, resource));
    },
    async livePrefix(owner: string, prefix: string): Promise<Array<{ resource: string; updated_at: string }>> {
      return liveVaultResourcesWithPrefix(db, owner, prefix);
    },
    async read<T = unknown>(req: VaultReadRequest): Promise<VaultObject<T> | null> {
      const owner = req.owner;
      const row = await getVaultObjectRow(db, owner, req.resource);
      if (row) {
        const data = await openEnvelope<T>({
          envelope: {
            owner: row.owner_address,
            resource: row.resource,
            classification: row.classification as VaultClassification,
            crypto: JSON.parse(row.crypto_meta),
          },
          ciphertext: b64decode(row.ciphertext_b64),
          wrappedDek: b64decode(row.wrapped_dek_b64),
          wrapper,
        });
        return {
          owner: row.owner_address,
          resource: row.resource,
          classification: row.classification as VaultClassification,
          data: projectFields(data, req.fields) as T,
          updatedAt: row.updated_at,
        };
      }

      // Absent → seed-on-read for the typed PROFILE only (sealed fresh). A person's PII and an organization's sensitive
      // record are never invented by a read: a read runs under read authority, and sealing a record there would create
      // the owner's sensitive data from a caller's question (audit P1-6). Absent is answered as absent.
      let seed: Profile | null = null;
      if (req.resource === RESOURCE_PROFILE) seed = buildSeedProfile(owner);
      if (seed === null) return null; // PII, org-sensitive and generic vault:<type> have no seed

      const classification = classificationFor(req.resource);
      await seal(owner, req.resource, classification, seed);
      return {
        owner: owner.toLowerCase(),
        resource: req.resource,
        classification,
        data: projectFields(seed, req.fields) as T,
        updatedAt: new Date().toISOString(),
      };
    },

    async write<T = unknown>(req: VaultWriteRequest<T>): Promise<void> {
      if (req.data === null) {
        await tombstoneVaultObjectRow(db, req.owner, req.resource);
        return;
      }
      await seal(req.owner, req.resource, req.classification ?? classificationFor(req.resource), req.data);
    },

    /**
     * Spec 356 §2.3 — the selector is evaluated in D1, and only matching rows are opened.
     *
     * No seed-on-read here, unlike `read`: seeding invents a record because a caller named one, and a
     * QUERY names a shape rather than a record. Answering "you have 1 profile" to someone who has none,
     * by creating it, would make the count a side effect of asking.
     */
    async query<T = unknown>(req: VaultQueryRequest): Promise<VaultObject<T>[]> {
      const rows = await queryVaultObjectRows(db, req.owner, req.select, req.limit);
      const out: VaultObject<T>[] = [];
      for (const row of rows) {
        const data = await openEnvelope<T>({
          envelope: {
            owner: row.owner_address,
            resource: row.resource,
            classification: row.classification as VaultClassification,
            crypto: JSON.parse(row.crypto_meta),
          },
          ciphertext: b64decode(row.ciphertext_b64),
          wrappedDek: b64decode(row.wrapped_dek_b64),
          wrapper,
        });
        out.push({
          owner: row.owner_address,
          resource: row.resource,
          classification: row.classification as VaultClassification,
          data: projectFields(data, req.fields) as T,
          updatedAt: row.updated_at,
        });
      }
      return out;
    },

    async list(owner: string): Promise<VaultRef[]> {
      const rows = await listVaultObjectRows(db, owner);
      return rows.map((r) => ({
        resource: r.resource,
        classification: r.classification as VaultClassification,
        updatedAt: r.updated_at,
      }));
    },
  };
}
