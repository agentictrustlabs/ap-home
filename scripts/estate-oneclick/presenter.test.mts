import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePresenterState, presenterCommands, presenterPlan, presenterToml, presenterWork, withPresenter, type PresenterState } from './presenter.mts';
const p = presenterPlan('hope'), ID = '01a2ae10-eaa3-7821-92d7-cc25420dd26a';
const caller = { subject: 'hope-presenter', status: 'ACTIVE', operations: ['key-public-key', 'key-sign'], purposes: [p.purpose], signing: ['ES256_SHA256'] };
const st = (o: Partial<PresenterState> = {}): PresenterState => ({ tenant: 'ACTIVE', keys: [ID], callers: [caller], ...o });
test('makes only what is absent', () => {
  assert.deepEqual(presenterWork(st(), p), { keyId: ID, bind: false });
  assert.deepEqual(presenterWork(st({ keys: [], callers: [] }), p), { bind: true });
});
test('stops at anything there that is not exactly the plan', () => {
  for (const bad of [{ tenant: null }, { keys: [ID, ID] }, { callers: [caller, caller] }, { callers: [{ ...caller, purposes: ['*'] }] }, { callers: [{ ...caller, purposes: [p.purpose, 'issuer-key:x'] }] },
    { callers: [{ ...caller, signing: ['ES256_SHA256', 'ES256_ISSUE_SHA256'] }] }, { callers: [{ ...caller, subject: 'other' }] }, { callers: [{ ...caller, operations: ['key-create'] }] }])
    assert.throws(() => presenterWork(st(bad as never), p));
});
test('the caller is for one key, one purpose, with evidence', () => {
  const c = presenterCommands({ config: '/c', envFile: '/e', issuer: 'https://i.example' } as never, p);
  assert.match(c.bind, /--operations key-public-key,key-sign --purposes presentation-key:hope-home-1 --audiences presentation-key:hope-home-1 .*--signing-purposes ES256_SHA256 --require-authority-evidence/);
  assert.match(c.createKey, /--kind SIGNING --algorithm P256 --purpose presentation-key:hope-home-1/);
  assert.deepEqual(parsePresenterState('x\nPRESENTER ' + JSON.stringify(st()) + '\n'), st());
  assert.throws(() => parsePresenterState('nothing'));
});
test('the Worker is private, and the release file keeps its rows', () => {
  const t = presenterToml(p, { keyId: ID, publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }, kmsBaseUrl: 'https://k.example', chainId: 1, actor: '0x1', enforcers: {}, validator: '0x2', townEpoch: 'e', townFinality: 'f', releaseService: ID, runtimeTokenSha256: 'a', validFrom: 1, expiresAt: 2 });
  assert.match(t, /workers_dev = false\npreview_urls = false\nroutes = \[\]/);
  const row = { estate: 'hope', tokenHash: 'a', validFrom: 1, expiresAt: 2 }, base = { evidence: { a: 1 }, estates: [{ b: 2 }] };
  assert.deepEqual(withPresenter(withPresenter(base as never, row), { ...row, tokenHash: 'b' }), { ...base, presenters: [{ ...row, tokenHash: 'b' }] });
});
