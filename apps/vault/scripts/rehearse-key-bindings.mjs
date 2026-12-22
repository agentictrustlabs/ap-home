// Private, offline D-P1-3 drill. No live database handle or key material.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { hashDelegation } from '@agenticprimitives/delegation';
import { canonicalize, sha256Hex } from '@agenticprimitives/key-authorization';
import { inspectInventory, inventoryQuery, readPinnedInventory } from '../../../scripts/verify-vault-key-bindings.mjs';

const tables = {
  bindings: 'vault_key_bindings',
  revocations: 'vault_key_revocations',
  nonces: 'vault_key_revoke_nonces',
};
const rows = results => results.filter(r => r.kind !== 'inventory');
const compareRows = results => rows(results).map(({ kind, payload }) => {
  const entries = Object.entries(JSON.parse(payload)).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([kind, entries]);
}).sort();

// A successful result establishes byte preservation of field values. It
// neither validates a signer's authority nor grants access to any vault.
export async function rehearse(bytes, estate, chainId, manager) {
  if (!Number.isSafeInteger(chainId) || chainId < 1 || chainId === 84532
      || typeof manager !== 'string' || !/^0x(?!0{40}$)[0-9a-fA-F]{40}$/.test(manager)) {
    throw new Error('Invalid deployment context');
  }
  const counts = inspectInventory(bytes, estate);
  const original = JSON.parse(bytes.toString('utf8'))[0].results;
  const db = new DatabaseSync(':memory:', { allowExtension: false });
  try {
    db.exec('PRAGMA temp_store=MEMORY');
    for (const migration of ['0008_vault_key_bindings.sql', '0016_vault_key_revocations.sql']) {
      db.exec(readFileSync(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
    }
    const insert = new Map();
    for (const [kind, name] of Object.entries(tables)) {
      // Only migration column names enter SQL. Inventory values use parameters.
      const keys = db.prepare('PRAGMA table_info(' + name + ')').all().map(column => column.name);
      const stmt = db.prepare('INSERT INTO ' + name + ' (' + keys.join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')');
      insert.set(kind, data => stmt.run(...keys.map(key => data[key])));
    }
    db.exec('BEGIN');
    for (const { kind, payload } of rows(original)) {
      const row = JSON.parse(payload);
      if (kind === 'bindings') {
        const wire = JSON.parse(row.authorization_json);
        if (await sha256Hex(canonicalize(wire)) !== row.authorization_hash) {
          throw new Error('Authorization wire hash mismatch');
        }
        if (row.authorization_digest !== null) {
          const digest = hashDelegation({ ...wire, salt: BigInt(wire.salt) }, chainId, manager);
          if (digest !== row.authorization_digest) throw new Error('Deployment or digest mismatch');
        }
      }
      insert.get(kind)(row);
    }
    db.exec('COMMIT');
    const restored = db.prepare(inventoryQuery(estate)).all();
    inspectInventory(Buffer.from(JSON.stringify([{ success: true, results: restored }])), estate);
    const before = compareRows(original), after = compareRows(restored);
    if (before.length !== after.length || before.some((row, i) => row !== after[i])) {
      throw new Error('Restored fields disagree');
    }
    return {
      ...counts, wireHashesChecked: counts.bindings,
      deploymentDigestsChecked: counts.bindings - counts.legacy,
      restoredInMemory: true, signingAccessVerified: false, decryptionVerified: false,
    };
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [file, estate, pin, chain, manager, ...extra] = process.argv.slice(2);
    if (extra.length || !/^[1-9][0-9]*$/.test(chain)) throw new Error();
    const result = await rehearse(readPinnedInventory(file, pin), estate, Number(chain), manager);
    console.log(JSON.stringify(result));
  } catch {
    console.error('Offline rehearsal failed. Check private files, deployment context, authorizations and recovery evidence.');
    process.exitCode = 1;
  }
}
