import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesReviewedPin } from './lib/faithnet-security-lock.mts';

test('release comparison binds the reviewed URL, bytes and complete RFC set', () => {
  const a = 'https://www.rfc-editor.org/rfc/rfc9325';
  const b = 'https://www.rfc-editor.org/rfc/rfc8725';
  const pin = { sourceUri: a + '.txt', sourceDigest: 'sha256:' + 'a'.repeat(64), securityBcp: [a, b] };
  assert.ok(matchesReviewedPin({ ...pin, securityBcp: [b, a] }, pin));
  for (const changed of [undefined, { ...pin, sourceUri: b + '.txt' },
      { ...pin, sourceDigest: 'sha256:' + 'b'.repeat(64) }, { ...pin, securityBcp: [a] },
      { ...pin, securityBcp: [a, a] }, { ...pin, securityBcp: [a, 'https://www.rfc-editor.org/rfc/rfc9700'] }]) {
    assert.equal(matchesReviewedPin(changed, pin), false);
  }
});
