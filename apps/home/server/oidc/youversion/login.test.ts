// Spec 445 W0 (2026-11-10) — gate `check:fail-open-knobs` finding `requireNonce-false` in youversion.ts.
// YouVersion's id_token does not carry the authorize nonce, so the sign-in is bound to ONE login attempt by
// state + PKCE (S256) + a single-use, short-lived server-side record. Negative twins: a token/code from a
// different login attempt (wrong / unknown / replayed state, another attempt's verifier, a wrong nonce) is refused.
import { describe, it, expect, beforeAll } from 'vitest';
import { createHash } from 'node:crypto';
import { beginLogin, completeLogin, YOUVERSION_OIDC, type OidcLoginAttemptStore, type OidcLoginAttemptV1 } from './login';

const enc = new TextEncoder();
function b64url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? enc.encode(input) : input;
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const KID = 'yv-key-1';
let privateKey: CryptoKey;
let publicJwk: JsonWebKey & { kid?: string };
const NOW = 1_900_000_000_000;
const CLIENT_ID = 'yv-client';
const REDIRECT = 'https://connect.example/oidc/youversion/callback';

beforeAll(async () => {
  const kp = (await globalThis.crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  privateKey = kp.privateKey;
  publicJwk = { ...(await globalThis.crypto.subtle.exportKey('jwk', kp.publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
});

async function idToken(over: Record<string, unknown> = {}): Promise<string> {
  const claims = { iss: 'https://api.youversion.com/auth/token', sub: 'yv-42', aud: CLIENT_ID, exp: Math.floor(NOW / 1000) + 3600, iat: Math.floor(NOW / 1000), name: 'Ruth', ...over };
  const input = `${b64url(JSON.stringify({ alg: 'RS256', kid: KID, typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`;
  const sig = await globalThis.crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

/** A provider that, like a real PKCE server, redeems a code only with the verifier whose S256 challenge it was issued under. */
function provider(token: string, codes: Map<string, string>): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const u = url.toString();
    if (u === YOUVERSION_OIDC.tokenEndpoint) {
      const body = new URLSearchParams(String(init?.body ?? ''));
      if (body.has('client_secret')) return { ok: false, status: 400, json: async () => ({}) } as Response;
      const challenge = codes.get(body.get('code') ?? '');
      const verifier = body.get('code_verifier') ?? '';
      if (!challenge || b64url(new Uint8Array(createHash('sha256').update(verifier).digest())) !== challenge) return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) } as Response;
      return { ok: true, status: 200, json: async () => ({ id_token: token, access_token: 'at' }) } as Response;
    }
    if (u === YOUVERSION_OIDC.jwksUri) return { ok: true, status: 200, json: async () => ({ keys: [publicJwk] }) } as Response;
    throw new Error('unexpected fetch ' + u);
  }) as unknown as typeof fetch;
}

function memoryAttempts(): OidcLoginAttemptStore & { put(a: OidcLoginAttemptV1): void } {
  const m = new Map<string, OidcLoginAttemptV1>();
  return {
    put(a) { m.set(a.state, a); },
    async take(state) { const a = m.get(state) ?? null; m.delete(state); return a; },
  };
}

/** Begin one attempt: store its record and register the code the provider would issue for it. */
function begin(store: ReturnType<typeof memoryAttempts>, codes: Map<string, string>, code: string, createdAtMs = NOW) {
  const b = beginLogin({ clientId: CLIENT_ID, redirectUri: REDIRECT });
  const challenge = new URL(b.authUrl).searchParams.get('code_challenge')!;
  codes.set(code, challenge);
  store.put({ state: b.state, nonce: b.nonce, codeVerifier: b.codeVerifier, redirectUri: REDIRECT, createdAtMs });
  return b;
}

describe('spec 445: YouVersion sign-in is bound to its login attempt (state + PKCE + single-use record)', () => {
  it('accepts the token of THIS attempt, once', async () => {
    const store = memoryAttempts(); const codes = new Map<string, string>();
    const a = begin(store, codes, 'code-a');
    const fetchImpl = provider(await idToken(), codes);
    const r = await completeLogin({ code: 'code-a', returnedState: a.state, attempts: store, clientId: CLIENT_ID, fetchImpl, now: () => NOW });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.principal.sub).toBe('yv-42');
    // replay of the same state: the record was taken — refused
    const again = await completeLogin({ code: 'code-a', returnedState: a.state, attempts: store, clientId: CLIENT_ID, fetchImpl, now: () => NOW });
    expect(again).toEqual({ ok: false, reason: 'login attempt unknown or already used' });
  });

  it('refuses a missing / unknown state (a token from no attempt here)', async () => {
    const store = memoryAttempts(); const codes = new Map<string, string>();
    begin(store, codes, 'code-a');
    const fetchImpl = provider(await idToken(), codes);
    expect((await completeLogin({ code: 'code-a', returnedState: '', attempts: store, clientId: CLIENT_ID, fetchImpl, now: () => NOW })).ok).toBe(false);
    expect(await completeLogin({ code: 'code-a', returnedState: 'forged-state', attempts: store, clientId: CLIENT_ID, fetchImpl, now: () => NOW }))
      .toEqual({ ok: false, reason: 'login attempt unknown or already used' });
  });

  it("refuses a code from a DIFFERENT login attempt (redeemed under this attempt's state, the PKCE verifier does not match)", async () => {
    const store = memoryAttempts(); const codes = new Map<string, string>();
    const mine = begin(store, codes, 'code-mine');
    begin(store, codes, 'code-victim'); // another attempt's code, injected into my callback
    const fetchImpl = provider(await idToken(), codes);
    const r = await completeLogin({ code: 'code-victim', returnedState: mine.state, attempts: store, clientId: CLIENT_ID, fetchImpl, now: () => NOW });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/token endpoint returned 400/);
  });

  it('refuses a token that carries ANOTHER attempt\'s nonce', async () => {
    const store = memoryAttempts(); const codes = new Map<string, string>();
    const a = begin(store, codes, 'code-a');
    const fetchImpl = provider(await idToken({ nonce: 'someone-elses-nonce' }), codes);
    expect(await completeLogin({ code: 'code-a', returnedState: a.state, attempts: store, clientId: CLIENT_ID, fetchImpl, now: () => NOW }))
      .toEqual({ ok: false, reason: 'id_token nonce mismatch' });
  });

  it('accepts a token that carries THIS attempt\'s nonce', async () => {
    const store = memoryAttempts(); const codes = new Map<string, string>();
    const a = begin(store, codes, 'code-a');
    const fetchImpl = provider(await idToken({ nonce: a.nonce }), codes);
    expect((await completeLogin({ code: 'code-a', returnedState: a.state, attempts: store, clientId: CLIENT_ID, fetchImpl, now: () => NOW })).ok).toBe(true);
  });

  it('refuses a stale attempt record (older than 10 min) and a garbage createdAtMs', async () => {
    const store = memoryAttempts(); const codes = new Map<string, string>();
    const old = begin(store, codes, 'code-old', NOW - 600_001);
    const fetchImpl = provider(await idToken(), codes);
    expect(await completeLogin({ code: 'code-old', returnedState: old.state, attempts: store, clientId: CLIENT_ID, fetchImpl, now: () => NOW }))
      .toEqual({ ok: false, reason: 'login attempt expired' });
    const nan = begin(store, codes, 'code-nan', Number.NaN);
    expect(await completeLogin({ code: 'code-nan', returnedState: nan.state, attempts: store, clientId: CLIENT_ID, fetchImpl, now: () => NOW }))
      .toEqual({ ok: false, reason: 'login attempt expired' });
  });

  it('refuses a max age above the 15-minute ceiling (cannot be configured open)', async () => {
    const store = memoryAttempts(); const codes = new Map<string, string>();
    const a = begin(store, codes, 'code-a');
    const fetchImpl = provider(await idToken(), codes);
    expect(await completeLogin({ code: 'code-a', returnedState: a.state, attempts: store, clientId: CLIENT_ID, fetchImpl, now: () => NOW, maxAttemptAgeMs: 86_400_000 }))
      .toEqual({ ok: false, reason: 'login attempt max age invalid' });
  });
});
