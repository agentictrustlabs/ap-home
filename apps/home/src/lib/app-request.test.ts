import { describe, it, expect, vi } from 'vitest';
import { appRequestOf, rememberAppRequest, takeAppRequestReturn } from './app-request';
import { whitelabel } from '../whitelabel/config';
const whitelabelApp = () => whitelabel.relyingApps.find((a) => a.redirect_uris.length > 0)!;

describe('an app\'s one request', () => {
  it('is a friend act on Contacts named by an app, with the friend as the app named them', () => {
    expect(appRequestOf({ pathname: '/contacts', search: '?add=0xabc&from=seed-reader&name=Ruth' })).toEqual({ act: 'add', name: 'Ruth', from: 'seed-reader' });
    expect(appRequestOf({ pathname: '/contacts', search: '?remove=0xabc&from=seed-reader' })).toEqual({ act: 'remove', name: null, from: 'seed-reader' });
  });
  it('is the same act on Friends, the page Contacts became', () => {
    expect(appRequestOf({ pathname: '/friends', search: '?add=0xabc&from=seed-reader' })).toEqual({ act: 'add', name: null, from: 'seed-reader' });
  });
  it('is nothing without an app, without an act, or elsewhere', () => {
    expect(appRequestOf({ pathname: '/contacts', search: '?add=0xabc' })).toBeNull();
    expect(appRequestOf({ pathname: '/contacts', search: '?from=seed-reader' })).toBeNull();
    expect(appRequestOf({ pathname: '/', search: '?add=0xabc&from=seed-reader' })).toBeNull();
    // a profile change an app proposed is one too — signing in comes back to it
    expect(appRequestOf({ pathname: '/profile-update', search: '?p=abc&from=seed-reader' })).toEqual({ act: 'profile', name: null, from: 'seed-reader' });
    expect(appRequestOf({ pathname: '/profile-update', search: '?from=seed-reader' })).toBeNull();
    expect(appRequestOf({ pathname: '/friend-invitation', search: '?t=abc&from=seed-reader' })).toEqual({ act: 'invitation', name: null, from: 'seed-reader' });
    expect(appRequestOf({ pathname: '/friend-invitation', search: '?from=seed-reader' })).toBeNull();
  });
});

it('keeps an app membership approval focused through sign-in',()=>{
 expect(appRequestOf({pathname:'/organization-invitation',search:'?org=0xabc&from=family-field-join'})).toEqual({act:'membership',name:null,from:'family-field-join'});
 expect(appRequestOf({pathname:'/organization-invitation',search:'?org=0xabc'})).toBeNull();
 expect(appRequestOf({pathname:'/household-setup',search:'?from=family-field&attempt=abc&name=The%20Rivera%20family'})).toEqual({act:'household',name:'The Rivera family',from:'family-field'});
 expect(appRequestOf({pathname:'/household-setup',search:'?from=family-field'})).toBeNull();
});

describe('the household steward invitation is an app request', () => {
  it('names the act and comes back to the page after sign-in', () => {
    expect(appRequestOf({ pathname: '/household-steward-invitation', search: '?household=0x1&person=0x2&name=Barbara&from=family-field' })).toEqual({ act: 'steward', name: 'Barbara', from: 'family-field' });
  });
});

it('returns a wallet consent request with its private fragment intact after sign-in', () => {
  const location = { pathname: '/wallet-record', search: '?from=myorgwallet', hash: '#request=test' };
  const data = new Map<string, string>();
  vi.stubGlobal('window', { location });
  vi.stubGlobal('sessionStorage', { setItem: (k: string, v: string) => data.set(k, v), getItem: (k: string) => data.get(k), removeItem: (k: string) => data.delete(k) });
  try {
    expect(appRequestOf()?.act).toBe('wallet-record');
    rememberAppRequest();
    expect(takeAppRequestReturn()).toBe('/wallet-record?from=myorgwallet#request=test');
    expect(takeAppRequestReturn()).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});

describe('Salt Exchange Networking approval', () => {
  const path = '/approve-networking?app=saltexchange';
  const location = { pathname: '/approve-networking', search: '?app=saltexchange', hash: '#untrusted' };

  it('returns only to the fixed approval page once after sign-in', async () => {
    vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'faithnet.me');
    vi.resetModules();
    try {
      const request = await import('./app-request');
      const data = new Map<string, string>();
      vi.stubGlobal('window', { location });
      vi.stubGlobal('sessionStorage', { setItem: (k: string, v: string) => data.set(k, v), getItem: (k: string) => data.get(k), removeItem: (k: string) => data.delete(k) });
      expect(request.appRequestOf()).toEqual({ act: 'networking', from: 'saltexchange', name: null });
      request.rememberAppRequest();
      expect(request.takeAppRequestReturn()).toBe(path);
      expect(request.takeAppRequestReturn()).toBeNull();
      for (const search of ['', '?app=other', '?app=saltexchange&app=other', '?app=saltexchange&next=https://example.org']) {
        expect(request.appRequestOf({ ...location, search })).toBeNull();
        data.set('ap-app-request-return', location.pathname + search);
        expect(request.takeAppRequestReturn()).toBeNull();
      }
      for (const invalid of ['//example.org' + path, 'https://example.org' + path, path + '#redirect']) {
        data.set('ap-app-request-return', invalid);
        expect(request.takeAppRequestReturn()).toBeNull();
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('does not resume a Salt Exchange request on a different estate', async () => {
    vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'impact-agent.me');
    vi.resetModules();
    try {
      const request = await import('./app-request');
      vi.stubGlobal('sessionStorage', { getItem: () => path, removeItem: vi.fn() });
      expect(request.appRequestOf(location)).toBeNull();
      expect(request.takeAppRequestReturn()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe('an app asking a person to choose a public name', () => {
  const app = whitelabelApp();
  const search = '?' + new URLSearchParams({ app: app.client_id, return: app.redirect_uris[0]!, suggest: 'sam-rider' });
  it('is a request only from a registered app with one of its own return addresses', () => {
    expect(appRequestOf({ pathname: '/naming', search })).toEqual({ act: 'naming', name: null, from: app.client_id });
    expect(appRequestOf({ pathname: '/naming', search: '' })).toBeNull();
    expect(appRequestOf({ pathname: '/naming', search: '?' + new URLSearchParams({ app: app.client_id, return: 'https://elsewhere.example/' }) })).toBeNull();
    expect(appRequestOf({ pathname: '/naming', search: '?' + new URLSearchParams({ app: 'no-such-app', return: app.redirect_uris[0]! }) })).toBeNull();
  });
  it('comes back with its parameters after a sign-in that returned to the front door', () => {
    const data = new Map<string, string>();
    vi.stubGlobal('window', { location: { pathname: '/naming', search, hash: '' } });
    vi.stubGlobal('sessionStorage', { setItem: (k: string, v: string) => data.set(k, v), getItem: (k: string) => data.get(k), removeItem: (k: string) => data.delete(k) });
    try {
      rememberAppRequest();
      expect(takeAppRequestReturn()).toBe('/naming' + search);
      expect(takeAppRequestReturn()).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('one OK for a name chosen in an app', () => {
  const app = whitelabelApp();
  const search = '?' + new URLSearchParams({ app: app.client_id, return: app.redirect_uris[0]!, name: 'sam-rider' });
  it('is the same act, and comes back to the same sheet after a sign-in', () => {
    expect(appRequestOf({ pathname: '/approve-name', search })).toEqual({ act: 'naming', name: 'sam-rider', from: app.client_id });
    expect(appRequestOf({ pathname: '/approve-name', search: '?' + new URLSearchParams({ app: app.client_id, return: 'https://elsewhere.example/', name: 'sam-rider' }) })).toBeNull();
    expect(appRequestOf({ pathname: '/approve-name', search: '?' + new URLSearchParams({ app: app.client_id, return: app.redirect_uris[0]! }) })).toBeNull();
    const data = new Map<string, string>();
    vi.stubGlobal('window', { location: { pathname: '/approve-name', search, hash: '' } });
    vi.stubGlobal('sessionStorage', { setItem: (k: string, v: string) => data.set(k, v), getItem: (k: string) => data.get(k), removeItem: (k: string) => data.delete(k) });
    try {
      rememberAppRequest();
      expect(takeAppRequestReturn()).toBe('/approve-name' + search);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('one OK for a profile change typed in an app', () => {
  const app = whitelabelApp();
  const search = '?' + new URLSearchParams({ app: app.client_id, return: app.redirect_uris[0]!, name: 'Sam Rider' });
  it('is a profile act, and comes back to the same sheet after a sign-in', () => {
    expect(appRequestOf({ pathname: '/approve-profile', search })).toEqual({ act: 'profile', name: null, from: app.client_id });
    expect(appRequestOf({ pathname: '/approve-profile', search: '?' + new URLSearchParams({ app: app.client_id, return: 'https://elsewhere.example/', name: 'Sam Rider' }) })).toBeNull();
    expect(appRequestOf({ pathname: '/approve-profile', search: '?' + new URLSearchParams({ app: app.client_id, return: app.redirect_uris[0]! }) })).toBeNull();
    const data = new Map<string, string>();
    vi.stubGlobal('window', { location: { pathname: '/approve-profile', search, hash: '' } });
    vi.stubGlobal('sessionStorage', { setItem: (k: string, v: string) => data.set(k, v), getItem: (k: string) => data.get(k), removeItem: (k: string) => data.delete(k) });
    try {
      rememberAppRequest();
      expect(takeAppRequestReturn()).toBe('/approve-profile' + search);
    } finally { vi.unstubAllGlobals(); }
  });
});
