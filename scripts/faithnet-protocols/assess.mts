// The WIT verifier at the Faithnet federation door requires both issuer bindings.
// Native workload presentations and the strict HTTP-signature check have their own evidence.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
// This version's deployment receipt ties the door to the source reviewed in the December 5 assessment.
const doorSource = 'e88ce9d460db1eb7521dc639bff2c619b9ee985b';
const git = (dir: string, ...args: string[]) => execFileSync('git', args, {cwd:dir, encoding:'utf8'}).trim();
const doorTree = git(cwd, 'rev-parse', doorSource + ':apps/door/src');
const router = git(cwd, 'show', doorSource + ':apps/door/src/index.ts');
assert.equal(doorTree, '66bdcdeb22e96fc77d6b985998ee56e1c700e231');
const routes = [...new Set(Array.from(router.matchAll(/\bp (?:=== '|\.startsWith\(\s*')([^']+)'/g), m => m[1]))].sort();
assert.ok(routes.includes('/federation/workload/verify') && routes.includes('/federation/knock'));
const root = fileURLToPath(new URL('../../', import.meta.url));
const broker = 'apps/agent-runtime/src/connectors/mcp-connector.ts';
const oauthOrigin = 'https://home-mcp.faithnet.io';
const oauthResponse = await fetch(oauthOrigin + '/.well-known/oauth-authorization-server', {redirect:'error', signal:AbortSignal.timeout(15000)});
assert.equal(oauthResponse.status, 200);
const oauth = await oauthResponse.json();
assert.equal(oauth.issuer, oauthOrigin);
assert.equal(oauth.token_endpoint, oauthOrigin + '/oauth/token');
assert.ok(Array.isArray(oauth.grant_types_supported) && Array.isArray(oauth.code_challenge_methods_supported));
const brokerObject = git(root, 'rev-parse', release + ':' + broker);
const details = { worker: before.version, doorSource, doorTree, release };
const observations = [
  { ...details, profile: 'wimse-credential', boundary: origin,
    disposition: missing.length ? 'disabled' : 'requires-peer-test', missingIssuerBindings: missing },
  { ...details, profile: 'authzen-pdp', boundary: origin, disposition: 'needs-applicability-or-peer',
    reviewedDoorRoutes: routes, evidenceNeeded: 'Confirm whether an external policy decision point handles Faithnet requests. The reviewed door does not expose an AuthZEN decision handler.' },
  { ...details, profile: 'oauth-outbound', boundary: 'https://a2a.faithnet.io', disposition: 'needs-outbound-peer',
    reviewedConnector: { path: broker, gitObject: brokerObject }, secondaryInboundIssuer: oauth.issuer,
    advertisedInboundGrants: oauth.grant_types_supported, pkce: oauth.code_challenge_methods_supported,
    evidenceNeeded: 'Observe the protected outbound call with the configured Faithnet connector and document the security controls for its credential type.' },
  { ...details, profile: 'shared-signals', boundary: origin, disposition: 'needs-applicability-or-peer',
    reviewedDoorRoutes: routes, evidenceNeeded: 'Verify a configured SSF receiver or record its absence across the Estate. The reviewed door has no SSF receipt handler.' },
];
assert.deepEqual(active(), before);
for (const observation of observations) console.log(JSON.stringify(observation));
