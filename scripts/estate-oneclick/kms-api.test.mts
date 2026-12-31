import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createKeyByApi, keyApiOrigin, keyRequest, makeKeysByApi, type ApiKey } from './kms-api.mts';
import { loadTown } from './town.mts';

const KEY: ApiKey = { name: 'e1-issuance-approver', purpose: 'issuance-approver:e1', algorithm: 'SECP256K1' };
const ID = '01a2c86b-5e7a-7a71-9d92-b62513f79f32';
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('the address is an https origin and nothing else', () => {
  assert.equal(keyApiOrigin('https://kms.example'), 'https://kms.example');
  for (const bad of [undefined, '', 'http://kms.example', 'https://u:p@kms.example', 'https://kms.example/x', 'https://kms.example?a=1', 'nope']) assert.equal(keyApiOrigin(bad), null, String(bad));
});

test('the request names a wrapped signing key and refuses malformed names', () => {
  assert.deepEqual(keyRequest(KEY), { externalName: KEY.name, kind: 'SIGNING', algorithm: 'SECP256K1', purpose: KEY.purpose, protectionLevel: 'CVM_WRAPPED' });
  assert.throws(() => keyRequest({ ...KEY, name: 'a b' }));
  assert.throws(() => keyRequest({ ...KEY, purpose: 'x;rm' }));
});

test('a created key returns its id; the request carries the headers the service requires', async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const f = (async (url: string, init: RequestInit) => { seen = { url, init }; return answer(201, { keyId: ID, externalName: KEY.name, purpose: KEY.purpose }); }) as unknown as typeof fetch;
  const r = await createKeyByApi({ baseUrl: 'https://kms.example', tenantId: 'e1', token: 't.t.t', fetch: f }, KEY);
  assert.deepEqual(r, { name: KEY.name, keyId: ID, existed: false });
  const h = seen!.init.headers as Record<string, string>;
  assert.equal(seen!.url, 'https://kms.example/v1/keys');
  assert.equal(h['x-akcs-tenant-id'], 'e1');
  assert.equal(h['x-akcs-body-sha256'], createHash('sha256').update(seen!.init.body as Buffer).digest('base64url'));
  assert.ok(h['idempotency-key'] && h['x-akcs-request-id'] && h['x-akcs-timestamp']);
  assert.equal(seen!.init.redirect, 'manual');
});

test('409 is "already there"; a refusal throws without the token; a different key in the answer is refused', async () => {
  const api = (res: Response) => ({ baseUrl: 'https://kms.example', tenantId: 'e1', token: 'SECRET.TOKEN.VALUE', fetch: (async () => res) as unknown as typeof fetch });
  assert.deepEqual(await createKeyByApi(api(answer(409, {})), KEY), { name: KEY.name, existed: true });
  await assert.rejects(createKeyByApi(api(answer(403, { error: { code: 'OPERATION_NOT_ALLOWED', message: 'SECRET.TOKEN.VALUE' } })), KEY), (e: Error) => /HTTP 403 OPERATION_NOT_ALLOWED/.test(e.message) && !/SECRET/.test(e.message));
  await assert.rejects(createKeyByApi(api(answer(201, { keyId: ID, externalName: 'other', purpose: KEY.purpose })), KEY), /different key/);
  await assert.rejects(createKeyByApi(api(answer(302, {})), KEY), /HTTP 302/);
});

test('keys are made only when the tenant and its vault caller exist; otherwise the step carries on as before', async () => {
  const kms = loadTown('faithchain').kms;
  const st = { tenant: true, callers: ['e1-vault'], keys: {} as Record<string, string> };
  const asked: string[] = []; let minted = 0;
  const f = (async (_u: string, init: RequestInit) => { const b = JSON.parse(String(init.body)); asked.push(b.externalName); return answer(201, { keyId: ID, externalName: b.externalName, purpose: b.purpose }); }) as unknown as typeof fetch;
  const base = { run: () => '', kms, id: 'e1', baseUrl: 'https://kms.example', keys: [KEY], fetch: f, mint: () => { minted++; return 't.t.t'; } };
  assert.deepEqual(await makeKeysByApi({ ...base, state: { ...st, keys: { [KEY.name]: ID } } }), { made: [] });
  assert.equal(minted, 0, 'nothing missing: no token is minted');
  assert.equal((await makeKeysByApi({ ...base, state: { ...st, tenant: false } })).made, null);
  assert.equal((await makeKeysByApi({ ...base, state: { ...st, callers: [] } })).made, null);
  assert.equal((await makeKeysByApi({ ...base, baseUrl: undefined, state: st })).made, null);
  assert.equal(minted, 0);
  const r = await makeKeysByApi({ ...base, state: st });
  assert.deepEqual(r.made, [{ name: KEY.name, keyId: ID, existed: false }]);
  assert.deepEqual(asked, [KEY.name]);
  const refused = await makeKeysByApi({ ...base, state: st, fetch: (async () => answer(403, { error: { code: 'OPERATION_NOT_ALLOWED' } })) as unknown as typeof fetch });
  assert.equal(refused.made, null);
});
