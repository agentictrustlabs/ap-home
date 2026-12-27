import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../csrf', () => ({ ensureCsrfToken: async () => 'csrf-fixture', resetCsrf: vi.fn() }));
import { resetCsrf } from '../csrf';
import { forgetEstateCredentials, requestEstateCredentials } from './estate-credentials-client';

const member = { held: true, standing: 'valid', validUntil: '2027-12-25T10:00:00.000Z' };
const email = { held: true, standing: 'valid', validUntil: '2027-01-24T10:00:00.000Z' };
let calls: Array<{ url: string; headers: Record<string, string>; body: unknown }>;
let answer: (n: number) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;

beforeEach(() => {
  calls = [];
  forgetEstateCredentials();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    const a = await answer(calls.length);
    return new Response(JSON.stringify(a.body), { status: a.status });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('the one request for the estate’s credentials', () => {
  it('asks this Home, with the session and the form token, and sends no address or receipt from the browser', async () => {
    answer = () => ({ status: 200, body: { enabled: true, emailOffered: true, results: { member, email } } });
    expect(await requestEstateCredentials('session-a')).toEqual({ kind: 'ready', emailOffered: true, member, email });
    expect(calls).toEqual([{ url: '/connect/estate-credentials', body: { action: 'connect' },
      headers: { authorization: 'Bearer session-a', 'content-type': 'application/json', 'X-CSRF-Token': 'csrf-fixture' } }]);
  });
  it('is one request when sign-in and the Credentials page both ask', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    answer = async () => { await held; return { status: 200, body: { enabled: true, emailOffered: true, results: { member, email } } }; };
    const afterSignIn = requestEstateCredentials('session-a', 'connect');
    const pageOpens = requestEstateCredentials('session-a', 'connect', 5_000);
    release();
    expect(await pageOpens).toEqual(await afterSignIn);
    // And the page opening a moment later uses that answer.
    await requestEstateCredentials('session-a', 'connect', 5_000);
    expect(calls).toHaveLength(1);
    // A later ask without an age (the Check again button, the pending check) asks again.
    await requestEstateCredentials('session-a', 'connect');
    expect(calls).toHaveLength(2);
  });
  it('does not keep the refusal of the request made at sign-in, before the vault is ready (spec 466 L7)', async () => {
    answer = (n) => n === 1 ? { status: 409, body: { error: 'credential_vault_grant_required' } }
      : { status: 200, body: { enabled: true, emailOffered: true, results: { member, email } } };
    expect(await requestEstateCredentials('session-a', 'connect', 0, true)).toEqual({ kind: 'blocked', reason: 'renew-grant' });
    // Nothing was kept: the page's own request (a recent answer would be reused) asks again and shows the views.
    expect(await requestEstateCredentials('session-a', 'connect', 5_000)).toMatchObject({ kind: 'ready' });
    expect(calls).toHaveLength(2);
    // A returning person's early request IS the answer: it is kept and reused.
    forgetEstateCredentials();
    answer = () => ({ status: 200, body: { enabled: true, emailOffered: true, results: { member, email } } });
    await requestEstateCredentials('session-b', 'connect', 0, true);
    await requestEstateCredentials('session-b', 'connect', 5_000);
    expect(calls).toHaveLength(3);
  });
  it('never lets a read stand in for a connection', async () => {
    answer = () => ({ status: 200, body: { enabled: true, emailOffered: false, results: { member: { held: false } } } });
    await requestEstateCredentials('session-a', 'status');
    await requestEstateCredentials('session-a', 'connect', 5_000);
    expect(calls.map((c) => c.body)).toEqual([{ action: 'status' }, { action: 'connect' }]);
  });
  it('never shows one session’s read to another', async () => {
    answer = (n) => ({ status: 200, body: { enabled: true, emailOffered: false, results: { member: n === 1 ? member : { held: false } } } });
    await requestEstateCredentials('session-a');
    expect(await requestEstateCredentials('session-b', 'connect', 60_000)).toEqual({ kind: 'ready', emailOffered: false, member: { held: false } });
    expect(calls.map((c) => c.headers.authorization)).toEqual(['Bearer session-a', 'Bearer session-b']);
  });
  it('says what kind of answer it got, and treats anything unreadable as not known', async () => {
    const cases: Array<[number, unknown, unknown]> = [
      [404, { error: 'not_configured' }, { kind: 'off' }],
      [401, { error: 'unauthorized' }, { kind: 'gate', gate: 'signed-out' }],
      [403, { error: 'custody_required' }, { kind: 'gate', gate: 'custody' }],
      [409, { error: 'credential_vault_grant_required' }, { kind: 'blocked', reason: 'renew-grant' }],
      [503, { error: 'unavailable' }, { kind: 'blocked', reason: 'unavailable' }],
      [200, { enabled: true, results: {} }, { kind: 'blocked', reason: 'unavailable' }],
      [200, { enabled: true, emailOffered: true, results: { member } }, { kind: 'ready', emailOffered: false, member }],
    ];
    for (const [status, body, expected] of cases) {
      forgetEstateCredentials();
      answer = () => ({ status, body });
      expect(await requestEstateCredentials('session-a')).toEqual(expected);
    }
    forgetEstateCredentials();
    vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
    expect(await requestEstateCredentials('session-a')).toEqual({ kind: 'blocked', reason: 'unavailable' });
  });
  it('gets a new form token once when the old one is refused', async () => {
    answer = (n) => n === 1 ? { status: 403, body: { error: 'csrf invalid' } } : { status: 200, body: { enabled: true, emailOffered: false, results: { member } } };
    expect(await requestEstateCredentials('session-a')).toMatchObject({ kind: 'ready' });
    expect(resetCsrf).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
  });
});
