import { toFunctionSelector } from 'viem';

/** Give each synthetic session subject its own bytes32 credential identifier. */
export const fixturePasskey = (subject: string) => '0x' + 'ab'.repeat(12) + subject.slice(-40).toLowerCase();

const selector = toFunctionSelector('hasPasskey(bytes32)');

/** Extend a suite's local fetch stub with the original accounts' passkey
 * registrations. The suite still supplies all its separate authorization
 * checks, including custody of other accounts, and restores fetch afterwards. */
export function installPasskeyRpc(
  chain: number,
  registrations: readonly (string | readonly [account: string, digest: string])[],
  rpc = 'https://rpc.example.test',
) {
  const original = globalThis.fetch;
  const registered = new Map<string, Set<string>>();
  for (const row of registrations) {
    const [account, digest] = typeof row === 'string' ? [row, fixturePasskey(row)] : row;
    const keys = registered.get(account.toLowerCase()) ?? new Set<string>();
    keys.add(digest.toLowerCase());
    registered.set(account.toLowerCase(), keys);
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if ((url === rpc || url === rpc + '/') && typeof init?.body === 'string') {
      const { id, method, params } = JSON.parse(init.body);
      if (method === 'eth_chainId') return Response.json({ jsonrpc: '2.0', id, result: '0x' + chain.toString(16) });
      const account = String(params?.[0]?.to).toLowerCase();
      const data = String(params?.[0]?.data).toLowerCase();
      const digests = registered.get(account);
      if (method === 'eth_call' && digests && data.startsWith(selector)) {
        const held = digests.has('0x' + data.slice(selector.length));
        return Response.json({ jsonrpc: '2.0', id, result: '0x' + (held ? '1' : '0').padStart(64, '0') });
      }
    }
    return original(input, init);
  }) as typeof fetch;
}
