// The authenticator, broker and account transport are isolated. Exercise the actual
// backup UI client, ceremony and browser cache with a synthetic, pre-existing Home.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keccak256 } from 'viem';
import { linkedPasskeyLogin } from '../connect-client';
import { loadPasskey, registerPasskey, storePasskey } from '../lib/passkey';
import { addCredentialCeremony, linkPasskeyToHome, retryPasskeyLink, type CeremonyCtx } from './security-ceremonies';

const person = '0x0000000000000000000000000000000000000042' as const;
const challenge = `0x${'15'.repeat(32)}` as const;
const digest = keccak256(new Uint8Array([22]));
const ctx: CeremonyCtx = {
  person, session: { via: 'wallet', token: 'test' },
  profile: { agent: person, access: 'full (confirmed with device)', name: 'nathan', credential: 'siwe-eoa', deployed: true },
};
const primary = { credentialIdDigest: challenge, credentialIdB64: 'AA', pubKeyX: 3n, pubKeyY: 4n, label: 'Original' };
const sign = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());
const write = vi.hoisted(() => vi.fn());
vi.mock('./onboarding', () => ({ resolveVia: () => 'wallet', signHashFor: () => sign }));
vi.mock('./control-plane', () => ({ emitControlEvent: vi.fn() }));
vi.mock('../profile-store', () => ({ readPersonRecord: read, writePersonRecord: write }));
vi.mock('../csrf', () => ({ ensureCsrfToken: async () => {}, csrfHeaders: () => ({}) }));
vi.mock('../lib/p256-support', () => ({ assertPasskeysVerifiable: async () => {} }));
vi.mock('@agenticprimitives/connect-auth/passkey', () => ({
  parseAttestationObject: () => ({
    credentialId: [22], credentialIdBase64Url: 'Fg', flagUserVerified: true, pubKeyX: 1n, pubKeyY: 2n,
  }),
  buildWebAuthnAssertion: () => ({}),
}));
vi.mock('@agenticprimitives/agent-account', async (original) => ({
  ...await original<typeof import('@agenticprimitives/agent-account')>(), encodeWebAuthnSignature: () => '0x01',
}));

const post = vi.fn();
const create = vi.fn();
const get = vi.fn();
beforeEach(() => {
  const cache = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: cache.get.bind(cache), setItem: cache.set.bind(cache), removeItem: cache.delete.bind(cache) });
  vi.stubGlobal('window', { location: { hostname: 'localhost' } });
  vi.stubGlobal('navigator', { credentials: { create, get } });
  vi.stubGlobal('fetch', post);
  create.mockResolvedValue({ response: { attestationObject: new ArrayBuffer(0) } });
  const auth = new Uint8Array(37);
  auth[32] = 5;
  get.mockResolvedValue({ rawId: new Uint8Array([22]).buffer, response: { authenticatorData: auth.buffer } });
  sign.mockResolvedValue('0x01');
  write.mockResolvedValue(undefined);
  read.mockResolvedValue(null);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

describe('add a backup to the same Home', () => {
  it('only caches registrations by default, never overwriting the signing passkey in backup mode', async () => {
    storePasskey(primary);
    await registerPasskey('backup', { cache: false });
    expect(loadPasskey()).toEqual(primary);
    await registerPasskey('primary');
    expect(loadPasskey()?.credentialIdDigest).toBe(digest);
  });

  it('retains the original signer and retries a failed link without repeating the addition', async () => {
    storePasskey(primary);
    sign.mockImplementation(async () => { expect(loadPasskey()).toEqual(primary); return '0x01'; });
    read.mockRejectedValue(new Error('vault unavailable'));
    post.mockResolvedValueOnce(Response.json({ ok: true, userOpHash: challenge, userOp: {} }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: false }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const result = await addCredentialCeremony(ctx, { kind: 'passkey' });
    if (result.ok || !result.pendingLink) throw new Error('missing link retry');
    expect(result.pendingLink).toEqual({ person, credentialIdDigest: digest });
    expect(write).not.toHaveBeenCalled();
    expect(loadPasskey()).toEqual(primary);
    await expect(retryPasskeyLink({ ...ctx, person: '0x0000000000000000000000000000000000000043' }, result.pendingLink)).rejects.toThrow('original Home');
    await expect(retryPasskeyLink({ ...ctx, profile: null }, result.pendingLink)).rejects.toThrow();
    expect(await retryPasskeyLink(ctx, result.pendingLink)).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(post.mock.calls.map(([url]) => url)).toEqual(['/a2a/account/build-call-userop', '/a2a/account/submit-call-userop', '/connect/passkey/link', '/connect/passkey/link']);
    expect(post.mock.calls[3]?.[1].body).toBe(post.mock.calls[2]?.[1].body);
  });

  it('waits for the chain to confirm a mined addition, but refuses missing acknowledgements', async () => {
    vi.useFakeTimers();
    post.mockResolvedValueOnce(new Response('', { status: 409 })).mockResolvedValueOnce(Response.json({ ok: true }));
    const linked = linkPasskeyToHome(person, digest, 'test');
    await vi.runAllTimersAsync();
    expect(await linked).toBe(true);
    post.mockResolvedValueOnce(new Response('')).mockResolvedValueOnce(Response.json({ ok: true }, { status: 403 }));
    expect(await linkPasskeyToHome(person, digest, 'test')).toBe(false);
    expect(await linkPasskeyToHome(person, digest, 'test')).toBe(false);
  });

  it('reports the incomplete link when the connection remains unavailable', async () => {
    vi.useFakeTimers();
    post.mockRejectedValue(new Error('offline'));
    const linked = linkPasskeyToHome(person, digest, 'test');
    await vi.runAllTimersAsync();
    expect(await linked).toBe(false);
    expect(post).toHaveBeenCalledTimes(4);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('use the backup from a fresh browser', () => {
  it('asks for a discoverable credential and never sends a public key for account derivation', async () => {
    post.mockResolvedValueOnce(Response.json({ challenge })).mockResolvedValueOnce(Response.json({ status: 'issued', token: 'test', agent: person }));
    expect(await linkedPasskeyLogin()).toEqual({ status: 'issued', token: 'test', agent: person });
    expect(get).toHaveBeenCalledWith({ publicKey: expect.objectContaining({ allowCredentials: [], rpId: 'localhost', userVerification: 'required' }) });
    expect(JSON.parse(post.mock.calls[1]?.[1].body)).toEqual({ linkedOnly: true, credentialIdDigest: digest, challenge, signature: '0x01', aud: 'demo-sso' });
    expect(loadPasskey()?.credentialIdDigest).toBe(digest);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([{ status: 'bootstrap' }, { status: 'issued', token: 'test' }, { status: 'rejected' }])('refuses %j without changing the primary or registering a different Home', async (response) => {
    storePasskey(primary);
    post.mockResolvedValueOnce(Response.json({ challenge })).mockResolvedValueOnce(Response.json(response));
    expect((await linkedPasskeyLogin()).status).toBe('rejected');
    expect(loadPasskey()).toEqual(primary);
    expect(post).toHaveBeenCalledTimes(2);
    expect(create).not.toHaveBeenCalled();
  });

  it('cancels before the prompt when the challenge is missing', async () => {
    post.mockResolvedValueOnce(Response.json({}));
    await expect(linkedPasskeyLogin()).rejects.toThrow('Could not start');
    expect(get).not.toHaveBeenCalled();
  });

  it('restores the previous cached signer after an interrupted login', async () => {
    storePasskey(primary);
    post.mockResolvedValueOnce(Response.json({ challenge })).mockRejectedValueOnce(new Error('offline'));
    await expect(linkedPasskeyLogin()).rejects.toThrow('offline');
    expect(loadPasskey()).toEqual(primary);
  });
});
