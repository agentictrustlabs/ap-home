// Diagnostic evidence for the specific Faithnet boundaries. No resident grant is used.
import assert from 'node:assert/strict';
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
const card = await (await fetch(pilot+'/.well-known/agent-card.json',{redirect:'error'})).json();
assert.equal(card.name,'ws-pilot.workspace');
assert.ok(card.supportedInterfaces.some((i: {url:string}) => i.url === pilot+'/a2a'));
const guest = await rpc(pilot+'/a2a','SendMessage',{message:{messageId:crypto.randomUUID(),role:'ROLE_USER',parts:[{data:{capability:'pilot.notes.list',args:{}}}]}});
assert.equal(guest.raw.status,401);
assert.equal(guest.body.error?.data?.code,'unauthenticated');
console.log('✓ verify-faithnet-authority-paths · native vault discovery and credential refusal, optional OAuth challenge, registered estate identifier, pilot card and guest refusal');
