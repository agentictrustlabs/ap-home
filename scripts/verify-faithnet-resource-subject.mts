// M7. Exercise both Estate resource paths. OAuth uses the ordinary PKCE callback and only the test client's tokens.
import assert from 'node:assert/strict';
import { keccak256, stringToHex } from 'viem';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { askGrant, fixtureAccount, home, homeHeaders, post, runtime } from './lib/faithnet-demo-grant.mts';
import { FAITHNET_FIXTURE } from './fixture.mts';

import { probeMcpServer } from '../apps/agent-runtime/src/connectors/mcp-connector.ts';

const mcp = 'https://home-mcp.faithnet.io';
const resource = mcp + '/mcp';
const redirect = 'https://client.example/aims-callback'; // read the redirect locally without following it
const alice = await fixtureAccount('alice');
const dave = await fixtureAccount('dave');
const david = await fixtureAccount('david');
assert.equal(new Set([alice.actor, dave.actor, david.actor]).size, 3);
const workspace = FAITHNET_FIXTURE.workspace.agent!;
async function workspaceRead(token: string) {
  return post(home + '/connect/channels', { action: 'archetypeAssignmentGet', communityId: workspace }, { authorization: 'Bearer ' + token });
}
const ours = await workspaceRead(alice.token);
assert.equal(ours.status, 200);
const assignment = await ours.json();
assert.ok(assignment.ok === true && Object.hasOwn(assignment, 'record'));
const visitor = await workspaceRead(dave.token);
assert.equal(visitor.status, 403);
assert.match((await visitor.json()).error, /member or the custodian/i);
console.log('native workspace ' + workspace.toLowerCase() + ' · Alice authorized 200 · Dave outside 403 · assignment present ' + Boolean(assignment.record));

const registered = await post(mcp + '/oauth/register', { client_name: 'Faithnet AIMS subject check', redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
assert.ok(registered.ok, 'OAuth client registration ' + registered.status);
const clientId = (await registered.json()).client_id;
assert.ok(typeof clientId === 'string' && clientId.length > 0);
const form = (path: string, fields: Record<string,string>) => fetch(mcp + path, { method: 'POST', redirect: 'error',
  body: new URLSearchParams(fields), signal: AbortSignal.timeout(30_000) });

const obtained = new Set<string>();
async function tokenPair(response: Response) {
  const body = await response.json();
  const access: unknown = body.access_token;
  const refresh: unknown = body.refresh_token;
  // Track each returned secret before validating the response. Never include its value in assertion diagnostics.
  if (typeof access === 'string') obtained.add(access);
  if (typeof refresh === 'string') obtained.add(refresh);
  assert.ok(response.ok && typeof access === 'string' && typeof refresh === 'string' && access !== refresh,
    'expected a distinct MCP access and refresh token, status ' + response.status);
  assert.ok(Number.isInteger(body.expires_in) && body.expires_in > 0 && body.expires_in <= 3600, 'access token needs a positive expiry within one hour');
  return { access, refresh, accessLifetime: Number(body.expires_in) };
}
const renew = (refresh: string) => form('/oauth/token', { grant_type: 'refresh_token', client_id: clientId, resource, refresh_token: refresh });
async function assertSpent(refresh: string) {
  const response = await renew(refresh);
  if (response.ok) {
    await tokenPair(response);
    throw new Error('the spent test refresh token unexpectedly issued a new pair');
  }
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'invalid_grant');
}

async function connect(person: typeof dave) {
  const verifier = randomBytes(48).toString('base64url');
  const state = randomUUID();
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', resource, scope: 'ask', state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  const start = await fetch(mcp + '/oauth/authorize?' + q, { redirect: 'manual' });
  assert.equal(start.status, 302);
  const dest = new URL(start.headers.get('location')!);
  assert.equal(dest.origin, home);
  const fields = dest.searchParams;
  assert.equal(fields.get('client_id'), 'home-mcp');
  assert.equal(fields.get('redirect_uri'), mcp + '/oauth/callback');
  assert.equal(fields.get('delegation_template'), 'ask-as-me');
  assert.ok(fields.get('state') && fields.get('nonce') && fields.get('code_challenge'));
  const headers = { origin: home };
  const response = await post(home + '/oidc/authorize-grant', { client_id: 'home-mcp', redirect_uri: mcp + '/oauth/callback',
    agent_name: person.name, delegation_template: 'ask-as-me', code_challenge: fields.get('code_challenge'), code_challenge_method: 'S256',
    nonce: fields.get('nonce'), via_host: true }, headers);
  const consent = await response.json();
  assert.ok(response.ok && consent.grant_id && /^0x[a-f0-9]{40}$/i.test(consent.delegate), 'Home registration ' + response.status);
  const prior = await fetch(home + '/connect/app-grants', { headers: { authorization: 'Bearer ' + person.token }, redirect: 'error' });
  assert.equal(prior.status, 200);
  const { grants } = await prior.json();
  assert.ok(Array.isArray(grants));
  const existing = grants.find((g: {clientId?: string}) => g.clientId === 'home-mcp');
  const row = existing && Number.isFinite(existing.validUntil) && existing.validUntil <= Date.now() ? undefined : existing;
  if (row) assert.ok(row.template === 'ask-as-me' && row.validUntil > Date.now() + 60_000 &&
    row.delegation?.delegator.toLowerCase() === person.actor && row.delegation?.delegate.toLowerCase() === consent.delegate.toLowerCase(),
    'existing demo connection needs renewal at Home');
  // Preserve existing shared grants. For a new demo connection use a short-lived grant scoped to its own agent.
  const wire = row?.delegation ?? (await askGrant(person, consent.delegate, Math.floor(Date.now() / 1000) + 3600)).wire;
  const gr = await post(home + '/oidc/grant', { grant_id: consent.grant_id, delegation: wire }, headers);
  const code = (await gr.json()).code;
  assert.ok(gr.ok && typeof code === 'string', 'Home consent ' + gr.status);
  const cb = await fetch(mcp + '/oauth/callback?' + new URLSearchParams({ code, state: fields.get('state')! }), { redirect: 'manual' });
  assert.equal(cb.status, 302, 'MCP callback status');
  const back = new URL(cb.headers.get('location')!);
  assert.equal(back.origin + back.pathname, redirect);
  assert.equal(back.searchParams.get('state'), state);
  assert.ok(back.searchParams.get('code'));
  const exchange = await form('/oauth/token', { grant_type: 'authorization_code', code: back.searchParams.get('code')!,
    client_id: clientId, redirect_uri: redirect, code_verifier: verifier, resource });
  return tokenPair(exchange);
}
// A disposable attachment isolates the runtime consent deadline from the provider access token's lifetime.
async function verifyConnectorConsent(person: typeof dave, token: string) {
  const headers = await homeHeaders(person);
  const submit = (route: string, fields: object) => post(runtime + route, { session: person.token, ...fields }, headers);
  const connector = (fields: object) => submit('/harness/connectors/mcp', fields);
  const input = { name: 'AIMS demo consent', url: resource + '?aims-consent=' + randomUUID(), reads: ['my_runs'], token };
  const { id } = await probeMcpServer(input);
  const prior = await connector({ op: 'list' });
  const entries = (await prior.json()).connectors;
  assert.ok(prior.ok && Array.isArray(entries) && !entries.some((c: {id: string}) => c.id === id), 'fixture connector ID must be unused');
  const toolId = 'mcp.' + id + '.my_runs';
  async function attach(deadline: number) {
    const r = await connector({ op: 'attach', ...input, tokenExpiresAt: deadline });
    const result = await r.json();
    if (!r.ok && /OPERATION_NOT_ALLOWED|operation data-key-generate not allowed for caller/i.test(String(result.error))) {
      throw new Error('The Faithnet custody caller lacks data-key-generate for the outbound connector envelope.');
    }
    assert.ok(r.ok && result.connector?.id === id && result.connector.tools.some((t: { capability: string; kind: string }) =>
      t.capability === toolId && t.kind === 'read'), 'fixture attachment returned ' + r.status + (result.error === 'record_scope_denied' ? ' record_scope_denied' : ''));
  }
  async function read() {
    const r = await submit('/harness/ask', { addressee: person.actor, message: 'Read my most recent run through my AIMS demo connector',
      plan: { steps: [{ id: 's0', toolId, args: { limit: 1 } }] } });
    const reply = (await r.json()).reply;
    assert.ok(r.ok && reply, 'fixture Ask status ' + r.status);
    return reply.results?.find((s: {toolId: string}) => s.toolId === toolId)?.result ?? reply.result;
  }
  const deadline = Math.floor(Date.now() / 1000) + 60;
  try {
    await attach(deadline);
    const initial = await read();
    assert.ok(initial?.called === true && initial.connectorId === id && initial.tool === 'my_runs', 'expected a connector read before expiry');
    await new Promise(resolve => setTimeout(resolve, Math.max(0, (deadline + 1) * 1000 - Date.now())));
    const expired = await read();
    assert.match(expired?.refused ?? '', /needs a current credential/);
    await subjectRead(person, token);
    await attach(Math.floor(Date.now() / 1000) + 120);
    const renewed = await read();
    assert.ok(renewed?.called === true && renewed.connectorId === id, 'expected a connector read after renewed consent');
  } finally {
    const removed = await connector({ op: 'remove', id });
    assert.ok(removed.ok || removed.status === 404, 'fixture cleanup returned ' + removed.status);
    const remaining = await connector({ op: 'list' });
    const list = (await remaining.json()).connectors;
    assert.ok(remaining.ok && Array.isArray(list) && !list.some((c: {id: string}) => c.id === id), 'fixture connector remains listed');
  }
  console.log(JSON.stringify({ outboundConnector: 'Faithnet demo', tool: 'my_runs', beforeExpiry: 'called', afterExpiry: 'credential required',
    sameProviderCredentialAfterConsentExpired: 'accepted at provider', afterRenewal: 'called', fixtureRemoved: true }));
}

async function revoke(token: string) {
  const result = await form('/oauth/revoke', { client_id: clientId, token });
  assert.ok(result.ok, 'test-token revocation ' + result.status);
  obtained.delete(token);
}
const rpc = (method: string, params: object, token: string) => post(resource, { jsonrpc: '2.0', id: 1, method, params },
  { authorization: 'Bearer ' + token, 'mcp-protocol-version': '2025-06-18' });
async function checkAskedAs(person: typeof dave, askedAs: unknown) {
  const label = String(askedAs ?? '').toLowerCase();
  if (label !== person.actor) {
    assert.equal(label, person.handle + '.me');
    const named = await fetch(home + '/connect/name-info?name=' + encodeURIComponent(label), { redirect: 'error' });
    assert.equal(named.status, 200);
    assert.equal((await named.json()).agent?.toLowerCase(), person.actor);
  }
}

async function checkMcpPeer(person: typeof dave, token: string) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'faithnet-aims-review', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { authorization: 'Bearer ' + token }, redirect: 'error' },
  });
  try {
    await client.connect(transport);
    const protocol = transport.protocolVersion;
    assert.ok(protocol && client.getServerCapabilities()?.tools && client.getServerCapabilities()?.resources);
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'my_runs'));
    const uri = 'ap://home-mcp/doctrine';
    const page = (await client.readResource({ uri })).contents;
    assert.equal(page.length, 1);
    const record = page[0];
    assert.ok(record.uri === uri && typeof record.text === 'string');
    const subject = /^Connected as: .*\((0x[a-f0-9]{40})\)$/im.exec(record.text);
    assert.equal(subject?.[1].toLowerCase(), person.actor);
    const actual = await client.callTool({ name: 'my_runs', arguments: { limit: 1 } });
    assert.ok(!actual.isError && typeof actual.structuredContent === 'object' &&
      Array.isArray((actual.structuredContent as { runs?: unknown }).runs));
    await checkAskedAs(person, (actual.structuredContent as { asked_as?: unknown }).asked_as);
    return { observedAt: new Date().toISOString(), resource, fixture: person.handle, protocol,
      server: client.getServerVersion(), scopedTool: 'my_runs', matchedSubject: person.actor };
  } finally { await client.close(); }
}

async function subjectRead(person: typeof dave, token: string) {
  const uri = 'ap://home-mcp/doctrine';
  const r = await rpc('resources/read', { uri }, token);
  assert.equal(r.status, 200);
  const contents = (await r.json()).result?.contents;
  assert.ok(contents?.length === 1 && contents[0].uri === uri);
  const connected = /^Connected as: .*\((0x[a-f0-9]{40})\)$/im.exec(contents[0].text);
  assert.equal(connected?.[1].toLowerCase(), person.actor);
  const records = await rpc('tools/call', { name: 'my_runs', arguments: { limit: 1 } }, token);
  assert.equal(records.status, 200);
  const result = (await records.json()).result;
  assert.ok(result && !result.isError && Array.isArray(result.structuredContent?.runs), 'expected a protected native read through OAuth');
  await checkAskedAs(person, result.structuredContent.asked_as);
}
async function disclosure(person: typeof dave, token: string) {
  assert.notEqual(person.actor, alice.actor);
  const r = await rpc('tools/call', { name: 'public_shelf', arguments: { agent: 'alice.me', disclosureReceipt: true } }, token);
  assert.equal(r.status, 200);
  const tool = (await r.json()).result;
  const out = tool?.structuredContent;
  assert.ok(out && !tool.isError, 'anonymous shelf receipt: ' + String(out?.error ?? 'tool failed').slice(0,160));
  assert.equal(out.endpoint, 'https://edge.faithnet.io/api/a2a/alice.me');
  const receipt = out.disclosureReceipt;
  assert.equal(receipt?.receiver, alice.actor);
  assert.equal(receipt.lane, 'anonymous-public-read');
  assert.equal(receipt.applicationCredentialHeaders, 0);
  assert.match(receipt.messageId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  const expected = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: receipt.messageId,
    role: 'ROLE_USER', parts: [{ data: { skill: 'library.public.list', max: 100 } }] } } });
  assert.equal(receipt.bodyDigest, keccak256(stringToHex(expected)));
  console.log(JSON.stringify({ observedAt: new Date().toISOString(), consumer: mcp, downstream: out.endpoint, holder: person.handle,
    selector: 'library.public.list', independentlyReconstructedBodyMatched: true, ...receipt }));
}

async function withdraw(person: typeof dave, pair: { access: string; refresh: string }) {
  const notice = randomUUID();
  const headers = await homeHeaders(person);
  const send = () => post(runtime + '/connections/mcp/withdraw', { clientId, notice }, headers);
  const first = await send();
  assert.equal(first.status, 200, 'Estate must acknowledge the committed notice');
  const receipt = await first.json();
  assert.ok(receipt.accepted && receipt.notice === notice && Number.isSafeInteger(receipt.effectiveAt));
  const denied = await rpc('resources/read', { uri: 'ap://home-mcp/doctrine' }, pair.access);
  assert.equal(denied.status, 401);
  await assertSpent(pair.refresh);
  const fresh = await connect(person);
  const duplicate = await send();
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), receipt);
  await subjectRead(person, fresh.access);
  console.log(JSON.stringify({ observedAt: new Date().toISOString(), notice, effectiveAt: receipt.effectiveAt, issuer: runtime, consumer: mcp,
    warmRead: 200, firstReadAfterNotice: denied.status, refreshAfterNotice: 'invalid_grant', newConsentRead: 200, duplicateNoticePreservedNewConsent: true }));
}
try {
  const first = await connect(dave);
  const second = await connect(david);
  assert.ok(first.access !== second.access && first.refresh !== second.refresh);
  await subjectRead(dave, first.access);
  await subjectRead(david, second.access);
  const next = await tokenPair(await renew(first.refresh));
  assert.ok(next.access !== first.access && next.refresh !== first.refresh);
  await subjectRead(dave, next.access);
  if (process.argv.includes('--check-mcp-peer')) {
    const observations = [await checkMcpPeer(dave, next.access), await checkMcpPeer(david, second.access)];
    console.log(JSON.stringify({ peer: '@modelcontextprotocol/sdk', observations }));
  }
  if (process.argv.includes('--check-connector-consent')) await verifyConnectorConsent(dave, next.access);
  assert.equal((await rpc('resources/list', {}, first.access)).status, 401);
  await assertSpent(first.refresh);
  if (!process.argv.includes('--check-connector-consent')) await disclosure(dave, next.access);
  if (!process.argv.includes('--check-connector-consent')) await withdraw(dave, next);
  await revoke(next.access);
  assert.equal((await rpc('resources/list', {}, next.access)).status, 401);
  await assertSpent(next.refresh);
  await subjectRead(david, second.access);
  console.log(JSON.stringify({ resource, protectedSubjects: 2, originalAccessSeconds: first.accessLifetime, renewedAccessSeconds: next.accessLifetime,
    renewedRead: 200, previousAccess: 401, previousRefresh: 'invalid_grant', revokedAccess: 401, revokedRefresh: 'invalid_grant', otherSubjectRead: 200 }));
} finally {
  for (const token of obtained) await revoke(token);
}
if (!process.argv.includes('--check-connector-consent')) console.log('✓ verify-faithnet-resource-subject · account-bound reads, corroborated disclosure and holder withdrawal');
if (process.argv.includes('--disclosure')) console.log('✓ verify-faithnet-disclosure · receiver digest matched the anonymous public read');
if (process.argv.includes('--withdrawal')) console.log('✓ verify-faithnet-withdrawal · warm client denied after notification, fresh consent and other holder accepted');
