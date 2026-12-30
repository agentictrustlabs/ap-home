import { describe, expect, it } from 'vitest';
import { approvedRedirect, checkReview, consentInput, declinedRedirect, permissionGroups } from './workspace-consent';
const state = 'b'.repeat(43), code = '0x' + 'a'.repeat(64);
const uri = 'https://workspace.test/auth/callback';
const query = new URLSearchParams({ client_id: 'client', redirect_uri: uri, code_challenge: state,
  code_challenge_method: 'S256', session_key: '0x' + 'e'.repeat(40), state }).toString();
const request = consentInput(query).request!;
const redirect = uri + '?state=' + state + '&code=' + code;
describe('Home workspace consent', () => {
  it('summarizes only the registered permission groups without inferring extra actions', () => {
    expect(permissionGroups('client', ['client.events.search', 'client.events.view', 'client.reading-lists.change'])).toBe('events and reading lists');
    expect(permissionGroups('client', ['readStatus'])).toBe('read status');
  });
  it('only returns a denial to a paired, reviewed callback for the same account', () => {
    const owner = '0x' + 'c'.repeat(40);
    const review = { clientName: 'Client', workspace: '0x' + 'a'.repeat(40), governor: '0x' + 'b'.repeat(40), owner,
      actions: ['read'], expires: Math.floor(Date.now() / 1000) + 60, review: code, origin: 'https://workspace.test' };
    expect(declinedRedirect(request, review)).toBeNull();
    expect(declinedRedirect(request, review, review.workspace)).toBeNull();
    expect(declinedRedirect(request, review, owner)).toBe(uri + '?error=access_denied&state=' + state);
    expect(() => declinedRedirect(request, { ...review, expires: 1 }, owner)).toThrow();
    expect(() => declinedRedirect(request, { ...review, origin: 'https://other.test' }, owner)).toThrow();
  });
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
