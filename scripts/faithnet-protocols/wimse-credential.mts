// The WIT verifier at the Faithnet federation door requires both issuer bindings.
// Native workload presentations and the strict HTTP-signature check have their own evidence.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { federationSignatureGate } from '../lib/faithnet-gate-reports.mts';

const [flag, release, federation] = process.argv.slice(2);
assert.ok(flag === '--release' && /^[a-f0-9]{40}$/.test(release ?? '') && federation);
const cwd = resolve(federation, 'apps/door');
const metadata = (args: string[]) => JSON.parse(execFileSync(join(cwd, 'node_modules/.bin/wrangler'),
  [...args, '--env', 'faithnet', '--json'], {cwd, encoding:'utf8', timeout:45_000, stdio:['ignore','pipe','pipe']}));
function active() {
  const deployments = metadata(['deployments','list']) as {created_on:string;versions:{version_id:string;percentage:number}[]}[];
  const latest = deployments.sort((a,b) => Date.parse(b.created_on) - Date.parse(a.created_on))[0];
  assert.ok(latest && latest.versions.length === 1 && latest.versions[0].percentage === 100);
  return { version: latest.versions[0].version_id, since: latest.created_on };
}
const before = active();
// This is the reviewed door version whose WIT path requires WORKLOAD_ISSUER_URI and WORKLOAD_ISSUER_JWK.
assert.equal(before.version, '139b09f7-e35d-4944-84ff-96fd6885dca2');
const current = metadata(['versions','view', before.version]);
assert.equal(current.id, before.version);
const bindings: {name:string}[] = current.resources.bindings;
assert.ok(Array.isArray(bindings) && bindings.some(b => b.name === 'WORKLOAD_DIRECTORY'));
const origin = federationSignatureGate.origin;
const health = await fetch(origin + '/health', {redirect:'error', signal:AbortSignal.timeout(15_000)});
assert.equal(health.status, 200);
const door = await health.json();
assert.ok(door.boundaryId === federationSignatureGate.boundary && door.receivingEstate === 'faithnet' && Number(door.chainId) === 34348);
const missing = ['WORKLOAD_ISSUER_URI','WORKLOAD_ISSUER_JWK'].filter(key => !bindings.some(b => b.name === key));
assert.deepEqual(active(), before);
console.log(JSON.stringify({ profile: 'wimse-credential', release, boundary: origin, worker: before.version,
  disposition: missing.length ? 'disabled' : 'requires-peer-test', missingIssuerBindings: missing }));
if (!missing.length) process.exitCode = 1;
