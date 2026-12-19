// Read-only readiness check for the mode-zero OIDC self-recovery procedure.
// No raw subjects, account addresses, authenticators or RPC errors in the output.
import { pathToFileURL } from 'node:url';
import { encodeFunctionData, parseAbi } from 'viem';
import { address, hash, inspect, readPrivate } from './verify-oidc-recovery.mjs';

const checks = parseAbi([
  'function custodyPolicy() view returns (address)',
  'function custodianCount() view returns (uint256)',
  'function passkeyCount() view returns (uint256)',
  'function trusteeCount(address) view returns (uint256)',
  'function custodyMode(address) view returns (uint8)',
]);
function guard(ok) {
  if (!ok) throw new Error('Incomplete or inconsistent recovery coverage');
}
const quantity = s => {
  guard(typeof s === 'string' && /^0x(0|[1-9a-f][0-9a-f]*)$/i.test(s));
  return BigInt(s);
};

export async function coverage(pins, baseline, rpc) {
  guard(pins.baselineSha256 === hash(baseline) && address(pins.factory) && address(pins.policy)
    && pins.factory.toLowerCase() !== pins.policy.toLowerCase()
    && Number.isSafeInteger(pins.count) && pins.count > 0 && Number.isSafeInteger(pins.chainId)
    && pins.chainId > 0 && pins.chainId !== 84532 && [4, 5].includes(pins.generation));
  const { bindings } = inspect(baseline, 'baseline', pins);
  guard(quantity(await rpc('eth_chainId', [])) === BigInt(pins.chainId));
  const block = await rpc('eth_blockNumber', []);
  const number = quantity(block);
  async function pinnedHash() {
    const header = await rpc('eth_getBlockByNumber', [block, false]);
    guard(quantity(header.number) === number && /^0x[0-9a-f]{64}$/i.test(header.hash));
    return header.hash;
  }
  const start = await pinnedHash();
  async function deployed(account) {
    const code = await rpc('eth_getCode', [account, block]);
    guard(typeof code === 'string' && /^0x(?:[0-9a-f]{2})*$/i.test(code));
    return code !== '0x';
  }
  async function read(to, functionName, ...args) {
    const data = encodeFunctionData({ abi: checks, functionName, args });
    const result = await rpc('eth_call', [{ to, data }, block]);
    guard(typeof result === 'string' && /^0x[0-9a-f]{64}$/i.test(result));
    return BigInt(result);
  }
  guard(await deployed(pins.factory) && await deployed(pins.policy));
  guard(await read(pins.factory, 'custodyPolicy') === BigInt(pins.policy));
  const result = { block: number.toString(), total: bindings.size, deployed: 0, undeployed: 0, singleCredential: 0,
    passkeyPresent: 0, trusteesPresent: 0, otherMode: 0, modeZeroWithSpare: 0, possessionVerified: false };
  for (const owner of bindings.values()) {
    if (!await deployed(owner)) { result.undeployed++; continue; }
    const count = await read(owner, 'custodianCount');
    const passkeys = await read(owner, 'passkeyCount');
    const trustees = await read(pins.policy, 'trusteeCount', owner);
    const mode = await read(pins.policy, 'custodyMode', owner);
    guard(count >= 1n && passkeys <= count && mode < 256n);
    result.deployed++;
    if (passkeys) result.passkeyPresent++;
    if (trustees) result.trusteesPresent++;
    if (count === 1n) result.singleCredential++;
    if (mode !== 0n) result.otherMode++;
    else if (count > 1n) result.modeZeroWithSpare++;
  }
  guard(await pinnedHash() === start);
  return result;
}

function gateway(raw) {
  const endpoint = new URL(raw);
  guard(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.hash);
  let id = 0;
  return async (method, params) => {
    const request = { jsonrpc: '2.0', id: ++id, method, params };
    const response = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
    guard(response.ok);
    const value = await response.json();
    guard(value.jsonrpc === '2.0' && value.id === request.id && !('error' in value));
    return value.result;
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [estate, chain, factory, policy, generation, count, baselineSha256, file, ...extra] = process.argv.slice(2);
    guard(!extra.length && /^[a-z][a-z0-9_-]*$/i.test(estate) && [chain, generation, count].every(s => /^[1-9]\d*$/.test(s)));
    const result = await coverage({ estate, chainId: Number(chain), factory, policy, generation: Number(generation),
      count: Number(count), baselineSha256 }, readPrivate(file), gateway(process.env.RPC_URL));
    console.log(JSON.stringify(result));
    if (result.modeZeroWithSpare !== result.total) process.exitCode = 1;
  } catch {
    console.error('Coverage unavailable. Check the private inventory, deployment pins and approved RPC read access.');
    process.exitCode = 2;
  }
}
