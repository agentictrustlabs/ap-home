import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from 'vitest';
import { generateBrokerKeypair, mintIdToken } from '@agenticprimitives/connect';
import { faithnetNetwork, networkHost, origin } from '@ap-home/shared/network-mandate';
import { resolveOrigin } from '../_lib/origin';
import { getServer } from '../_lib/server-broker';
import { recordSignout } from '../_lib/signout-time';
import { onRequestPost } from './app-invite';
import { callerFromInviteAuth } from './org-invite';

vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_CONNECT_DOMAIN', 'faithnet.me'));
afterAll(() => vi.unstubAllEnvs());

// The app-invite MAILER and the login token a registered app holds after its people sign in with their own Home
// (social or passkey). That token carries its flow's nonce. Spec 445 D5 refuses a nonce-bearing id_token as an API
// bearer; the mailer opts in to a FRESH login token, because it only mails a link on an origin registered for that
// same client. Every other caller of callerFromInviteAuth (org membership) keeps D5.
const PERSON = '0x3a7bc77ef3d65f2c520cd56cd76c2e1423f20753';
const base = 'https://home.test/connect/app-invite/email';
const WORKBENCH = 'https://isl-workbench.faithnet.io/#/invite/abc';

function makeKV() {
  const m = new Map<string, string>();
  return {
    m,
    async get(k: string) { return m.get(k) ?? null; },
    async put(k: string, v: string) { m.set(k, v); },
    async incr(k: string) {
      const next = Number(m.get(k) ?? 0) + 1;
      m.set(k, String(next));
      return next;
    },
    async delete(k: string) { m.delete(k); },
    async list() { return { keys: [...m.keys()].map((name) => ({ name })), list_complete: true }; },
  };
}

let env: any;
let iss: string;

async function idToken(opts: { nonce?: string; ageSec?: number; aud?: string; person?: string } = {}): Promise<string> {
  const { signer } = await getServer(env);
  const now = Date.now() - (opts.ageSec ?? 0) * 1000;
  return mintIdToken(
    { iss, sub: `eip155:34348:${opts.person ?? PERSON}` as any, aud: opts.aud ?? 'skills-app', ttlSeconds: 7200, ...(opts.nonce ? { nonce: opts.nonce } : {}), now: () => now },
    signer,
  );
}

const postAt = (body: unknown, bearer: string | null, from: string | undefined, at: string) =>
  onRequestPost({
    request: new Request(at, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(from ? { origin: from } : {}),
      },
      body: JSON.stringify(body),
    }),
    env,
  } as any);
const post = (body: unknown, bearer: string | null, from?: string) => postAt(body, bearer, from, base);
const caller = (bearer: string, opts?: Parameters<typeof callerFromInviteAuth>[2]) =>
  callerFromInviteAuth(env, new Request(base, { method: 'POST', headers: { authorization: `Bearer ${bearer}` } }), opts);

beforeAll(async () => {
  const kp = await generateBrokerKeypair('ES256');
  env = {
    AUTH_CODES: makeKV(),
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)),
    BROKER_KID: 'test-broker',
    DEMO_SSO_AUD: 'demo-sso',
    RPC_URL: 'http://localhost:0',
  };
  iss = resolveOrigin(new Request(base), env);
});

describe('/connect/app-invite/email and the login token', () => {
  it('a token with no nonce is accepted, as before', async () => {
    const r = await post({ email: 'reader@example.org', returnUrl: WORKBENCH, name: 'ISL evaluation workbench' }, await idToken());
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true });
  });

  it("a fresh LOGIN token (the app's sign-in, with its nonce) is accepted by the mailer", async () => {
    const r = await post({ email: 'reader@example.org', returnUrl: WORKBENCH, name: 'ISL evaluation workbench' }, await idToken({ nonce: 'n-123', ageSec: 120 }));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, appName: 'Skills' });
  });

  it('a STALE login token is refused (older than an hour)', async () => {
    const r = await post({ email: 'reader@example.org', returnUrl: WORKBENCH }, await idToken({ nonce: 'n-123', ageSec: 2 * 3600 }));
    expect(r.status).toBe(401);
  });

  it("the link must still be on an origin registered for the token's own client", async () => {
    const r = await post({ email: 'reader@example.org', returnUrl: 'https://elsewhere.example/x' }, await idToken({ nonce: 'n-123', ageSec: 60 }));
    expect(r.status).toBe(400);
  });

  it('a token for an unknown client is refused', async () => {
    const r = await post({ email: 'reader@example.org', returnUrl: WORKBENCH }, await idToken({ nonce: 'n-123', aud: 'no-such-client' }));
    expect(r.status).toBe(401);
  });

  it('D5 still holds for every other caller: org membership refuses a login token, takes a nonce-less one', async () => {
    expect(await caller(await idToken({ nonce: 'n-123', ageSec: 60 }))).toBeNull();
    // Org-membership routes take an app's token only for an app whose curated entry lists `org-invite` (uupg-tracker).
    expect(await caller(await idToken({ aud: 'uupg-tracker' }))).toMatchObject({ person: PERSON, clientId: 'uupg-tracker' });
    expect(await caller(await idToken({ nonce: 'n-123', ageSec: 60 }), { acceptLoginToken: true, appRoute: 'app-invite' })).toMatchObject({ person: PERSON, clientId: 'skills-app' });
  });
  it('an app not listed for a route is refused there, whatever else it may do (home_api_bearer)', async () => {
    expect(await caller(await idToken())).toBeNull(); // skills-app lists app-invite, not org-invite
    expect(await caller(await idToken({ aud: 'pokernight' }), { appRoute: 'app-invite' })).toBeNull(); // pokernight lists related-orgs only
  });
});

describe('Salt Exchange private network invitations', () => {
  // The invitation goes out from the Home of the site itself (network-mandate.ts), so it is asked at that address.
  const post = (body: unknown, bearer: string | null, from?: string) => postAt(body, bearer, from, faithnetNetwork.home + '/connect/app-invite/email');
  const login = { aud: 'saltexchange', nonce: 'salt-login', ageSec: 3700 };
  const message = {
    network: 'message', owner: PERSON, person: '0x' + '2'.repeat(40), name: 'sam.me',
    returnUrl: origin + '/join?community=1', operationId: crypto.randomUUID(),
  };
  const review = { network: 'review', token: 'f'.repeat(64) };

  let homeIss = '';
  beforeAll(() => { homeIss = iss; iss = resolveOrigin(new Request(faithnetNetwork.home), env); });
  afterAll(() => { iss = homeIss; });
  afterEach(() => {
    env.AUTH_CODES.m.clear();
    vi.unstubAllGlobals();
  });

  it('keeps an unexpired sign-in usable for sending and reviewing a private message after one hour', async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...message, mode: 'message', senderName: 'alex.me' }))
      .mockResolvedValueOnce(Response.json({ ok: true, messageId: 'test-message' }));
    vi.stubGlobal('fetch', transport);
    const token = await idToken(login);
    const result = await post(message, token, origin);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ ok: true, delivery: 'message' });
    expect(transport.mock.calls.map(([url]) => url)).toEqual([
      networkHost + '/network', networkHost + '/interactions/' + PERSON + '/messaging.send',
    ]);
    const sent = JSON.parse(String(transport.mock.calls[1]![1]?.body));
    expect(sent.session).toBe(token);
    const link = { ...review, token: sent.bodyText.split('#connect=')[1] };
    expect((await post(link, token, origin)).status).toBe(403);
    const recipient = await idToken({ ...login, person: message.person });
    expect(await (await post(link, recipient, origin)).json()).toEqual({
      ok: true, name: 'alex.me', person: PERSON, channel: 'message',
    });
  });

  const email = {
    network:'invite', name:'alex.me', email:'recipient@example.test', returnUrl:message.returnUrl,
    owner:PERSON, operationId:crypto.randomUUID(),
  };
  it.each([{nonce:'salt-login'}, {nonce:undefined}])('sends once for a fresh Salt session and checks the receipt on retry (nonce $nonce)', async ({nonce}) => {
    const token = await idToken({...login,ageSec:20,nonce});
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ok:true,via:'cloudflare'}));
    vi.stubGlobal('fetch', transport);
    const mailEnv = { A2A_CUSTODY_URL:'https://worker.test', A2A_CUSTODY_BRIDGE_SECRET:'test-only' };
    const before = env;
    env = {...env,...mailEnv};
    try {
      expect(await (await post(email,token,origin)).json()).toEqual({ok:true,delivery:'sent'});
      expect(await (await post(email,token,origin)).json()).toEqual({ok:true,delivery:'sent'});
      expect(transport).toHaveBeenCalledTimes(1);
      const [url,opts] = transport.mock.calls[0]!;
      expect(url).toBe('https://worker.test/email/send');
      expect(new Headers(opts?.headers).get('x-bridge-audience')).toBe('email.send');
      const mail = JSON.parse(String(opts?.body));
      expect(mail.to).toBe(email.email);
      expect(mail.text).toContain(message.returnUrl + '#connect=');
      expect(mail).not.toHaveProperty('session');
      await recordSignout(env.AUTH_CODES, PERSON);
      expect((await post(email, token, origin)).status).toBe(401);
    } finally { env = before; }
  });
  it.each([
    { status:400, code:'network_email_rejected', retryable:true },
    { status:503, code:'network_email_unavailable', retryable:true },
    { status:504, code:'network_email_unconfirmed', retryable:false },
    { status:200, code:'network_email_unconfirmed', retryable:false },
  ])('distinguishes a pre-send refusal from an ambiguous Worker response (HTTP $status)', async ({status,code,retryable}) => {
    const token = await idToken({...login,ageSec:5});
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(status === 200 ? new Response('<html>proxy</html>') : Response.json({ok:false,error:'private'}, {status}))
      .mockResolvedValueOnce(Response.json({ok:true,via:'cloudflare'}));
    vi.stubGlobal('fetch',transport);
    const before = env;
    env = {...env,A2A_CUSTODY_URL:'https://worker.test',A2A_CUSTODY_BRIDGE_SECRET:'test-only'};
    try {
      expect(await (await post(email,token,origin)).json()).toEqual({ok:false,code});
      expect((await post(email,token,origin)).ok).toBe(retryable);
      expect(transport).toHaveBeenCalledTimes(retryable ? 2 : 1);
    } finally { env = before; }
  });

  it('keeps the one-hour rule on all external email sends including Salt network invitations', async () => {
    const token = await idToken(login);
    const mail = { email: 'reader@example.test', returnUrl: message.returnUrl, name: 'alex.me' };
    expect((await post(mail, token, origin)).status).toBe(401);
    expect((await post({ ...mail, network: 'invite' }, token, origin)).status).toBe(401);
    expect((await post(email, await idToken({...login,nonce:undefined}), origin)).status).toBe(401);
  });

  it.each([message, review])('checks account, origin and current session for $network', async (body) => {
    const transport = vi.fn();
    vi.stubGlobal('fetch', transport);
    const token = await idToken(login);
    expect((await post(body, null, origin)).status).toBe(401);
    expect((await post(body, token, 'https://other.example')).status).toBe(403);
    expect((await post(body, await idToken({ ...login, aud: 'skills-app' }), origin)).status).toBe(403);
    expect((await post(body, await idToken({ ...login, aud: 'pokernight' }), origin)).status).toBe(401);
    expect((await post(body, await idToken({ ...login, ageSec: 7201 }), origin)).status).toBe(401);
    expect((await post(body, await idToken({ ...login, ageSec: -120 }), origin)).status).toBe(401);
    await recordSignout(env.AUTH_CODES, PERSON);
    expect((await post(body, token, origin)).status).toBe(401);
    expect(transport).not.toHaveBeenCalled();
  });
});
