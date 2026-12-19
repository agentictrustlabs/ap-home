// D-P0-1. No key generation, provider client, credential or remote request.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareSubject, parseTestIdentity } from './verify-custody-derivation.mjs';

const fixture = {
  chainId: 10001,
  readChainId: async () => 10001,
  localAddress: async () => '0x1111111111111111111111111111111111111111' as const,
  remoteResponse: async () => Response.json({ address: await fixture.localAddress() }),
  accountFor: async () => '0x2222222222222222222222222222222222222222' as const,
};

test('a comparison needs two matching custodians and two matching Smart Agent results', async () => {
  assert.equal(await compareSubject(fixture), 'match');
  const other = '0x3333333333333333333333333333333333333333';
  assert.equal(await compareSubject({ ...fixture, remoteResponse: async () => Response.json({ address: other }) }), 'mismatch');
  let calls = 0;
  assert.equal(await compareSubject({ ...fixture, accountFor: async () => calls++ ? other : fixture.accountFor() }), 'mismatch');
});

test('mismatched chain, failed provider, ambiguous result or unavailable prediction never count as evidence', async () => {
  const valid = await fixture.localAddress();
  let subjectReads = 0;
  assert.equal(await compareSubject({ ...fixture, chainId: 10002, localAddress: async () => { subjectReads++; return valid; } }), 'inconclusive');
  assert.equal(subjectReads, 0);
  for (const response of [Response.json({ address: valid }, { status: 403 }), Response.json({}), new Response('unreadable'),
    Response.json({ address: 'invalid' }), Response.json({ address: '0x' + '0'.repeat(40) }),
    Response.json({ address: valid, publicKeyAddress: await fixture.accountFor() })]) {
    assert.equal(await compareSubject({ ...fixture, remoteResponse: async () => response }), 'inconclusive');
  }
  const unavailable = async (): Promise<never> => { throw new Error('private-marker'); };
  for (const port of ['localAddress', 'remoteResponse', 'accountFor', 'readChainId']) {
    assert.equal(await compareSubject({ ...fixture, [port]: unavailable }), 'inconclusive');
  }
});

test('the CLI with no configuration exits incomplete and prints no arguments', () => {
  const file = fileURLToPath(new URL('./verify-custody-derivation.mts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', 'tsx', file, 'private-marker', 'synthetic-subject'],
    { env: { TSX_DISABLE_CACHE: '1' }, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /incomplete/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-marker|synthetic-subject/);
});

test('accepts only a test subject and an optional nonnegative rotation', () => {
  const testIdentity = { iss: 'https://test.example', sub: 'fixture' };
  assert.deepEqual(parseTestIdentity(JSON.stringify(testIdentity)), { ...testIdentity, rotation: 0 });
  for (const bad of [{ iss: ' ' }, { sub: '' }, { rotation: -1 }, { rotation: '0' }, { extra: 'private' }]) {
    assert.equal(parseTestIdentity(JSON.stringify({ ...testIdentity, ...bad })), undefined);
  }
});
