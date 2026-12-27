import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { probeScope, scopeVerdict } from './evidence-scope-probe.mts';
import { RELEASE_PROBE_MESSAGE } from '../../apps/agent-runtime/src/evidence/release-signer.ts';

const input = { baseUrl: 'https://keys.example', tenantId: 'other-tenant-v1', callerToken: 'c'.repeat(48), evidenceToken: 'aaaa.bbbb.cccc', audience: 'key-service-issuance' };

test('the verdict is the key service’s fixed error code: scoped only on the tenant refusal', () => {
  assert.equal(scopeVerdict('AUTHORITY_EVIDENCE_TENANT_NOT_ALLOWED').verdict, 'scoped');
  assert.equal(scopeVerdict('KEY_NOT_FOUND').verdict, 'not-scoped');
  assert.equal(scopeVerdict(undefined).verdict, 'not-scoped');
  for (const code of ['SIGNING_PURPOSE_NOT_ALLOWED', 'AUTHORITY_EVIDENCE_INVALID', 'AUTHORITY_EVIDENCE_REQUIRED', 'UNAUTHENTICATED', 'RATE_LIMITED', 'HTTP_ERROR'])
    assert.equal(scopeVerdict(code).verdict, 'inconclusive', code);
});

test('one request, for a key that does not exist, as the other tenant’s caller, with the release signer’s probe evidence', async () => {
  const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const answer = (code: string, status: number): typeof fetch => async (url, init) => {
    seen.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array)) as Record<string, unknown> });
    return Response.json({ error: { code, message: 'fixed', requestId: 'r', retryable: false } }, { status });
  };
  assert.equal(await probeScope(input, answer('AUTHORITY_EVIDENCE_TENANT_NOT_ALLOWED', 403)), 'AUTHORITY_EVIDENCE_TENANT_NOT_ALLOWED');
  assert.equal(seen.length, 1);
  const [ask] = seen;
  assert.match(ask!.url, /^https:\/\/keys\.example\/v1\/keys\/[0-9a-f-]{36}\/sign$/);
  assert.equal(ask!.headers.get('authorization'), 'Bearer ' + input.callerToken);
  const text = JSON.stringify(ask!.body);
  assert.equal(ask!.headers.get('x-akcs-tenant-id'), input.tenantId);
  assert.ok(text.includes(input.evidenceToken) && text.includes('ES256_ISSUE_SHA256'));
  // The digest asked for is the probe message's: the one the release process wrote into the token.
  const digest = createHash('sha256').update(RELEASE_PROBE_MESSAGE).digest();
  assert.ok(text.includes(digest.toString('base64url')) || text.includes(digest.toString('hex')) || text.includes(digest.toString('base64')));
  assert.equal(await probeScope(input, answer('KEY_NOT_FOUND', 404)), 'KEY_NOT_FOUND');
  // A second run asks for another key id: no id is reused, and none is a real key's.
  assert.notEqual(seen[0]!.url, seen[1]!.url);
  await assert.rejects(probeScope(input, async () => { throw Error('down'); }), /probe_unavailable/);
  for (const bad of [{ baseUrl: 'http://keys.example' }, { tenantId: 'Other' }, { callerToken: 'short' }, { evidenceToken: 'not-a-jwt' }, { audience: '' }])
    await assert.rejects(probeScope({ ...input, ...bad }), /probe_not_configured/, JSON.stringify(bad));
});
