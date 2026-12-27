import { expect, it, vi } from 'vitest';
import { emailHash } from '../lib/kv-indexer';
import { matchingSignInEmail } from './sign-in-email';

const owner = 'eip155:3432073:0x' + 'a'.repeat(40);
const address = 'member@example.invalid';
function session(id: string, role = 'custody-grade', kind = 'oidc') {
  const payload = { sub: owner, principal: { id, kind, role } };
  return 'fixture.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.fixture';
}

it('checks the fresh email before reading saved data and restores only a matching address', async () => {
  const token = session('email#' + await emailHash(address));
  const saved = vi.fn(async () => ['other@example.invalid', address]);
  expect(await matchingSignInEmail(token, owner, ' MEMBER@example.invalid ', saved)).toBe(address);
  expect(saved).not.toHaveBeenCalled();
  expect(await matchingSignInEmail(token, owner, 'other@example.invalid', saved)).toBe(address);
  expect(await matchingSignInEmail(token, owner, undefined, async () => ['other@example.invalid'])).toBeUndefined();
  expect(await matchingSignInEmail(token, owner, undefined, async () => { throw Error('offline'); })).toBeUndefined();
});

it('skips private lookups for a different owner or sign-in method and malformed hints', async () => {
  const saved = vi.fn(async () => [address]);
  const id = 'email#' + await emailHash(address);
  for (const token of ['invalid',session('google#42'),session(id, 'login-grade'),session(id,'custody-grade','passkey')]) {
    expect(await matchingSignInEmail(token, owner, address, saved)).toBeUndefined();
  }
  expect(await matchingSignInEmail(session(id), owner.replace('3432073', '123'), address, saved)).toBeUndefined();
  expect(saved).not.toHaveBeenCalled();
});
