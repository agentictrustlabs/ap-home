// AIMS §10.11: follow the public discovery path for the Home MCP resource.
import assert from 'node:assert/strict';
import { HOME_MCP } from './fixture.mts';

const origin = new URL(HOME_MCP).origin;
const resource = origin + '/mcp';
const metadata = origin + '/.well-known/oauth-protected-resource';
const challenge = await fetch(resource, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
assert.equal(challenge.status, 401, 'unauthenticated tool discovery must challenge the client');
assert.equal(challenge.headers.get('www-authenticate')?.match(/\bresource_metadata="([^"]+)"/)?.[1], metadata);
async function get(url: string) {
  const res = await fetch(url, { redirect: 'error' });
  assert.equal(res.status, 200, url);
  return res.json();
}
const protectedResource = await get(metadata);
assert.equal(protectedResource.resource, resource);
assert.deepEqual(protectedResource.authorization_servers, [origin]);
const as = await get(origin + '/.well-known/oauth-authorization-server');
assert.equal(as.issuer, origin);
for (const url of [as.authorization_endpoint, as.token_endpoint]) {
  const endpoint = new URL(url);
  assert.equal(endpoint.protocol, 'https:');
  assert.equal(endpoint.origin, origin);
}
assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
for (const scopes of [as.scopes_supported, protectedResource.scopes_supported]) {
  assert.ok(scopes.includes('ask') && scopes.includes('act'), 'read and act scopes must be discoverable');
}
console.log('✓ verify-aims-oauth-discovery · 401 challenge, resource, issuer, HTTPS endpoints, S256 and scopes');
