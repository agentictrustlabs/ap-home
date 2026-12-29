// The pins of one generation 5 chain for private (ERC-6492) accounts: which contracts a reader relies on, and the hash
// of the code at each. The addresses come from the town's deployment record, already checked against its signed
// descriptor. The chain must agree with the record: the account factory itself names the implementation and the custody
// module, and every proxy holds the exact proxy code. Reads one block; writes nothing.
import { createPublicClient, getAddress, http, keccak256, parseAbi, type Hex } from 'viem';
import { chainPinsShape, PROXY_CODE_HASH, type ChainPins } from '../../apps/agent-runtime/src/private-chains.ts';

const slot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const abi = parseAbi(['function accountBootstrap() view returns (address)', 'function accountImplementation() view returns (address)', 'function custodyPolicy() view returns (address)']);
const need: (ok: unknown, why: string) => asserts ok = (ok, why) => { if (!ok) throw Error(why); };
const low = (a: unknown) => { need(/^0x[0-9a-fA-F]{40}$/.test(String(a)), 'the deployment record lacks an address private accounts need'); return String(a).toLowerCase() as Hex; };

export async function readChainPins(o: { rpcUrl: string; epoch: string; deployment: Record<string, unknown> }): Promise<ChainPins> {
  const gateway = new URL(o.rpcUrl).origin, d = o.deployment;
  const client = createPublicClient({ transport: http(o.rpcUrl, { retryCount: 2 }) });
  const [chainId, blockNumber, genesis] = await Promise.all([client.getChainId(), client.getBlockNumber(), client.getBlock({ blockNumber: 0n })]);
  need(chainId === Number(d.chainId), `the gateway answers for chain ${chainId}, the record is for ${String(d.chainId)}`);
  const direct = async (address: Hex) => {
    const code = await client.getCode({ address, blockNumber });
    need(code && code !== '0x', `no contract at ${address}`);
    return { address, codeHash: keccak256(code) };
  };
  const proxy = async (key: string) => {
    const at = await direct(low(d[key]));
    need(at.codeHash === PROXY_CODE_HASH, `${key} is not the generation 5 proxy`);
    const word = await client.getStorageAt({ address: at.address, slot, blockNumber });
    need(word && /^0x0{24}[0-9a-f]{40}$/.test(word), `${key} names no implementation`);
    return { ...at, implementation: await direct(`0x${word.slice(26)}`) };
  };
  const factory = low(d.agentAccountFactory);
  const says = async (functionName: 'accountBootstrap' | 'accountImplementation' | 'custodyPolicy') =>
    low(getAddress(await client.readContract({ address: factory, abi, functionName, blockNumber })));
  const [bootstrap, implementation, custody] = await Promise.all([says('accountBootstrap'), says('accountImplementation'), says('custodyPolicy')]);
  need(implementation === low(d.agentAccountImplementation) && custody === low(d.custodyPolicy), 'the account factory names other contracts than the deployment record');
  const [f, b, c, i, m, t, at, am] = await Promise.all([proxy('agentAccountFactory'), direct(bootstrap), proxy('custodyPolicy'), direct(implementation),
    proxy('delegationManager'), proxy('timestampEnforcer'), proxy('allowedTargetsEnforcer'), proxy('allowedMethodsEnforcer')]);
  return chainPinsShape.parse({ chainId, epoch: o.epoch, genesisHash: genesis.hash, gateway, proxyCodeHash: PROXY_CODE_HASH,
    factory: f, bootstrap: b, custody: c, implementation: i, manager: m, timestamp: t, allowedTargets: at, allowedMethods: am });
}
