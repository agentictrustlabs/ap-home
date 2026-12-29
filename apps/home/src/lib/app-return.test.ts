import { beforeEach, describe, expect, it, vi } from 'vitest';
import { afterSetup, forgetAppRequest, keepAppRequest, waitingAppRequest } from './app-return';

const REQUEST = '/?client_id=church&redirect_uri=https%3A%2F%2Fchurch.example%2F&code_challenge=c1&state=s1';
const store = new Map<string, string>();
const at = (path: string) => { const u = new URL(path, 'https://home.example'); vi.stubGlobal('window', { location: { origin: u.origin, pathname: u.pathname, search: u.search } }); };
beforeEach(() => { store.clear(); vi.useRealTimers();
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }); });

describe('an app that waits for a person to get an account', () => {
  it('is returned to once, after setup, without asking again which agent to use', () => {
    at(REQUEST); keepAppRequest(); at('/');
    expect(waitingAppRequest()).toBe(REQUEST);
    expect(afterSetup()).toBe(REQUEST);
    expect(store.get('ap_chooser:s1')).toBe('1');
    expect([waitingAppRequest(), afterSetup()]).toEqual([null, '/']);
  });
  it('is found when a person who is already privately signed in opens the request', () => {
    at(REQUEST); expect(waitingAppRequest()).toBe(REQUEST);
  });
  it('is forgotten when declined, when old, and when a later sign-in has none', () => {
    at(REQUEST); keepAppRequest(); at('/'); forgetAppRequest(); expect(waitingAppRequest()).toBeNull();
    at(REQUEST); keepAppRequest(); at('/'); vi.useFakeTimers({ now: Date.now() + 16 * 60_000 }); expect(waitingAppRequest()).toBeNull(); vi.useRealTimers();
    at(REQUEST); keepAppRequest(); at('/'); keepAppRequest(); expect(waitingAppRequest()).toBeNull();
  });
  it('is only ever a request at this Home’s own address', () => {
    at('/');
    for (const path of ['https://evil.example/?client_id=a&redirect_uri=b&code_challenge=c', '//evil.example/?client_id=a&redirect_uri=b&code_challenge=c', '/\\evil.example/?client_id=a&redirect_uri=b&code_challenge=c', 'javascript:alert(1)', '/settings', 7]) {
      store.set('ap:app-request', JSON.stringify({ path, at: Date.now() }));
      expect([path, afterSetup()]).toEqual([path, '/']);
    }
  });
});
