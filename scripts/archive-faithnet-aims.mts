// Archive the signed evidence from run-faithnet-aims.mts to the estate's R2 bucket and read it back.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateOutputDigest } from '@agenticprimitives/registry-kit/conformance';
import { outputFile, readRunnerKey, verifyScopedOutput } from './lib/faithnet-gate-reports.mts';

const root = fileURLToPath(new URL('../', import.meta.url));
if (!process.argv[2]) throw new Error('expected a Faithnet evidence directory');
const dir = resolve(process.argv[2]);
const key = readRunnerKey(root);
const estate = JSON.parse(readFileSync(join(root, 'estates/faithnet.estate.json'), 'utf8'));
const files: Record<string, string> = {};
for (const name of ['estate', 'town']) {
  const scope = key.scopes.find(s => name === 'town' ? s.gates.includes('gate:card-signature')
    : s.subject.estate === `eip155:${s.subject.chainId}:${estate.agents.registry}`);
  if (!scope) throw new Error('missing scope for ' + name);
  const file = name + '.json';
  files[file] = readFileSync(join(dir, file), 'utf8');
  const pending = new Set(scope.gates);
  // Retain the already published 16-report bundle from before M4 and M17 obtained their own gates.
  if (name === 'estate' && createHash('sha256').update(files[file]).digest('hex') === '02bab1c361dc666f1c5fcd9dd7a66043a588f420b81441ef3c9659b1243e5da8') {
    pending.delete('verify-faithnet-credential-expiration');
    pending.delete('verify-faithnet-adapter-security');
  }
  for (const entry of JSON.parse(files[file]).reports) {
    if (entry.signer !== key.id) throw new Error('unexpected runner key');
    const report = await verifyScopedOutput(entry.jws, key, scope.subject, dir);
    if (!pending.delete(report.gateId)) throw new Error('duplicate gate');
    const output = outputFile(report);
    const content = readFileSync(join(dir, output), 'utf8');
    if (gateOutputDigest(Buffer.from(content)) !== report.outputDigest) throw new Error('archive input differs from signed bytes');
    files[output] = content;
  }
  if (pending.size) throw new Error('incomplete bundle for ' + name);
}
// The archive holds only the signed envelopes and the exact bytes they attest. The estate statement can be regenerated.
const bytes = Buffer.from(JSON.stringify({ keyId: key.id, files }, null, 2));
const hash = createHash('sha256').update(bytes).digest('hex');
const object = estate.runtimeAuditArchive.bucket + '/aims-evidence/sha256/' + hash + '.json';
const cwd = join(root, 'apps/agent-runtime');
const temp = mkdtempSync(join(tmpdir(), 'faithnet-aims-archive-'));
try {
  const src = join(temp, 'bundle.json'), fetched = join(temp, 'readback.json');
  writeFileSync(src, bytes, { mode: 0o600 });
  for (const [op, path] of [['put', src], ['get', fetched]] as const) {
    execFileSync('pnpm', ['exec', 'wrangler', 'r2', 'object', op, object, '--remote', '--env', 'faithnet', '--file', path,
      ...(op === 'put' ? ['--content-type', 'application/json'] : [])], { cwd, stdio: 'inherit' });
  }
  if (!bytes.equals(readFileSync(fetched))) throw new Error('R2 read-back differs');
  console.log('Verified R2 evidence object ' + object);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
