import { afterEach, describe, expect, it, vi } from 'vitest';
import { hexToString, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { CHAIN_ID } from './chain';
import { siweLogin } from '../connect-client';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function browser(options: { decline?: string; wrongChain?: boolean } = {}) {
  const eoa = privateKeyToAccount(generatePrivateKey());
  const nonce = '0123456789abcdef'.repeat(2);
  const location = new URL('https://ap1.agenticprimitives.net/');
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
        expect(params).toEqual([{ chainId: '0x' + CHAIN_ID.toString(16) }]);
        if (!options.wrongChain) chainId = '0x' + CHAIN_ID.toString(16);
        return null;
      case 'personal_sign':
        expect(params[1]?.toLowerCase()).toBe(eoa.address.toLowerCase());
        signed = hexToString(params[0] as Hex);
        return eoa.signMessage({ message: signed });
      default: throw Error('Unexpected wallet call ' + method);
    }
  }
  vi.stubEnv('NEXT_PUBLIC_ACCOUNT_FIRST_HOME', '1');
  vi.stubGlobal('window', { ethereum: { request }, location });
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/connect/nonce') return Response.json({ nonce, aud: 'demo-sso', privateAvailable: true });
    expect(url).toBe('/connect/siwe');
    expect(JSON.parse(String(init?.body)).message).toBe(signed);
    expect(signed).toContain(location.host + ' wants you to sign in');
    expect(signed.split('\n')[1]).toBe(eoa.address);
    expect(signed).toMatch(/^[\x20-\x7e\n]+$/);
    expect(signed).toContain('Chain ID: ' + CHAIN_ID);
    expect(signed).toContain('Nonce: ' + nonce);
    return Response.json({ status: 'bootstrap' });
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, methods };
}

describe('AP1 wallet entry', () => {
  it('signs only the SIWE challenge and refuses a deployment fallback', async () => {
    const { fetch, methods } = browser();
    await expect(siweLogin()).rejects.toThrow('No account was deployed');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(methods).toEqual(['eth_chainId', 'wallet_requestPermissions', 'eth_requestAccounts', 'eth_chainId',
      'wallet_switchEthereumChain', 'eth_chainId', 'personal_sign']);
  });
  it.each(['wallet_requestPermissions', 'wallet_switchEthereumChain', 'personal_sign'])('stops on rejection of %s', async decline => {
    const { fetch, methods } = browser({ decline });
    await expect(siweLogin()).rejects.toThrow();
    expect(methods.at(-1)).toBe(decline);
    expect(fetch).toHaveBeenCalledTimes(decline === 'personal_sign' ? 1 : 0);
  });
  it('requires the selected estate network', async () => {
    const { fetch, methods } = browser({ wrongChain: true });
    await expect(siweLogin()).rejects.toThrow('estate network');
    expect(methods).not.toContain('personal_sign');
    expect(fetch).not.toHaveBeenCalled();
  });
});
