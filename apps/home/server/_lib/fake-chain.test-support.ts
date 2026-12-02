// TEST SUPPORT — an in-memory chain behind a JSON-RPC `fetch`, so the Home's REAL custody reads (viem
// `readContract`, `AgentAccountClient.isCustodian / hasPasskey / isValidSignature`) run unmodified against accounts a
// test declares. It answers the AgentAccount views the Home reads, with the contract's rules:
//   isCustodian(a)               a is one of the account's custodian EOAs (or the account itself)
//   hasPasskey(d)                the account registered passkey d
//   isValidSignature(h, sig)     ECDSA (65 bytes, or 0x00‖65; raw hash, then EIP-191) by a custodian → magic;
//                                0x01‖Assertion naming a registered passkey → magic (the P-256 check itself is NOT
//                                simulated: a test that needs it is not a unit test); anything else → 0xffffffff
// Not a test file (vitest includes only *.test.ts).
import { decodeAbiParameters, decodeFunctionData, encodeFunctionResult, hashMessage, parseAbi, recoverAddress, type Hex } from 'viem';
import { vi } from 'vitest';

const ABI = parseAbi([
  'function isCustodian(address account) view returns (bool)',
  'function hasPasskey(bytes32 credentialIdDigest) view returns (bool)',
  'function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)',
]);
const MAGIC = '0x1626ba7e';
const ERC6492 = '6492649264926492649264926492649264926492649264926492649264926492';

export interface FakeAccount { custodians: Set<string>; passkeys: Set<string> }
export type ExtraCall = (to: string, data: Hex) => Hex | null;

export class FakeChain {
  readonly accounts = new Map<string, FakeAccount>();
  constructor(readonly rpcUrl = 'http://chain.test', readonly chainId = 34348) {}

  account(address: string, init: { custodians?: string[]; passkeys?: string[] } = {}): FakeAccount {
    const a = { custodians: new Set((init.custodians ?? []).map((x) => x.toLowerCase())), passkeys: new Set((init.passkeys ?? []).map((x) => x.toLowerCase())) };
    this.accounts.set(address.toLowerCase(), a);
    return a;
  }

  private async validSig(acct: FakeAccount, hash: Hex, sig: Hex): Promise<boolean> {
    let s = sig.toLowerCase() as Hex;
    if (s.endsWith(ERC6492)) {
      const [, , inner] = decodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes' }], `0x${s.slice(2, -64)}` as Hex);
      s = (inner as string).toLowerCase() as Hex;
    }
    const n = (s.length - 2) / 2;
    const ecdsa = n === 65 ? s : n === 66 && s.startsWith('0x00') ? (`0x${s.slice(4)}` as Hex) : null;
    if (ecdsa) {
      for (const h of [hash, hashMessage({ raw: hash })]) {
        try { if (acct.custodians.has((await recoverAddress({ hash: h, signature: ecdsa })).toLowerCase())) return true; } catch { /* next */ }
      }
      return false;
    }
    if (s.startsWith('0x01')) {
      try {
        const [a] = decodeAbiParameters([{ type: 'tuple', components: [{ name: 'authenticatorData', type: 'bytes' }, { name: 'clientDataJSON', type: 'string' }, { name: 'challengeIndex', type: 'uint256' }, { name: 'typeIndex', type: 'uint256' }, { name: 'r', type: 'uint256' }, { name: 's', type: 'uint256' }, { name: 'credentialIdDigest', type: 'bytes32' }] }], `0x${s.slice(4)}` as Hex);
        return acct.passkeys.has((a.credentialIdDigest as string).toLowerCase());
      } catch { return false; }
    }
    return false;
  }

  async call(to: string, data: Hex, extra?: ExtraCall): Promise<Hex> {
    const acct = this.accounts.get(to.toLowerCase());
    if (acct) {
      const d = decodeFunctionData({ abi: ABI, data });
      if (d.functionName === 'isCustodian') {
        const who = String(d.args[0]).toLowerCase();
        return encodeFunctionResult({ abi: ABI, functionName: 'isCustodian', result: acct.custodians.has(who) || who === to.toLowerCase() });
      }
      if (d.functionName === 'hasPasskey') return encodeFunctionResult({ abi: ABI, functionName: 'hasPasskey', result: acct.passkeys.has(String(d.args[0]).toLowerCase()) });
      return encodeFunctionResult({ abi: ABI, functionName: 'isValidSignature', result: (await this.validSig(acct, d.args[0] as Hex, d.args[1] as Hex)) ? MAGIC : '0xffffffff' });
    }
    const r = extra?.(to, data);
    if (r) return r;
    throw new Error(`execution reverted: no contract at ${to}`);
  }

  /** Install as `fetch` for `rpcUrl`; every other URL goes to `other` (default: refused). */
  install(opts: { extra?: ExtraCall; other?: (url: string, init?: RequestInit) => Promise<Response> } = {}): void {
    const answer = async (q: { id: number; method: string; params: unknown[] }) => {
      try {
        if (q.method === 'eth_chainId') return { jsonrpc: '2.0', id: q.id, result: `0x${this.chainId.toString(16)}` };
        if (q.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: q.id, result: '0x1' };
        if (q.method === 'eth_getCode') return { jsonrpc: '2.0', id: q.id, result: this.accounts.has(String(q.params[0]).toLowerCase()) ? '0x6000' : '0x' };
        if (q.method === 'eth_call') {
          const tx = q.params[0] as { to: string; data?: Hex; input?: Hex };
          return { jsonrpc: '2.0', id: q.id, result: await this.call(tx.to, (tx.data ?? tx.input) as Hex, opts.extra) };
        }
        return { jsonrpc: '2.0', id: q.id, error: { code: -32601, message: `fake chain: ${q.method}` } };
      } catch (e) {
        return { jsonrpc: '2.0', id: q.id, error: { code: 3, message: e instanceof Error ? e.message : String(e), data: '0x' } };
      }
    };
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(this.rpcUrl)) {
        const body = JSON.parse(String(init?.body ?? 'null'));
        const out = Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body);
        return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
      }
      if (opts.other) return opts.other(url, init);
      throw new Error(`fake chain: no network for ${url}`);
    });
  }
}
