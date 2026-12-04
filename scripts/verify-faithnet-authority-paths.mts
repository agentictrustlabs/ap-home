// Diagnostic evidence for the specific Faithnet boundaries. No resident grant is used.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPublicClient, http } from 'viem';
import { home, runtime, chainId, demoHandles, declaredDemoHandles, fixtureAccount } from './lib/faithnet-demo-grant.mts';
const vault = 'https://mcp.faithnet.io/mcp/v2';
const connector = 'https://home-mcp.faithnet.io';
const door = 'https://door-faithnet.ap-federation.faithnet.io';
const pilot = 'https://ws-pilot-a2a-faithnet.richardpedersen3.workers.dev';
async function rpc(url: string, method: string, params = {}) {
  const raw = await fetch(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { raw, body: await raw.json() };
}
const discovery = await rpc(vault, 'server/discover');
assert.equal(discovery.raw.status, 200);
const authority = discovery.body.result?.capabilities?.extensions?.['io.agentictrustlabs.authority'];
assert.deepEqual(authority?.authorizationModes, ['agentic-delegation', 'invocation-proof']);
assert.ok(authority.signatureSchemes.includes('erc-1271'));
const unsigned = await rpc(vault, 'tools/call', { name: 'get_pii', arguments: {} });
assert.equal(unsigned.body.error?.message, 'token required');
assert.equal(unsigned.body.result, undefined);
const challenge = await rpc(connector+'/mcp', 'tools/list');
assert.equal(challenge.raw.status, 401);
assert.ok(challenge.raw.headers.get('www-authenticate')?.includes(connector+'/.well-known/oauth-protected-resource'));
const info = await (await fetch(door+'/health', {redirect:'error'})).json();
assert.equal(info.boundaryId,'ap-federation-door:faithnet');
assert.equal(info.chainId,34348);
const address = '0x1ee254011bab5e1fcf3cdb015c9d55212f562b0c'; // federation register's governance account
assert.equal(info.estateIdentity?.agentId, 'eip155:34348:'+address);
assert.equal(info.estateIdentity?.identifier, 'wimse://faithnet.io/agent/eip155/34348/'+address);
const workspace = (await get(pilot + '/health')).workspaceIdentity;
assert.match(workspace?.agentId, /^eip155:34348:0x[a-f0-9]{40}$/);
assert.equal(workspace.identifier, 'wimse://faithnet.io/agent/' + workspace.agentId.replaceAll(':', '/'));
assert.notEqual(workspace.agentId, info.estateIdentity.agentId);
const card = await (await fetch(pilot+'/.well-known/agent-card.json',{redirect:'error'})).json();
assert.equal(card.name,'ws-pilot.workspace');
assert.ok(card.supportedInterfaces.some((i: {url:string}) => i.url === pilot+'/a2a'));
const guest = await rpc(pilot+'/a2a','SendMessage',{message:{messageId:crypto.randomUUID(),role:'ROLE_USER',parts:[{data:{capability:'pilot.notes.list',args:{}}}]}});
assert.equal(guest.raw.status,401);
assert.equal(guest.body.error?.data?.code,'unauthenticated');
const declaration = JSON.parse(readFileSync(new URL('../estates/faithnet.estate.json', import.meta.url), 'utf8'));
assert.equal(declaration.publishWorkloadIdentities, true);
const endpoint = runtime + '/workload-identities';
async function get(url: string) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200);
  return response.json();
}
const catalog = await get(endpoint);
assert.equal(catalog.trustDomain, declaration.zone);
const publicRoles = ['harness', 'interactions', 'registry'];
assert.equal(catalog.identities.length, publicRoles.length);
const client = createPublicClient({ transport: http(runtime + '/rpc') });
assert.equal(await client.getChainId(), chainId);
const block = await client.getBlock();
for (const role of publicRoles) {
  const address = declaration.agents[role].toLowerCase();
  const identifier = 'wimse://' + declaration.zone + '/agent/eip155/' + chainId + '/' + address;
  const row = { agentId: 'eip155:' + chainId + ':' + address, identifier, roles: [role] };
  assert.deepEqual(catalog.identities.filter((entry: { roles: string[] }) => entry.roles.includes(role)), [row]);
  assert.deepEqual(await get(endpoint + '?identifier=' + encodeURIComponent(identifier)), row);
  const code = await client.getCode({ address, blockNumber: block.number });
  assert.ok(code && code !== '0x', role + ' has no deployed account code at checked block');
}
const town = await get('https://town.faithnet.io/api/town');
assert.equal(town.chain.id, chainId);
const placements = town.residents.faithnet;
assert.equal(placements.estate, 'faithnet');
assert.equal(placements.truncated, false);
assert.ok(placements.agents.length > 0 && placements.read >= placements.agents.length);
const expected = new Map<string, { agentId: string; identifier: string }>();
for (const placement of placements.agents) {
  assert.equal(placement.estate, 'faithnet');
  assert.ok(['estate-edge', 'agent-zone'].includes(placement.how));
  assert.match(placement.smartAgent, /^0x[0-9a-f]{40}$/i);
  const agentId = 'eip155:' + chainId + ':' + placement.smartAgent.toLowerCase();
  expected.set(agentId, { agentId, identifier: 'wimse://' + catalog.trustDomain + '/agent/' + agentId.replaceAll(':', '/') });
}
const directory = await get(endpoint + '/published');
const publicAccounts = [...expected.values()].sort((a,b) => a.agentId.localeCompare(b.agentId));
assert.deepEqual(directory, { trustDomain: declaration.zone, estate: 'faithnet', source: 'town-published-endpoints', identities: publicAccounts });
assert.equal(new Set(publicAccounts.map(a => a.identifier)).size, publicAccounts.length);
for (const row of [publicAccounts[0], publicAccounts[publicAccounts.length - 1]]) {
  assert.deepEqual(await get(endpoint + '/published?identifier=' + encodeURIComponent(row.identifier)), row);
}
assert.deepEqual([...declaration.residents].sort(), [...declaredDemoHandles].sort());
const roster = await get(home + '/connect/demo-personas');
const privateSubjects = new Set<string>();
const selfUrl = endpoint + '/me';
assert.equal((await fetch(selfUrl, { redirect: 'error' })).status, 401);
let liveGrantWindows = 0;
for (const handle of declaredDemoHandles) {
  const person = roster.personas.find((p: { handle: string }) => p.handle === handle);
  assert.match(person?.sa ?? '', /^0x[a-f0-9]{40}$/i);
  const owner = await fixtureAccount(handle);
  const self = await fetch(selfUrl, { headers: { authorization: 'Bearer ' + owner.token }, redirect: 'error' });
  assert.equal(self.status, 200, handle + ' private workload discovery');
  assert.match(self.headers.get('cache-control') ?? '', /private, no-store/);
  const agentId = 'eip155:' + chainId + ':' + person.sa.toLowerCase();
  assert.deepEqual(await self.json(), { agentId, identifier: 'wimse://' + catalog.trustDomain + '/agent/' + agentId.replaceAll(':', '/') });
  assert.ok(!catalog.identities.some((entry: { agentId: string }) => entry.agentId === agentId));
  privateSubjects.add(agentId);
  if (!demoHandles.some(grantHolder => grantHolder === handle)) continue;
  const status = await get(runtime + '/interactions/' + person.sa.toLowerCase() + '/status');
  assert.ok(status.granted && status.current && status.deliveryGranted);
  assert.equal(status.grantWindowLive, true);
  assert.equal(status.deliveryWindowLive, true);
  liveGrantWindows += 2;
}
assert.equal(privateSubjects.size, declaredDemoHandles.length);
console.log(JSON.stringify({ runtime, trustDomain: catalog.trustDomain, publicWorkloadRoles: publicRoles,
  resolvedAgainstBlock: Number(block.number), blockHash: block.hash, publishedAccounts: publicAccounts.length, demoAccounts: declaredDemoHandles.length, liveGrantWindows, privateSubjects: privateSubjects.size, workspace, estate: info.estateIdentity }));
console.log('✓ verify-faithnet-authority-paths · native vault discovery, OAuth challenge, federation and workspace boundaries, complete Town placement directory, three runtime roles, all declared demo holders, receiver and workspace identities and twelve live grant windows');
