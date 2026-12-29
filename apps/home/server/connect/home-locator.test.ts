// Spec 470 T18. Synthetic people, isolated in-memory signout store and real
// broker keys. No remote DID, status, name, email or account service.
import { describe, expect, it } from 'vitest';
import { generateBrokerKeypair, mintAgentSession, mintIdToken } from '@agenticprimitives/connect';
import { CompactSign } from 'jose';
import { getServer, type FnContext } from '../_lib/server-broker';
import { makeHomeLocator } from './home-locator';
import { verifyHomeLocator, LOCATOR_TYPE, LOCATOR_LIFETIME } from '../../src/lib/home-locator';

const pin = { home: 'https://home.example.test', estate: 'example.estate', chainId: 34348 };
const agent = 'eip155:34348:0x' + 'ab'.repeat(20);
const session = { sub: agent as never, aud: 'demo-sso', iss: pin.home, ttlSeconds: 600 };
async function setup() {
  const kp = await generateBrokerKeypair('ES256');
  const env = {
    BROKER_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', kp.privateKey)),
    BROKER_KID: 'test', RPC_URL: 'http://localhost:0', AUTH_CODES: { get: async () => null },
  } as unknown as FnContext['env'];
  const { jwks, signer } = await getServer(env);
  const token = await mintAgentSession({ ...session, principal: { kind: 'email', id: 'h', assurance: 'asserted', role: 'login-grade' },
    assurance: 'asserted' }, signer);
  const call = (auth = token, origin = pin.home, enabled = true, body?: string | ReadableStream<Uint8Array>) => makeHomeLocator(pin, enabled)({
    env, request: new Request(pin.home + '/connect/home-locator', { method: 'POST', headers: { origin, authorization: 'Bearer ' + auth }, body, ...{ duplex: 'half' } }),
  });
  return { call, jwks, signer, token };
}

describe('private return file', () => {
  it('is signed for only the current person and selected Home, carries no credential or session and never opens a session itself', async () => {
    const { call, jwks } = await setup();
    const r = await call();
    expect(r.status).toBe(200);
    const emptyBody = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
    expect((await call(undefined, undefined, true, emptyBody)).status).toBe(200);
    expect(r.headers.get('cache-control')).toContain('no-store');
    const { locator } = await r.json() as { locator: string };
    const now = Math.floor(Date.now() / 1000);
    const data = await verifyHomeLocator(locator, pin, jwks, now);
    expect(data).toEqual({ ...pin, agent, issued: data.issued, expires: data.issued + LOCATOR_LIFETIME });
    expect((await call(locator)).status).toBe(401);
    await expect(verifyHomeLocator(locator, pin, jwks, data.expires)).rejects.toThrow();
    await expect(verifyHomeLocator(locator, pin, jwks, data.issued - 1)).rejects.toThrow();
    for (const other of [{ chainId: 1 }, { estate: 'other' }, { home: 'https://other.example.test' }]) {
      await expect(verifyHomeLocator(locator, { ...pin, ...other }, jwks, now)).rejects.toThrow();
    }
    await expect(verifyHomeLocator(locator, pin, (await setup()).jwks, now)).rejects.toThrow();
    const [header, payload, signature] = locator.split('.');
    await expect(verifyHomeLocator([header, payload.slice(0, -2) + 'AA', signature].join('.'), pin, jwks, now)).rejects.toThrow();
  });
  it('refuses unauthenticated requests, app tokens, body overrides, another origin and disabled releases', async () => {
    const { call, signer } = await setup();
    expect((await call('')).status).toBe(401);
    expect((await call(await mintIdToken({ ...session, aud: 'some-app' }, signer))).status).toBe(401);
    expect((await call(undefined, undefined, true, '{"agent":"someone else"}')).status).toBe(400);
    expect((await call(undefined, 'https://elsewhere.example.test')).status).toBe(400);
    expect((await call(undefined, undefined, false)).status).toBe(404);
  });
  it('rejects a normal token, extra claims, a bad account, or a lifetime change even with the correct signing key', async () => {
    const { signer, jwks, token } = await setup();
    const now = Math.floor(Date.now() / 1000);
    await expect(verifyHomeLocator(token, pin, jwks, now)).rejects.toThrow();
    for (const extra of [{ email: 'do not carry' }, { agent: 'not-an-account' }, { expires: now + 36000 }]) {
      const file = await new CompactSign(new TextEncoder().encode(JSON.stringify({
        ...pin, agent, issued: now, expires: now + LOCATOR_LIFETIME, ...extra,
      }))).setProtectedHeader({ alg: signer.alg, kid: signer.kid, typ: LOCATOR_TYPE }).sign(signer.privateKey);
      await expect(verifyHomeLocator(file, pin, jwks, now)).rejects.toThrow();
    }
  });
});
