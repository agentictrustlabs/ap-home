// Spec 447 + 470. An account made before an estate's contracts were replaced in place still runs the earlier account
// code until its owner's next signature. Sign-in must know it as deployed, or the owner can never reach that signature.
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { keccak256, toHex, zeroHash, type Hex } from 'viem';
import { faithnet } from '../src/private-agent-reader-faithnet.js';

const slot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const random = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const word = (address: string) => ('0x' + '0'.repeat(24) + address.slice(2)) as Hex;
const agent = '0x1111111111111111111111111111111111111111';

// Only the code hashes are replaced, so the replies can carry small made-up bytecode. Every address is the release's.
const bytecode = new Map<string, Hex>();
const slots = new Map<string, Hex>();
const proxyCode = '0xaa01' as Hex;
let next = 0x1000;
type Pin = { address: Hex; codeHash: Hex; implementation?: { address: Hex; codeHash: Hex } };
function local(pin: Pin): Pin {
  const body = pin.implementation ? proxyCode : toHex(next++);
  bytecode.set(pin.address, body);
  slots.set(pin.address, pin.implementation ? word(pin.implementation.address) : zeroHash);
  return { address: pin.address, codeHash: keccak256(body), ...(pin.implementation && { implementation: local(pin.implementation) }) };
}
const { previousImplementation, ...rest } = faithnet;
const current = { ...rest, proxyCodeHash: keccak256(proxyCode), factory: local(faithnet.factory), bootstrap: local(faithnet.bootstrap),
  custody: local(faithnet.custody), implementation: local(faithnet.implementation), manager: local(faithnet.manager),
  timestamp: local(faithnet.timestamp), allowedTargets: local(faithnet.allowedTargets), allowedMethods: local(faithnet.allowedMethods) };
const moved = { ...current, previousImplementation: local(previousImplementation) };

afterEach(() => { vi.doUnmock('../src/private-agent-reader-faithnet.js'); vi.unstubAllGlobals(); vi.resetModules(); });

async function reader(profile: typeof current, implementation: string, over: { code?: Map<string, Hex> } = {}) {
  const h = { height: 9, epoch: faithnet.epoch, stateRoot: random(), hash: random(), timestamp: Math.floor(Date.now() / 1000) };
  const head = { number: toHex(h.height), hash: h.hash, stateRoot: h.stateRoot, timestamp: toHex(h.timestamp) };
  const { encodeFunctionData, parseAbi } = await import('viem');
  const abi = parseAbi(['function accountBootstrap() view returns (address)', 'function accountImplementation() view returns (address)',
    'function custodyPolicy() view returns (address)', 'function custodyEpoch() view returns (uint64)']);
  const answers = new Map<string, Hex>([
    [encodeFunctionData({ abi, functionName: 'accountBootstrap' }), word(faithnet.bootstrap.address)],
    [encodeFunctionData({ abi, functionName: 'custodyPolicy' }), word(faithnet.custody.address)],
    [encodeFunctionData({ abi, functionName: 'accountImplementation' }), word(faithnet.implementation.address)],
    [encodeFunctionData({ abi, functionName: 'custodyEpoch' }), zeroHash],
  ]);
  const answer = ({ method, params }: { method: string; params: any[] }) => {
    if (method === 'eth_chainId') return toHex(faithnet.chainId);
    if (method === 'eth_getBlockByNumber') return params[0] === '0x0' ? { number: '0x0', hash: faithnet.genesisHash } : head;
    if (method === 'eth_getCode') return params[0] === agent ? proxyCode : over.code?.get(params[0]) ?? bytecode.get(params[0]);
    if (method === 'eth_getStorageAt') { expect(params[1]).toBe(slot); return params[0] === agent ? word(implementation) : slots.get(params[0]); }
    // The address the factory gives for an enrollment's first controller.
    return answers.get(params[0].data) ?? word(agent);
  };
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => Response.json(
    JSON.parse(String(init.body)).map((q: { id: number; method: string; params: unknown[] }) => ({ jsonrpc: '2.0', id: q.id, result: answer(q) })))));
  vi.resetModules();
  vi.doMock('../src/private-agent-reader-faithnet.js', () => ({ faithnet: profile }));
  const { createPrivateAgentReader } = await import('../src/private-agent-reader.js');
  return createPrivateAgentReader({ RPC_URL: faithnet.gateway + '/?k=local-test', TOWN_FINALITY: { verifiedHead: async () => h } }, {
    chainId: faithnet.chainId, factory: faithnet.factory.address, manager: faithnet.manager.address, agreementDigest: random(),
    enforcers: { timestamp: faithnet.timestamp.address, allowedTargets: faithnet.allowedTargets.address, allowedMethods: faithnet.allowedMethods.address } });
}

it('pins the account code the estate record names as its previous generation', () => {
  const record = JSON.parse(readFileSync(new URL('../../../deployments/json/faithchain-5.json', import.meta.url), 'utf8'));
  expect(previousImplementation.address).toBe(record.previousGeneration.agentAccountImplementation.toLowerCase());
});

it('knows a deployed account on the current code or on the pinned earlier code', async () => {
  expect(await (await reader(moved, faithnet.implementation.address)).state(agent)).toBe('deployed');
  expect(await (await reader(moved, previousImplementation.address)).state(agent)).toBe('deployed');
});

it('refuses any other code, a changed earlier implementation, and an estate that pins no earlier one', async () => {
  expect(await (await reader(moved, '0x2222222222222222222222222222222222222222')).state(agent)).toBe('unavailable');
  const code = new Map<string, Hex>([[previousImplementation.address, '0xbeef']]);
  expect(await (await reader(moved, previousImplementation.address, { code })).state(agent)).toBe('unavailable');
  expect(await (await reader(current, faithnet.implementation.address)).state(agent)).toBe('deployed');
  expect(await (await reader(current, previousImplementation.address)).state(agent)).toBe('unavailable');
});

it('never enrolls or accepts a proof for an account on the earlier code', async () => {
  const r = await reader(moved, previousImplementation.address);
  const controller = { kind: 'key', signer: '0x3333333333333333333333333333333333333333' } as const;
  expect(await r.describe({ address: agent, controller })).toBeNull();
  const { encodeFunctionData, serializeErc6492Signature } = await import('viem');
  const { agentAccountFactoryAbi } = await import('@agenticprimitives/agent-account');
  const factoryCalldata = encodeFunctionData({ abi: agentAccountFactoryAbi, functionName: 'createAgentAccount', args: [{ mode: 0,
    custodians: [controller.signer], trustees: [], initialPasskeyX: 0n, initialPasskeyY: 0n, initialPasskeyRpIdHash: zeroHash,
    initialPasskeyCredentialIdDigest: zeroHash }, [0, 0, 0, 0, 0, 0, 0], 0n] });
  const plan = { chainId: faithnet.chainId, factory: faithnet.factory.address, address: agent as Hex, factoryCalldata,
    initializationDigest: keccak256(factoryCalldata) };
  const wrapper = serializeErc6492Signature({ address: plan.factory, data: factoryCalldata, signature: ('0x' + '01'.repeat(65)) as Hex });
  for (const purpose of ['account-signature', 'delegation-grant'] as const)
    expect(await r.verify({ plan, purpose, digest: random(), wrapper })).toBe(false);
  // The proof was well formed: it reached the chain reads and was refused there.
  expect(fetch).toHaveBeenCalledTimes(3);
});
