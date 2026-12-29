import { describe, expect, it } from 'vitest';
import { approvedRedirect, checkReview, consentInput } from './workspace-consent';
const state = 'b'.repeat(43), code = '0x' + 'a'.repeat(64);
const uri = 'https://workspace.test/auth/callback';
const query = new URLSearchParams({ client_id: 'client', redirect_uri: uri, code_challenge: state,
  code_challenge_method: 'S256', session_key: '0x' + 'e'.repeat(40), state }).toString();
const request = consentInput(query).request!;
const redirect = uri + '?state=' + state + '&code=' + code;
describe('Home workspace consent', () => {
  it('only permits withdrawal without a full request', () => {
    expect(consentInput('?client_id=client').request).toBeNull();
    for (const extra of ['&state=' + state, '&other=x', '&client_id=client'])
      expect(() => consentInput(query + extra)).toThrow();
    expect(() => consentInput(query.replace('S256', 'plain'))).toThrow();
  });
  it('checks the review and its expiry before approval', () => {
    const address = (v: string) => '0x' + v.repeat(40);
    const review = { clientName: 'Client', workspace: address('a'), governor: address('b'), owner: address('c'),
      actions: ['read'], expires: 120, review: code, origin: 'https://workspace.test' };
    expect(checkReview(request, review, 10_000)).toEqual(review);
    expect(() => checkReview(request, review, 120_000)).toThrow();
    expect(() => checkReview(request, { ...review, origin: 'https://elsewhere.test' }, 10_000)).toThrow();
  });
  it('returns only through the exact consented callback with matching state', () => {
    expect(approvedRedirect(request, { redirect })).toBe(redirect);
    for (const other of [redirect + '&state=' + state, redirect + '#secret', redirect + '&more=1',
      redirect.replace(state, 'bad'), redirect.replace(uri, uri + '/x'), redirect.replace('workspace', 'evil'),
      redirect.replace('workspace', 'evil@workspace'), redirect.replace(code, 'bad')])
      expect(() => approvedRedirect(request, { redirect: other })).toThrow();
  });
});
