// D-P0-2. Reconcile restored AKCS inventory against the union of retained
// vault snapshots. Input is private metadata only. Never contact a provider.
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readPinnedInventory } from '../../../scripts/verify-vault-key-bindings.mjs';

function requireMatch(condition) {
  if (!condition) throw new Error('Incomplete or inconsistent AKCS recovery evidence.');
}
const label = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v) && !/^0+$/.test(v);
const parse = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
function validateEstate({ estate, chainId, server, tenant }) {
  requireMatch(label(estate) && label(server) && label(tenant)
    && Number.isSafeInteger(chainId) && chainId > 0 && chainId !== 84532);
}

// Run on a private, isolated restore. A LEFT JOIN preserves unbound owners
// as errors. Count all retained ciphertext, including soft-deleted rows.
// The allowlisted historical Google key path is the only excluded provider.
export function versionsQuery(scope) {
  validateEstate(scope);
  const { estate, chainId, tenant, server } = scope;
  return `WITH objects AS (
    SELECT owner_address AS owner, json_extract(crypto_meta, '$.dekKid') AS kid,
           json_extract(crypto_meta, '$.keyVersion') AS ver
    FROM vault_objects
  ), retained AS (
    SELECT owner, kid, ver FROM objects
    WHERE kid IS NULL OR kid NOT GLOB 'projects/*/locations/*/keyRings/*/cryptoKeys/*'
  )
  SELECT 'summary' AS kind, json_object('estate','${estate}','chainId',${chainId},
    'tenant','${tenant}','server','${server}','objects',(SELECT COUNT(*) FROM retained)) AS payload
  UNION ALL
  SELECT 'version', json_object('owner', o.owner, 'ref', b.kms_key_ref,
    'keyId', o.kid, 'version', o.ver, 'count', COUNT(*))
  FROM retained o LEFT JOIN vault_key_bindings b
    ON b.owner_address=o.owner AND b.server_id='${server}'
  GROUP BY o.owner, b.kms_key_ref, o.kid, o.ver;`;
}

function versionRef({ owner, ref, keyId, version }) {
  requireMatch(typeof owner === 'string' && /^0x(?!0{40}$)[a-f0-9]{40}$/.test(owner)
    && ref === 'akcs:vault-kek:' + owner
    && label(keyId) && keyId !== 'undefined' && keyId !== 'null'
    && typeof version === 'string' && /^[1-9][0-9]*$/.test(version) && Number.isSafeInteger(Number(version)));
  return JSON.stringify([owner, keyId, version]);
}

export function reconcileVersions(report, readSnapshot) {
  validateEstate(report);
  requireMatch(report.schema === 'akcs-restored-versions-v1' && digest(report.rootRestoreReceipt)
    && digest(report.databaseRestoreReceipt) && report.rootRestoreReceipt !== report.databaseRestoreReceipt
    && Array.isArray(report.snapshots) && report.snapshots.length > 0 && Array.isArray(report.versions));
  const taken = new Set(), required = new Set(), owners = new Set(), keyOwners = new Map();
  let objects = 0;
  for (const { file, sha256 } of report.snapshots) {
    requireMatch(typeof file === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.json$/.test(file)
      && digest(sha256) && !taken.has(file));
    taken.add(file);
    const result = parse(readSnapshot(file, sha256));
    requireMatch(Array.isArray(result) && result.length === 1 && result[0]?.success === true
      && Array.isArray(result[0].results));
    const versions = new Set();
    let expected;
    let count = 0;
    for (const row of result[0].results) {
      const value = JSON.parse(row.payload);
      if (row.kind === 'summary') {
        requireMatch(expected === undefined && Number.isSafeInteger(value.objects) && value.objects >= 0
          && ['estate', 'chainId', 'tenant', 'server'].every(k => value[k] === report[k]));
        expected = value.objects;
        continue;
      }
      const id = versionRef(value);
      requireMatch(row.kind === 'version' && Number.isSafeInteger(value.count) && value.count > 0 && !versions.has(id)
        && (!keyOwners.has(value.keyId) || keyOwners.get(value.keyId) === value.owner));
      keyOwners.set(value.keyId, value.owner);
      versions.add(id);
      required.add(id);
      owners.add(value.owner);
      count += value.count;
    }
    requireMatch(count === expected);
    objects += count;
  }
  requireMatch(required.size > 0);
  const receipts = new Set([report.rootRestoreReceipt, report.databaseRestoreReceipt]);
  const seen = new Set();
  for (const entry of report.versions) {
    const id = versionRef(entry);
    requireMatch(!seen.has(id) && required.has(id) && entry.availableForUnwrap === true
      && entry.retained === true && digest(entry.restoredReadReceipt) && !receipts.has(entry.restoredReadReceipt));
    receipts.add(entry.restoredReadReceipt);
    seen.add(id);
  }
  requireMatch(seen.size === required.size);
  return {
    snapshots: taken.size, objectOccurrences: objects, owners: owners.size, keys: keyOwners.size,
    versions: required.size, inventoryMatched: true, liveServiceChecked: false, decryptionVerified: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === '--query') {
      const [, estate, chain, server, tenant] = args;
      requireMatch(args.length === 5 && /^[1-9][0-9]*$/.test(chain));
      console.log(versionsQuery({ estate, chainId: Number(chain), server, tenant }));
    } else {
      const [file, pin] = args;
      requireMatch(args.length === 2);
      const report = parse(readPinnedInventory(file, pin));
      console.log(JSON.stringify(reconcileVersions(report,
        (name, sha256) => readPinnedInventory(join(dirname(file), name), sha256))));
    }
  } catch {
    console.error('AKCS recovery evidence incomplete or mismatched. Preserve all previous versions and copies.');
    process.exitCode = 1;
  }
}
