// Scheduled, read-only AKCS metadata backup. No data keys, tokens, signatures
// or public account identifiers go into the journal. Never overwrites a capture.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inventoryQuery } from '../../../scripts/verify-vault-key-bindings.mjs';
import { rehearse } from './rehearse-key-bindings.mjs';

export const sha = data => createHash('sha256').update(data).digest('hex');
const privateWrite = (path, bytes) => writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
const unique = values => new Set(values);
const safe = condition => { if (!condition) throw new Error('Recovery inventory needs operator review'); };
const io = { stdio: ['pipe', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 64 * 1024 * 1024 };
const vault = fileURLToPath(new URL('../', import.meta.url));
const name = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ$/;

function checkPath(path, dir = false) {
  const st = lstatSync(path);
  safe(st.uid === process.getuid() && !(st.mode & 0o077) && (dir ? st.isDirectory() : st.isFile() && st.nlink === 1));
  for (let p = realpathSync(dir ? path : dirname(path)); ; p = dirname(p)) {
    safe(!existsSync(join(p, '.git')));
    if (p === dirname(p)) break;
  }
}

// A stable fingerprint for each owner/server/key association and every
// withdrawal and nonce. Auth renewal may change the grant, never the KEK.
export function continuity(bytes, previous, now = Date.now()) {
  const markers = [];
  let time;
  for (const { kind, payload } of JSON.parse(bytes)[0].results) {
    const row = JSON.parse(payload);
    if (kind === 'inventory') {
      safe(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(row.captured_at));
      time = row.captured_at.replace(' ', 'T') + 'Z';
      continue;
    }
    const owner = row.owner_address.toLowerCase();
    if (kind === 'bindings') {
      safe(row.kms_key_ref === 'akcs:vault-kek:' + owner);
      markers.push(sha(JSON.stringify([kind, owner, row.server_id, row.vault_id, row.kms_key_ref])));
    } else {
      markers.push(sha(JSON.stringify([kind, ...Object.entries(row).sort()])));
    }
  }
  const age = now - Date.parse(time);
  safe(age >= -60_000 && age < 15 * 60_000);
  const included = unique(markers);
  safe(included.size === markers.length && included.size > 0);
  if (previous) {
    safe(Date.parse(time) > Date.parse(previous.time));
    safe(previous.markers.length > 0 && previous.markers.every(key => included.has(key)));
  }
  return { time, markers: markers.sort() };
}

export function latest(dir, context, maxAgeHours) {
  const last = readdirSync(dir).filter(x => name.test(x)).sort().at(-1);
  if (!last) return null;
  const folder = join(dir, last);
  checkPath(folder, true);
  const index = join(folder, 'receipt.json'), archive = join(folder, 'inventory.gpg');
  checkPath(index);
  checkPath(archive);
  const info = JSON.parse(readFileSync(index, 'utf8'));
  safe(info.context === context && info.encrypted === sha(readFileSync(archive)));
  safe(info.time.replaceAll(':', '-') === last && info.markers.length > 0);
  const age = Date.now() - Date.parse(info.time);
  safe(age >= -60_000 && age <= maxAgeHours * 3_600_000);
  return info;
}

export function encrypt(bytes, recipient, privateDir) {
  const homedir = mkdtempSync(join(privateDir, '.gpg-'));
  try {
    return execFileSync('gpg', ['--no-options', '--homedir', homedir, '--batch', '--no-tty',
      '--disable-dirmngr', '--no-auto-key-locate', '--no-autostart',
      '--recipient-file', recipient, '--output', '-', '--encrypt'], { ...io, input: bytes });
  } finally { rmSync(homedir, { recursive: true, force: true }); }
}

async function run([mode, root, ...extra]) {
  safe(!extra.length && ['capture', 'health'].includes(mode));
  checkPath(root, true);
  const config = join(root, 'config.json'), recipient = join(root, 'recipient.gpg');
  checkPath(config);
  checkPath(recipient);
  const { estate, chainId, manager, recipientSha256, wranglerSha256, minimumBindings } = JSON.parse(readFileSync(config, 'utf8'));
  safe(sha(readFileSync(recipient)) === recipientSha256 && Number.isSafeInteger(minimumBindings) && minimumBindings > 0);
  const context = sha(JSON.stringify([estate, chainId, manager, recipientSha256]));
  const prior = latest(root, context, mode === 'health' ? 30 : Infinity);
  if (mode === 'health') {
    safe(prior && prior.counts.bindings >= minimumBindings);
    console.log('Latest encrypted inventory checked. Capture ' + prior.time + ', bindings ' + prior.counts.bindings + '.');
    return;
  }
  const configFile = join(vault, 'wrangler.toml');
  safe(sha(readFileSync(configFile)) === wranglerSha256);
  const query = inventoryQuery(estate);
  const bytes = execFileSync('pnpm', ['exec', 'wrangler', 'd1', 'execute', 'DB', '--config', configFile,
    '--env', estate, '--remote', '--json', '--command', query], { ...io, cwd: vault });
  const counts = await rehearse(bytes, estate, chainId, manager);
  safe(counts.bindings >= minimumBindings);
  const evidence = continuity(bytes, prior);
  const encrypted = encrypt(bytes, recipient, root);
  safe(encrypted.length > 128);
  const stamp = evidence.time.replaceAll(':', '-');
  const receipt = { ...evidence, counts, context, encrypted: sha(encrypted), original: sha(bytes) };
  const stage = mkdtempSync(join(root, '.new-'));
  try {
    privateWrite(join(stage, 'inventory.gpg'), encrypted);
    privateWrite(join(stage, 'receipt.json'), JSON.stringify(receipt) + '\n');
    safe(sha(readFileSync(join(stage, 'inventory.gpg'))) === receipt.encrypted);
    safe(!existsSync(join(root, stamp)));
    renameSync(stage, join(root, stamp));
  } finally { rmSync(stage, { recursive: true, force: true }); }
  console.log('Encrypted inventory retained. Capture ' + evidence.time + ', bindings ' + counts.bindings + '.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  try { await run(process.argv.slice(2)); }
  catch {
    console.error('Inventory job failed. Check access, configuration, retained history, freshness and recipient. Keep earlier copies.');
    process.exitCode = 1;
  }
}
