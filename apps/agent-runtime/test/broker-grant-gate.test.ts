/**
 * `/custody/oidc/bootstrap-org` mints `org -> grantOrg` only to an address this deployment lists in
 * BROKER_GRANT_ORGS (security review 2026-11-18). The Home filters `grant_org` against the app's registry
 * (apps/home/src/lib/broker-grant.ts), but this route is called from the browser, so the runtime keeps its own list.
 */
import { afterEach, describe, expect, it } from 'vitest';
import app from '../src/index.js';
import { brokerGrantOrgs, brokerGrantVerdict } from '../src/broker-grant-gate.js';

const DELEGATE = '0x89D13c596c45E4eE80Af5ae06C727FE9A820ffD0';
const BROKER = '0x6666666666666666666666666666666666666666';
const STRANGER = '0x7777777777777777777777777777777777777777';

describe('brokerGrantVerdict', () => {
  it('no grantOrg: nothing extra, allowed', () => {
    expect(brokerGrantVerdict(undefined, undefined, DELEGATE)).toEqual({ ok: true, grantOrg: undefined });
  });

  it('an unset or empty list refuses every grantOrg (default: none)', () => {
    expect(brokerGrantVerdict(undefined, STRANGER, DELEGATE)).toEqual({ ok: false, error: 'grant_org_not_allowed' });
    expect(brokerGrantVerdict('', STRANGER, DELEGATE)).toEqual({ ok: false, error: 'grant_org_not_allowed' });
  });

  it('a listed address passes, case-insensitively', () => {
    expect(brokerGrantVerdict(` ${BROKER.toUpperCase().replace('0X', '0x')} ,`, BROKER, DELEGATE)).toEqual({ ok: true, grantOrg: BROKER });
  });

  it('an unlisted address is refused even when others are listed', () => {
    expect(brokerGrantVerdict(BROKER, STRANGER, DELEGATE).ok).toBe(false);
  });

  it('grantOrg equal to the delegate mints nothing extra and is not refused', () => {
    expect(brokerGrantVerdict(undefined, DELEGATE.toLowerCase(), DELEGATE)).toEqual({ ok: true, grantOrg: undefined });
  });

  it('drops malformed list entries', () => {
    expect(brokerGrantOrgs('nope,0x12, ' + BROKER)).toEqual([BROKER]);
  });
});

// Through the real Worker boundary: the gate answers before the custody session is verified or any key touched.
const ORIGIN = 'https://home.example.test';
const BRIDGED = ['CSRF_SECRET'];
afterEach(() => { for (const k of BRIDGED) delete process.env[k]; });

const env = (over: Record<string, unknown> = {}) => ({
  CHAIN_ID: '84532',
  RPC_URL: 'https://rpc.example.test',
  ALLOWED_ORIGINS: ORIGIN,
  CSRF_SECRET: 'ab'.repeat(32),
  PAYMASTER: '0x1111111111111111111111111111111111111111',
  AGENT_NAME_REGISTRY: '0x2222222222222222222222222222222222222222',
  APPROVED_HASH_REGISTRY: '0x3333333333333333333333333333333333333333',
  AGENT_RELATIONSHIP: '0x4444444444444444444444444444444444444444',
  BROKER_JWKS_URL: 'https://home.example.test/.well-known/jwks.json',
  BROKER_ISS: 'https://home.example.test',
  DEMO_SSO_AUD: 'home',
  ...over,
}) as unknown as Parameters<typeof app.fetch>[1];

async function bootstrapOrg(grantOrg: string | undefined, e = env()) {
  const t = await app.fetch(new Request('https://a2a.example.test/auth/csrf', { headers: { origin: ORIGIN } }), e);
  const { token } = (await t.json()) as { token: string };
  return app.fetch(new Request('https://a2a.example.test/custody/oidc/bootstrap-org', {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-csrf-token': token },
    body: JSON.stringify({ session: 'not-a-real-session', delegate: DELEGATE, nameLater: true, tld: 'org', ...(grantOrg ? { grantOrg } : {}) }),
  }), e);
}

describe('POST /custody/oidc/bootstrap-org', () => {
  it('refuses an unlisted grantOrg with 403 grant_org_not_allowed', async () => {
    const r = await bootstrapOrg(STRANGER);
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ ok: false, error: 'grant_org_not_allowed' });
  });

  it('a listed grantOrg passes the gate (and then meets the session check)', async () => {
    const r = await bootstrapOrg(BROKER, env({ BROKER_GRANT_ORGS: BROKER }));
    const b = (await r.json()) as { error?: string };
    expect(b.error).not.toBe('grant_org_not_allowed');
    // It reached the custody-session check (the fake session cannot pass; the test JWKS host does not exist).
    expect(b.error).toMatch(/JWKS|session|jwt|token/i);
  });

  it('no grantOrg (the Home today) passes the gate unchanged', async () => {
    const r = await bootstrapOrg(undefined);
    const b = (await r.json()) as { error?: string };
    expect(b.error).not.toBe('grant_org_not_allowed');
    // It reached the custody-session check (the fake session cannot pass; the test JWKS host does not exist).
    expect(b.error).toMatch(/JWKS|session|jwt|token/i);
  });
});
