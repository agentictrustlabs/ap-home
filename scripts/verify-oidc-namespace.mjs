// D-P0-1. Verify the retained mixed-format namespace as data. Nothing here
// derives an account, upgrades a historical binding or authorizes a login.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { address, hash, inspect, readPrivate } from './verify-oidc-recovery.mjs';

function requireEvidence(ok) {
  if (!ok) throw new Error('Incomplete or inconsistent retained namespace.');
}

const parse = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const count = n => Number.isSafeInteger(n) && n >= 0;
const subject = key => key.slice(-64);

function pairs(rows) {
  requireEvidence(Array.isArray(rows));
  const table = new Map();
  for (const row of rows) {
    requireEvidence(Array.isArray(row) && row.length === 2 && typeof row[0] === 'string'
      && !table.has(row[0]) && address(row[1]));
    table.set(row[0], row[1].toLowerCase());
  }
  return table;
}

export function sameTable(expected, actual) {
  requireEvidence(expected.size === actual.size);
  for (const [key, account] of expected) requireEvidence(actual.get(key) === account);
}

// The historical keys carry less scope. Never rewrite them to include a factory,
// deduplicate across their generations, or infer a current address from one.
export function inspectNamespace(bytes, pins) {
  const { chainId, factory, count: activeCount, chainOnly, unscoped, namespaceSha256 } = pins;
  requireEvidence(Number.isSafeInteger(chainId) && chainId > 0 && address(factory)
    && count(activeCount) && activeCount > 0 && count(chainOnly) && count(unscoped)
    && digest(namespaceSha256) && hash(bytes) === namespaceSha256);
  const all = pairs(parse(bytes));
  const active = new Map(), legacy = new Map(), historical = new Map();
  const byAccount = new Map();
  for (const [key, account] of all) {
    const parts = key.split(':');
    const id = parts.pop();
    requireEvidence(parts.shift() === 'oidc-sa' && digest(id));
    if (parts.length === 0) historical.set(key, account);
    else {
      requireEvidence(parts[0] === String(chainId));
      if (parts.length === 1) legacy.set(key, account);
      else {
        requireEvidence(parts.length === 2 && parts[1] === factory.toLowerCase());
        active.set(key, account);
      }
    }
    // Older formats can repeat the same pair. Different subjects sharing
    // an account need separate operator review.
    requireEvidence(!byAccount.has(account) || byAccount.get(account) === id);
    byAccount.set(account, id);
  }
  requireEvidence(active.size === activeCount && legacy.size === chainOnly && historical.size === unscoped);
  return { all, active, legacy, historical };
}

const files = [
  'all-bindings.json', 'active/baseline.json', 'active/restored.json',
  'legacy-chain-current/baseline.json', 'legacy-chain-current/restored.json',
  'legacy-unscoped/baseline.json', 'legacy-unscoped/restored.json',
  'local-restore.sqlite', 'summary.json',
];

async function checkSqlite(path, expected, sha256) {
  const { DatabaseSync } = await import('node:sqlite');
  // Only a closed, checkpointed database. Do not open a live WAL or replay
  // a journal. Validate the private file and its bytes before SQLite opens it.
  const bytes = readPrivate(path);
  requireEvidence(hash(bytes) === sha256 && bytes[18] === 1 && bytes[19] === 1);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    requireEvidence(!lstatSync(path + suffix, { throwIfNoEntry: false }));
  }
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table','view')").all();
    requireEvidence(tables.length === 1 && tables[0].name === 'subject_sa_map');
    const columns = db.prepare('PRAGMA table_info(subject_sa_map)').all();
    requireEvidence(columns.length === 2 && columns[0].name === 'binding_name' && columns[1].name === 'account');
    const integrity = db.prepare('PRAGMA integrity_check').all();
    requireEvidence(integrity.length === 1 && integrity[0].integrity_check === 'ok');
    const restored = db.prepare('SELECT binding_name, account FROM subject_sa_map').all();
    sameTable(expected, pairs(restored.map(row => [row.binding_name, row.account])));
  } finally { db.close(); }
  requireEvidence(hash(readPrivate(path)) === sha256);
}

export async function verifySnapshot(directory, pins) {
  const { estate, checksumsSha256 } = pins;
  requireEvidence(typeof estate === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(estate));
  const indexBytes = readPrivate(join(directory, 'checksums.json'));
  requireEvidence(digest(checksumsSha256) && hash(indexBytes) === checksumsSha256);
  const sums = parse(indexBytes);
  requireEvidence(Object.keys(sums).length === files.length && files.every(k => Object.hasOwn(sums, k) && digest(sums[k])));
  // Resolve a fixed list of paths, never file names taken from evidence.
  function retained(name) {
    const bytes = readPrivate(join(directory, name));
    requireEvidence(hash(bytes) === sums[name]);
    return bytes;
  }
  const { all, active, legacy, historical } = inspectNamespace(retained('all-bindings.json'), {
    ...pins, namespaceSha256: sums['all-bindings.json'],
  });
  const baseline = inspect(retained('active/baseline.json'), 'baseline', pins);
  const restored = inspect(retained('active/restored.json'), 'restored', pins);
  requireEvidence(restored.capturedAt >= baseline.capturedAt);
  sameTable(active, baseline.bindings);
  sameTable(active, restored.bindings);
  for (const kind of ['baseline', 'restored']) {
    sameTable(legacy, pairs(parse(retained('legacy-chain-current/' + kind + '.json'))));
    sameTable(historical, pairs(parse(retained('legacy-unscoped/' + kind + '.json'))));
  }
  const summary = parse(retained('summary.json'));
  requireEvidence(summary.estate === estate && summary.capturedAt === baseline.capturedAt && summary.total === all.size);
  await checkSqlite(join(directory, 'local-restore.sqlite'), all, sums['local-restore.sqlite']);

  const activeSubjects = new Map([...active].map(([key, account]) => [subject(key), account]));
  const past = new Set(), overlaps = new Set(), differing = new Set();
  for (const [key, account] of [...legacy, ...historical]) {
    const id = subject(key);
    past.add(id);
    if (activeSubjects.has(id)) {
      overlaps.add(id);
      if (activeSubjects.get(id) !== account) differing.add(id);
    }
  }
  const population = {
    total: all.size, active: active.size, chainOnly: legacy.size, unscoped: historical.size,
    subjectDigests: new Set([...all.keys()].map(subject)).size,
    accountCount: new Set(all.values()).size, historicalDigests: past.size,
    historicalWithoutActive: past.size - overlaps.size, activeWithoutHistorical: active.size - overlaps.size,
  };
  for (const key of ['subjectDigests', 'accountCount', 'historicalDigests', 'historicalWithoutActive', 'activeWithoutHistorical']) {
    requireEvidence(summary[key] === population[key]);
  }
  return { check: 'offline-oidc-namespace-retention', ...population, sharedSubjects: overlaps.size,
    sharedWithDifferentAccount: differing.size, currentFactoryTableMatched: true, historicalTablesMatched: true,
    sqliteTableMatched: true, independentDerivationVerified: false, accountAccessVerified: false,
    fullRecoveryVerified: false, authorizedToWrite: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [estate, chain, factory, active, chainOnly, unscoped, checksumsSha256, directory, ...rest] = process.argv.slice(2);
    requireEvidence(directory && !rest.length && [chain, active, chainOnly, unscoped].every(n => /^(0|[1-9][0-9]*)$/.test(n)));
    const report = await verifySnapshot(directory, { estate, chainId: Number(chain), factory, count: Number(active),
      chainOnly: Number(chainOnly), unscoped: Number(unscoped), checksumsSha256 });
    console.log(JSON.stringify(report));
  } catch {
    console.error('Retained namespace verification failed. Keep recovery on hold.');
    process.exitCode = 1;
  }
}
