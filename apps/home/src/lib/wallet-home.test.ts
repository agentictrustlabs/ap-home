import { afterEach, describe, expect, it, vi } from 'vitest';
import { hexToString, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { verify as verifySiwe } from '@agenticprimitives/connect-auth/siwe';
import { HOME_SIWE_STATEMENT } from '@ap-home/shared/home-siwe';
import ap1 from '../../../../estates/ap1-estate.home-build.json';
import ap3 from '../../../../estates/ap3-estate.home-build.json';

const estates = [
  { name: 'AP1', origin: 'https://ap1.agenticprimitives.net', chain: 3432073, build: ap1 },
  { name: 'AP3', origin: 'https://ap3.agenticprimitives.net', chain: 3436996, build: ap3 },
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function browser({ origin, chain, build }: typeof estates[number], options: {
  decline?: string; wrongChain?: boolean; privateAvailable?: boolean; bootstrap?: boolean;
} = {}) {
  // The client reads its chain once at module load. Use each Home's actual build inputs
  // instead of inheriting the test suite's Faithchain default.
  expect(build.NEXT_PUBLIC_HOME_ORIGIN).toBe(origin);
  expect(build.NEXT_PUBLIC_CREDENTIAL_METHODS.split(',')).toContain('wallet');
  for (const key of ['NEXT_PUBLIC_CHAIN_ID', 'NEXT_PUBLIC_CONTRACTS_JSON', 'NEXT_PUBLIC_HOME_ORIGIN',
    'NEXT_PUBLIC_CONNECT_DOMAIN', 'NEXT_PUBLIC_ACCOUNT_FIRST_HOME'] as const) vi.stubEnv(key, build[key]);
  const { siweLogin } = await import('../connect-client');
  const eoa = privateKeyToAccount(generatePrivateKey());
  const nonce = '0123456789abcdef'.repeat(2);
  const location = Object.assign(new URL(origin), { replace: vi.fn() });
  const methods: string[] = [];
  let signed = '';
  let chainId = '0x1';
  async function request({ method, params }: { method: string; params: string[] }) {
    methods.push(method);
    if (method === options.decline) throw Object.assign(Error('Declined'), { code: 4001 });
    switch (method) {
      case 'eth_chainId': return chainId;
      case 'wallet_requestPermissions': return [];
      case 'eth_requestAccounts': return [eoa.address.toLowerCase()];
      case 'wallet_switchEthereumChain':
        expect(params).toEqual([{ chainId: '0x' + chain.toString(16) }]);
        if (!options.wrongChain) chainId = '0x' + chain.toString(16);
        return null;
      case 'personal_sign':
        expect(params[1]?.toLowerCase()).toBe(eoa.address.toLowerCase());
        signed = hexToString(params[0] as Hex);
        return eoa.signMessage({ message: signed });
      default: throw Error('Unexpected wallet call ' + method);
    }
  }
  vi.stubGlobal('window', { ethereum: { request }, location });
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/connect/nonce') return Response.json({ nonce, aud: 'demo-sso', privateAvailable: options.privateAvailable ?? true });
    expect(url).toBe('/connect/siwe');
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ message: signed, aud: 'demo-sso' });
    const verified = verifySiwe(body.message, body.signature, {
      allowedDomains: [location.host], allowedUris: [origin], expectedChainId: chain, expectedNonce: nonce, maxAgeMs: 300000,
    });
    expect(verified).toMatchObject({ ok: true, parsed: { statement: HOME_SIWE_STATEMENT } });
    expect(signed.split('\n')[1]).toBe(eoa.address);
    expect(signed).toMatch(/^[\x20-\x7e\n]+$/);
    return Response.json(options.bootstrap ? { status: 'bootstrap' } : { status: 'reserved', agent: '0x' + 'a1'.repeat(20) });
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, methods, siweLogin, replace: location.replace };
}

describe.each(estates)('$name wallet entry', estate => {
  it('returns to the reserved Home after one signed challenge and no deployment', async () => {
    const { fetch, methods, siweLogin, replace } = await browser(estate);
    await expect(siweLogin()).resolves.toEqual({ status: 'reserved' });
    expect(replace).toHaveBeenCalledExactlyOnceWith('/');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/connect/nonce', '/connect/siwe']);
    expect(methods.filter(method => method === 'personal_sign')).toHaveLength(1);
  });
  it('signs only the SIWE challenge and refuses a deployment fallback', async () => {
    const { fetch, methods, siweLogin, replace } = await browser(estate, { bootstrap: true });
    await expect(siweLogin()).rejects.toThrow('No account was deployed');
    expect(replace).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(methods).toEqual(['eth_chainId', 'wallet_requestPermissions', 'eth_requestAccounts', 'eth_chainId',
      'wallet_switchEthereumChain', 'eth_chainId', 'personal_sign']);
  });
  it('stops before signing if the private service is unavailable', async () => {
    const { fetch, methods, siweLogin, replace } = await browser(estate, { privateAvailable: false });
    await expect(siweLogin()).rejects.toThrow('Could not confirm the estate sign-in request');
    expect(methods).not.toContain('personal_sign');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/connect/nonce']);
    expect(replace).not.toHaveBeenCalled();
  });
  it.each(['wallet_requestPermissions', 'wallet_switchEthereumChain', 'personal_sign'])('stops on rejection of %s', async decline => {
    const { fetch, methods, siweLogin } = await browser(estate, { decline });
    await expect(siweLogin()).rejects.toThrow();
    expect(methods.at(-1)).toBe(decline);
    expect(fetch).toHaveBeenCalledTimes(decline === 'personal_sign' ? 1 : 0);
  });
  it('requires the selected estate network', async () => {
    const { fetch, methods, siweLogin } = await browser(estate, { wrongChain: true });
    await expect(siweLogin()).rejects.toThrow('estate network');
    expect(methods).not.toContain('personal_sign');
    expect(fetch).not.toHaveBeenCalled();
  });
});
