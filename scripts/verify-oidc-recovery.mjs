// D-P0-1. Compare independently collected evidence. Never access a custody root,
// an identity provider, a Worker or a factory from this offline verifier.
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

class InvalidEvidence extends Error {}
function check(ok, message) {
  if (!ok) throw new InvalidEvidence(message);
}
export const address = value => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0{40}$/.test(value);
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fields = ['version', 'kind', 'estate', 'chainId', 'factory', 'capturedAt', 'bindings'];

export function inspect(bytes, kind, expected) {
  let record;
  try { record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new InvalidEvidence('Inventory must be valid UTF-8 JSON.'); }
  check(record && typeof record === 'object' && Object.keys(record).length === fields.length
    && fields.every(k => Object.hasOwn(record, k)) && record.version === 1 && record.kind === kind,
  'Unexpected inventory format or source role.');
  check(record.estate === expected.estate && record.chainId === expected.chainId
    && address(record.factory) && record.factory.toLowerCase() === expected.factory.toLowerCase(),
  'Inventory estate, chain or factory disagrees with deployment pins.');
  const time = typeof record.capturedAt === 'string' ? Date.parse(record.capturedAt) : NaN;
  check(Number.isFinite(time) && new Date(time).toISOString() === record.capturedAt && time <= Date.now(),
    'Invalid or future capture time.');
  check(Array.isArray(record.bindings) && record.bindings.length === expected.count,
    'Inventory differs from the independently reconciled subject count.');
  const prefix = 'oidc-sa:' + expected.chainId + ':' + expected.factory.toLowerCase() + ':';
  const bindings = new Map();
  for (const pair of record.bindings) {
    check(Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && pair[0].startsWith(prefix)
      && /^[0-9a-f]{64}$/.test(pair[0].slice(prefix.length)) && address(pair[1]), 'Invalid subject mapping or scope.');
    check(!bindings.has(pair[0]), 'Duplicate subject mapping.');
    bindings.set(pair[0], pair[1].toLowerCase());
  }
  check(new Set(bindings.values()).size === bindings.size, 'Account repeated within a factory inventory.');
  return { bindings, capturedAt: record.capturedAt, sha256: hash(bytes) };
}

export function compareRecovery(expected, baseline, restored, rederived) {
  check(typeof expected.estate === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(expected.estate)
    && Number.isSafeInteger(expected.chainId) && expected.chainId > 0 && address(expected.factory)
    && Number.isSafeInteger(expected.count) && expected.count > 0 && /^[a-f0-9]{64}$/.test(expected.sha256),
  'Require a named estate, chain, factory, positive independent count and baseline SHA-256.');
  check(hash(baseline) === expected.sha256, 'Baseline differs from its independently retained digest.');
  const original = inspect(baseline, 'baseline', expected);
  const summary = ({ capturedAt, sha256 }) => ({ capturedAt, sha256 });
  const result = { scope: 'current-factory-only', count: expected.count, baseline: summary(original),
    historyChecked: false, independentDerivationVerified: false, accountAccessVerified: false,
    fullRecoveryVerified: false, authorizedToWrite: false };
  for (const [kind, bytes] of [['restored', restored], ['rederived', rederived]]) {
    const observed = inspect(bytes, kind, expected);
    check(observed.capturedAt >= original.capturedAt, 'Observation predates the baseline.');
    for (const [key, account] of original.bindings) {
      check(observed.bindings.get(key) === account, kind === 'restored'
        ? 'Restored identity map disagrees with baseline.' : 'Independently derived identities disagree with baseline.');
    }
    result[kind] = summary(observed);
  }
  return result;
}

export function readPrivate(file) {
  const directory = dirname(file);
  const ownerOnly = s => s.uid === process.getuid?.() && !(s.mode & 0o077);
  const parent = lstatSync(directory);
  check(parent.isDirectory() && ownerOnly(parent), 'Use an owner-only recovery directory.');
  for (let dir = realpathSync(directory); ; dir = dirname(dir)) {
    check(!existsSync(join(dir, '.git')), 'Keep recovery evidence outside source checkouts.');
    if (dir === dirname(dir)) break;
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    check(st.isFile() && st.nlink === 1 && ownerOnly(st) && !(st.mode & 0o100), 'Use owner-only regular recovery files.');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [estate, chain, factory, count, sha256, ...files] = process.argv.slice(2);
    check(files.length === 3 && /^[1-9][0-9]*$/.test(chain) && /^[1-9][0-9]*$/.test(count),
      'Usage: node scripts/verify-oidc-recovery.mjs ESTATE CHAIN_ID FACTORY COUNT SHA256 BASELINE RESTORED REDERIVED');
    const expected = { estate, chainId: Number(chain), factory, count: Number(count), sha256 };
    const report = compareRecovery(expected, ...files.map(readPrivate));
    console.log(JSON.stringify({ check: 'offline-oidc-inventory-agreement', ...report }));
  } catch (error) {
    console.error(error instanceof InvalidEvidence ? error.message : 'Cannot read private recovery evidence.');
    process.exitCode = 1;
  }
}
