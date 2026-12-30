import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appRequestPath, chooseAccount, afterSetup, forgetAppRequest, googleSetupPath, keepAppRequest, openWorkspaceReview,
  rememberGoogleSetup, setupApp, setupFeature, takeWorkspaceOwner, waitingAppRequest,
} from './app-return';

const client = { client_id: 'church', name: 'Church', delegate: '0x' + 'd'.repeat(40),
  redirect_uris: ['https://church.example/'], allowed_scopes: ['openid', 'agent'], allowed_delegation_templates: ['site-login'] };
vi.mock('./relying-clients', () => ({ primeRelyingClient: async (id: string) => id === 'church' ? client : null }));
const state = 'V'.repeat(22);
const REQUEST = '/?' + new URLSearchParams({ client_id: client.client_id, redirect_uri: client.redirect_uris[0]!,
  code_challenge: 'P'.repeat(43), code_challenge_method: 'S256', response_type: 'code', state, nonce: 'N'.repeat(22),
  agent_name: '', delegate: client.delegate, delegation_template: 'site-login', scope: 'openid agent' });
const store = new Map<string, string>();
const at = (path: string) => vi.stubGlobal('window', { location: new URL(path, 'https://home.example') });
const session = { agent: 'owner', method: 'google', expires: Math.floor(Date.now() / 1000) + 900 };
beforeEach(() => {
  store.clear();
  at('/');
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('an app waiting in this tab', () => {
  it('returns to the checked Home login once without asking again which agent to use', async () => {
    at(REQUEST);
    expect(waitingAppRequest('owner')).toBe(REQUEST);
    keepAppRequest('owner');
    at('/');
    expect(waitingAppRequest('owner')).toBe(REQUEST);
    expect(waitingAppRequest('different')).toBeNull();
    const target = await setupApp(REQUEST);
    expect(target?.label).toBe('Church');
    expect(afterSetup(target!)).toBe(REQUEST);
    expect(store.get('ap_chooser:' + state)).toBe('1');
    expect([waitingAppRequest('owner'), afterSetup()]).toEqual([null, '/']);
  });
  it('does not reuse a request on other routes, after refusal, expiry or a later sign-in', () => {
    at(REQUEST); keepAppRequest(); at('/security'); expect(waitingAppRequest('owner')).toBeNull();
    at('/'); forgetAppRequest(); expect(waitingAppRequest('owner')).toBeNull();
    at(REQUEST); keepAppRequest(); at('/'); vi.useFakeTimers({ now: Date.now() + 16 * 60_000 });
    expect(waitingAppRequest('owner')).toBeNull();
    at(REQUEST); keepAppRequest(); at('/'); keepAppRequest(); expect(waitingAppRequest('owner')).toBeNull();
  });
  it('returns to the app after "Use a different account", once the person has signed in again', () => {
    at(REQUEST + '&prompt=select_account');
    expect(chooseAccount()).toBe(true);
    expect(waitingAppRequest('owner')).toBeNull(); // never answered with the account that was already open
    keepAppRequest('other'); at('/');
    expect(chooseAccount()).toBe(false);
    expect(waitingAppRequest('other')).toBe(REQUEST);
  });
  it('accepts the sign-in a popup app sends, and ask-as-me only for an app registered for it', async () => {
    expect((await setupApp(REQUEST + '&mode=popup'))?.label).toBe('Church');
    const asking = REQUEST.replace('site-login', 'ask-as-me') + '&mode=popup';
    at(asking); keepAppRequest('owner'); at('/');
    expect(waitingAppRequest('owner')).toBe(asking);
    expect(await setupApp(asking)).toBeNull();
    client.allowed_delegation_templates.push('ask-as-me');
    try { expect((await setupApp(asking))?.path).toBe(asking); } finally { client.allowed_delegation_templates.pop(); }
  });
  it('offers an app without deployment only where the Home has it on and the app is registered for it', async () => {
    const asking = REQUEST.replace('site-login', 'ask-as-me'), c = client as typeof client & { reserved_records?: boolean; ask_delegate?: string };
    c.allowed_delegation_templates.push('ask-as-me'); c.reserved_records = true; c.ask_delegate = '0x' + 'e'.repeat(40);
    try {
      expect((await setupApp(asking))?.reserved).toBeUndefined();
      vi.stubEnv('NEXT_PUBLIC_RESERVED_APPS', '1');
      expect((await setupApp(asking))?.reserved).toBe(true);
      expect((await setupApp(REQUEST))?.reserved).toBeUndefined(); // another kind of permission still needs an account
      delete c.reserved_records;
      expect((await setupApp(asking))?.reserved).toBeUndefined();
    } finally { vi.unstubAllEnvs(); c.allowed_delegation_templates.pop(); delete c.reserved_records; delete c.ask_delegate; }
  });
  it('Seed Reader, as registered, is an app a new person can continue to', async () => {
    const { clientAllowsTemplate, getClient } = await import('./oidc-clients');
    const reader = getClient('seed-bible-reader')!;
    expect(clientAllowsTemplate(reader, 'ask-as-me')).toBe(true);
    for (const scope of ['openid', 'agent', 'profile']) expect(reader.allowed_scopes).toContain(scope);
  });
  it('rejects external, restricted, malformed, silent, unregistered and action requests', async () => {
    for (const path of [
      'https://evil.example' + REQUEST, '//evil.example' + REQUEST, '/\\evil.example' + REQUEST, 'javascript:alert(1)',
      '/workspace-access' + REQUEST.slice(1), REQUEST + '&session_key=aaa', REQUEST + '&prompt=none',
      REQUEST + '&then=action', REQUEST + '&mode=redirect', REQUEST.replace('site-login', 'act-as-me'), REQUEST + '&error=denied', REQUEST + '&client_id=church',
      REQUEST.replace('church', 'unknown'), REQUEST.replace('church.example', 'other.example'),
      REQUEST.replace(client.delegate, '0x' + '1'.repeat(40)), REQUEST.replace('site-login', 'org-create'),
      REQUEST.replace('S256', 'plain'), REQUEST.replace('P'.repeat(43), 'bad'), REQUEST.replace('openid+agent', 'openid+other'),
      REQUEST + '#redirect',
    ]) expect(await setupApp(path), path).toBeNull();
  });
});

describe('one sign-in with a separately reviewed workspace request', () => {
  const owner = '0x' + '1'.repeat(40);
  const fields = { workspace_key: '0x' + 'e'.repeat(40), workspace_redirect: 'https://church.example/auth/workspace/callback',
    workspace_state: 's'.repeat(43), workspace_challenge: 'w'.repeat(43) };
  const paired = REQUEST + '&' + new URLSearchParams(fields);
  it('resumes only a checked interactive client and sends only the workspace request to review', async () => {
    for (const agent of [owner, undefined]) {
      at(paired);
      keepAppRequest(agent);
      at('/');
      if (agent) expect(waitingAppRequest('other')).toBeNull();
      expect(waitingAppRequest(owner)).toBe(paired);
      const app = await setupApp(paired);
      const url = new URL(app!.workspaceReview!, 'https://home.example');
      expect(url.pathname).toBe('/workspace-access');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        client_id: client.client_id, redirect_uri: fields.workspace_redirect, session_key: fields.workspace_key,
        state: fields.workspace_state, code_challenge: fields.workspace_challenge, code_challenge_method: 'S256',
      });
      const replace = vi.fn();
      vi.stubGlobal('window', { location: { replace } });
      openWorkspaceReview(app!.workspaceReview!, owner);
      expect(replace).toHaveBeenCalledWith(app!.workspaceReview);
      at(app!.workspaceReview!);
      expect(takeWorkspaceOwner()).toBe(owner);
      expect(takeWorkspaceOwner()).toBeUndefined();
      at('/');
      expect(waitingAppRequest(owner)).toBeNull();
    }
  });
  it('rejects incomplete, malformed, unregistered and cross-origin alternatives without choosing setup', async () => {
    const change = (key: string, value?: string) => {
      const q = new URLSearchParams(paired.slice(2));
      if (value === undefined) q.delete(key); else q.set(key, value);
      return '/?' + q;
    };
    for (const path of [
      ...Object.keys(fields).map(k => change(k)), paired + '&workspace_state=extra', paired + '&mode=popup',
      paired + '&prompt=none', change('client_id', 'other'), change('redirect_uri', 'https://church.example/other'),
      change('delegate'), change('delegate', owner), change('delegation_template', 'ask-as-me'),
      change('delegation_template', 'workspace-join'), change('workspace_key', '0x' + '0'.repeat(40)),
      change('workspace_redirect', 'http://church.example/return'), change('workspace_redirect', 'https://church.example.evil/'),
      change('workspace_redirect', client.redirect_uris[0]), change('workspace_redirect', fields.workspace_redirect + '?then=other'),
      change('workspace_state', state), change('workspace_state', fields.workspace_challenge),
      change('workspace_challenge', 'P'.repeat(43)), change('workspace_challenge', 'bad'),
    ]) expect(await setupApp(path), path).toBeNull();
    at(paired + '&prompt=none'); keepAppRequest(); at('/');
    expect(waitingAppRequest(owner)).toBeNull();
  });
  it('never uses the companion for a regular grant, after setup, or in a Google deployment return', async () => {
    const app = await setupApp(paired);
    expect(appRequestPath(paired)).toBeNull();
    expect(afterSetup(app!)).toBe('/');
    expect(() => rememberGoogleSetup(session, 'epoch', app!)).toThrow();
    store.set('ap:google-setup', JSON.stringify({ ...session, epoch: 'epoch', path: paired, at: Date.now() }));
    expect(googleSetupPath(session, 'epoch')).toBeNull();
  });
  it('discards a changed or expired review return', async () => {
    const app = (await setupApp(paired))!;
    for (const different of [true, false]) {
      vi.stubGlobal('window', { location: { replace: vi.fn() } });
      openWorkspaceReview(app.workspaceReview!, owner);
      at(app.workspaceReview! + (different ? '&extra=1' : ''));
      if (!different) vi.useFakeTimers({ now: Date.now() + 60_000 });
      expect(takeWorkspaceOwner()).toBeUndefined();
      at(app.workspaceReview!);
      expect(takeWorkspaceOwner()).toBeUndefined();
    }
  });
});

describe('one Google approval and the same active agent', () => {
  it('resumes a local feature only on the initial, clean Home return', () => {
    const target = setupFeature('/naming')!;
    rememberGoogleSetup(session, 'epoch', target);
    expect(googleSetupPath(session, 'epoch')).toBe('/naming');
    at('/?error=access_denied'); expect(googleSetupPath(session, 'epoch')).toBeNull();
    at('/'); expect(googleSetupPath(session, 'other')).toBeNull();
    expect(googleSetupPath({ ...session, agent: 'other' }, 'epoch')).toBeNull();
    expect(googleSetupPath({ ...session, method: 'email' }, 'epoch')).toBeNull();
    expect(googleSetupPath({ ...session, expires: session.expires + 1 }, 'epoch')).toBeNull();
    expect(afterSetup(target)).toBe('/naming');
    expect(googleSetupPath(session, 'epoch')).toBeNull();
    expect(afterSetup({ path: '/naming?confirm=1', label: 'bad' })).toBe('/');
  });
  it('keeps a checked login through the provider visit, then expires it', async () => {
    const target = await setupApp(REQUEST);
    rememberGoogleSetup(session, 'epoch', target!);
    expect(googleSetupPath(session, 'epoch')).toBe(REQUEST);
    vi.useFakeTimers({ now: Date.now() + 301_000 });
    expect(googleSetupPath(session, 'epoch')).toBeNull();
  });
});
