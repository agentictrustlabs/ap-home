// D-P1-3. Offline checks for a single read-only recovery inventory. No network,
// database client, signing key, signature verification or restore operation.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const fields = {
  bindings: 'owner_address server_id vault_id kms_key_ref allowed_resources classification_ceiling ops expires_at authorization_json authorization_hash authorization_digest created_at updated_at revoked_at',
  revocations: 'auth_digest owner_address server_id revoked_at',
  nonces: 'nonce owner_address used_at',
};
const tables = { bindings: 'vault_key_bindings', revocations: 'vault_key_revocations', nonces: 'vault_key_revoke_nonces' };
class InventoryError extends Error {}
function requireValid(condition, reason) {
  if (!condition) throw new InventoryError(reason);
}
function estateName(value) {
  requireValid(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value), 'Expected a named estate.');
  return value;
}

// ONE statement keeps each count and each row in the same SQLite snapshot.
// Explicit columns exclude unrelated tables and any future unreviewed fields.
export function inventoryQuery(estate) {
  const kinds = Object.keys(fields);
  const counts = kinds.map(kind => "'" + kind + "', (SELECT COUNT(*) FROM " + tables[kind] + ')');
  const first = "SELECT 'inventory' AS kind, json_object('version', 1, 'estate', '" + estateName(estate) +
    "', 'captured_at', CURRENT_TIMESTAMP, " + counts.join(', ') + ') AS payload';
  const rows = kinds.map(kind => {
    const columns = fields[kind].split(' ').map(column => "'" + column + "', " + column);
    return "SELECT '" + kind + "', json_object(" + columns.join(', ') + ') FROM ' + tables[kind];
  });
  return [first, ...rows].join(' UNION ALL ') + ';';
}

function exactFields(value, names) {
  const expected = names.split(' ');
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}
function text(value) { return typeof value === 'string' && value.trim().length > 0; }
function date(value) { return text(value) && /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d/.test(value) && Number.isFinite(Date.parse(value)); }
function address(value) { return text(value) && /^0x[a-f0-9]{40}$/i.test(value); }
function digest(value) { return text(value) && /^0x[a-f0-9]{64}$/.test(value); }
function parse(value) {
  try { return JSON.parse(value); } catch { throw new InventoryError('Invalid JSON in recovery inventory.'); }
}
function checkBinding(row) {
  requireValid(text(row.vault_id) && text(row.kms_key_ref) && text(row.classification_ceiling)
    && date(row.expires_at) && date(row.created_at) && date(row.updated_at)
    && (row.revoked_at === null || date(row.revoked_at))
    && (row.authorization_digest === null || digest(row.authorization_digest))
    && text(row.authorization_hash) && /^sha256:[a-f0-9]{64}$/.test(row.authorization_hash),
  'Invalid binding metadata.');
  const resources = parse(row.allowed_resources);
  const ops = parse(row.ops);
  requireValid(Array.isArray(resources) && resources.length > 0 && resources.every(text)
    && Array.isArray(ops) && ops.length > 0 && ops.every(op => op === 'read' || op === 'write'),
  'Invalid binding scope.');
  const auth = parse(row.authorization_json);
  requireValid(address(auth?.delegator) && auth.delegator.toLowerCase() === row.owner_address.toLowerCase()
    && address(auth.delegate) && digest(auth.authority) && text(auth.salt) && /^\d+$/.test(auth.salt)
    && Array.isArray(auth.caveats) && auth.caveats.length > 0
    && auth.caveats.every(c => address(c?.enforcer) && text(c.terms))
    && text(auth.signature) && /^0x(?:[0-9a-fA-F]{2})+$/.test(auth.signature),
  'Missing or inconsistent authorization envelope.');
}

export function inspectInventory(bytes, estate) {
  const envelope = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  requireValid(Array.isArray(envelope) && envelope.length === 1 && envelope[0]?.success === true
    && Array.isArray(envelope[0].results), 'Expected one successful query.');
  const sets = { bindings: new Map(), revocations: new Map(), nonces: new Map() };
  let summary;
  for (const result of envelope[0].results) {
    requireValid(exactFields(result, 'kind payload') && text(result.payload), 'Invalid inventory result.');
    const { kind } = result;
    const row = parse(result.payload);
    if (kind === 'inventory') {
      requireValid(!summary && exactFields(row, 'version estate captured_at bindings revocations nonces')
        && row.version === 1 && row.estate === estateName(estate) && date(row.captured_at),
      'Invalid inventory header or wrong estate.');
      summary = row;
      continue;
    }
    requireValid(text(kind) && Object.hasOwn(fields, kind) && exactFields(row, fields[kind])
      && Object.values(row).every(v => v === null || typeof v === 'string')
      && address(row.owner_address), 'Incomplete recovery record.');
    if (kind !== 'nonces') requireValid(text(row.server_id), 'Missing server identifier.');
    let id;
    if (kind === 'bindings') {
      checkBinding(row);
      id = JSON.stringify([row.owner_address.toLowerCase(), row.server_id]);
    } else if (kind === 'revocations') {
      requireValid(digest(row.auth_digest) && date(row.revoked_at), 'Invalid revocation record.');
      id = row.auth_digest;
    } else {
      requireValid(text(row.nonce) && /^[0-9A-Za-z_-]{16,128}$/.test(row.nonce) && date(row.used_at), 'Invalid nonce record.');
      id = row.nonce;
    }
    requireValid(!sets[kind].has(id), 'Duplicate recovery record.');
    sets[kind].set(id, row);
  }
  requireValid(summary && sets.bindings.size > 0 && Object.keys(sets).every(kind => summary[kind] === sets[kind].size),
    'Empty or incomplete recovery inventory.');
  let legacy = 0;
  for (const row of sets.bindings.values()) {
    if (row.authorization_digest === null) { legacy++; continue; }
    const revoked = sets.revocations.get(row.authorization_digest);
    requireValid(revoked ? revoked.owner_address.toLowerCase() === row.owner_address.toLowerCase()
      && revoked.server_id === row.server_id && row.revoked_at !== null : row.revoked_at === null,
    'Binding and revocation disagree. Reconcile before use.');
  }
  return { bindings: summary.bindings, revocations: summary.revocations, nonces: summary.nonces, legacy };
}

function privatePath(path, directory = false) {
  const stat = lstatSync(path);
  requireValid(stat.uid === process.getuid?.() && !(stat.mode & 0o077)
    && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1), 'Use an owner-only local directory and regular files.');
  for (let dir = realpathSync(directory ? path : dirname(path)); ; dir = dirname(dir)) {
    requireValid(!existsSync(join(dir, '.git')), 'Keep private inventories outside source checkouts.');
    if (dir === dirname(dir)) break;
  }
}

// A recovery drill accepts only a private snapshot and a separately supplied
// digest. The adjacent checksum alone cannot authenticate an earlier snapshot.
export function readPinnedInventory(file, expected) {
  requireValid(typeof expected === 'string' && /^[a-f0-9]{64}$/.test(expected), 'Expected a snapshot SHA-256.');
  privatePath(dirname(file), true);
  privatePath(file);
  privatePath(file + '.sha256');
  const bytes = readFileSync(file);
  requireValid(readFileSync(file + '.sha256', 'utf8') === expected + '\n'
    && createHash('sha256').update(bytes).digest('hex') === expected, 'Inventory checksum mismatch.');
  return bytes;
}

function main([file, estate, mode, ...extra]) {
  requireValid(file && estate && extra.length === 0 && (file === '--query' || mode === undefined || mode === '--record-checksum'),
    'Usage: node scripts/verify-vault-key-bindings.mjs FILE ESTATE');
  if (file === '--query') {
    requireValid(mode, 'Specify a private destination.');
    privatePath(mode, true);
    return process.stdout.write(inventoryQuery(estate));
  }
  privatePath(dirname(file), true);
  privatePath(file);
  const bytes = readFileSync(file);
  const sum = createHash('sha256').update(bytes).digest('hex') + '\n';
  const sidecar = file + '.sha256';
  if (!mode) {
    privatePath(sidecar);
    requireValid(readFileSync(sidecar, 'utf8') === sum, 'Inventory checksum mismatch.');
  }
  const counts = inspectInventory(bytes, estate);
  if (mode) writeFileSync(sidecar, sum, { flag: 'wx', mode: 0o600 });
  console.log('Inventory checked. Bindings ' + counts.bindings + ', revocations ' + counts.revocations
    + ', spent nonces ' + counts.nonces + ', legacy bindings ' + counts.legacy + '.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (error) {
    console.error(error instanceof InventoryError ? error.message : 'Inventory check failed. Check local file format and permissions.');
    process.exitCode = 1;
  }
}
