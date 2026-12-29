import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createWalletClient, encodeFunctionData, http, keccak256, serializeErc6492Signature,
  toHex, zeroAddress, zeroHash, type Hex,
} from 'viem';
import { foundry } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { agentAccountFactoryAbi } from '@agenticprimitives/agent-account';
import { createPrivateAgentReader } from '../src/private-agent-reader.js';
import { ap1 } from '../src/private-agent-reader-ap1.js';
import { probe } from '../src/private-agent-reader-probe.js';

const random = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const lower = (input: string) => input.toLowerCase() as Hex;
const core = process.env.AP_ISSUER_CORE;
const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(resolve(core!, file)).href);
const scope = { chainId: ap1.chainId, factory: ap1.factory.address, manager: ap1.manager.address,
  agreementDigest: random(), enforcers: { timestamp: ap1.timestamp.address, allowedTargets: ap1.allowedTargets.address,
    allowedMethods: ap1.allowedMethods.address } };
const rpc = ap1.gateway + '/?k=local-test';
const point = () => ({ height: 9, epoch: ap1.epoch, stateRoot: random(), hash: random(), timestamp: Math.floor(Date.now() / 1000) });
const env = { RPC_URL: rpc, TOWN_FINALITY: { verifiedHead: async () => point() } };
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('requires the release pins, credentialed gateway and named private finality service', () => {
  for (const url of ['broken', ap1.gateway, rpc + '&k=second', rpc.replace('https:', 'http:'),
    'https://other.example/?k=local-test', rpc.replace('https://', 'https://foo@')])
    expect(() => createPrivateAgentReader({ ...env, RPC_URL: url }, scope)).toThrow();
  expect(() => createPrivateAgentReader({ RPC_URL: rpc }, scope)).toThrow();
  for (const over of [{ chainId: 1 }, { manager: zeroAddress }, { factory: zeroAddress }, { agreementDigest: zeroHash },
    { enforcers: { ...scope.enforcers, timestamp: zeroAddress } }])
    expect(() => createPrivateAgentReader(env, { ...scope, ...over })).toThrow();
});

it('rejects a stale, future or incorrect epoch before reading any account', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  const h = point();
  for (const over of [{ timestamp: h.timestamp - 121 }, { timestamp: h.timestamp + 30 }, { epoch: 'other' }]) {
    const reader = createPrivateAgentReader({ ...env, TOWN_FINALITY: { verifiedHead: async () => ({ ...h, ...over }) } }, scope);
    expect(await reader.state(scope.factory)).toBe('unavailable');
  }
  expect(send).not.toHaveBeenCalled();
});

it('treats malformed replies and a split verified and latest head as unavailable', async () => {
  const h = point();
  const at = { blockHash: h.hash, requireCanonical: true };
  const head = { number: toHex(h.height), hash: h.hash, stateRoot: h.stateRoot, timestamp: toHex(h.timestamp) };
  const replies = [toHex(ap1.chainId), { number: '0x0', hash: ap1.genesisHash }, head, head, '0x', zeroHash]
    .map((result, id) => ({ id, jsonrpc: '2.0', result }));
  const reader = createPrivateAgentReader({ ...env, TOWN_FINALITY: { verifiedHead: async () => h } }, scope);
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  for (const rows of [[...replies.slice(0, -1)], [...replies.slice(0, -1), replies[0]],
    replies.map(r => r.id === 3 ? { ...r, result: { ...head, hash: random() } } : r),
    replies.map(r => r.id === 0 ? { ...r, result: '0x1' } : r),
    replies.map(r => r.id === 1 ? { ...r, result: { number: '0x0', hash: random() } } : r),
    replies.map(r => r.id === 4 ? { ...r, result: '0xef0100' + '12'.repeat(20) } : r)]) {
    send.mockResolvedValueOnce(Response.json(rows));
    expect(await reader.state(scope.factory)).toBe('unavailable');
  }
  send.mockResolvedValueOnce(Response.redirect('https://example.invalid/', 307));
  expect(await reader.state(scope.factory)).toBe('unavailable');
  expect(send).toHaveBeenCalledTimes(7);
  const [url, init] = send.mock.calls[0]!;
  expect(url).toBe(rpc);
  expect(init.redirect).toBe('manual');
  expect(JSON.parse(init.body)[4].params).toEqual([scope.factory, at]);
});

it('rejects appended bytes, arbitrary factory calls, a changed plan and unsupported creation parameters locally', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  const reader = createPrivateAgentReader(env, scope);
  const digest = random(), signature = ('0x' + '01'.repeat(65)) as Hex;
  const init = { mode: 0, custodians: [ap1.manager.address], trustees: [], initialPasskeyX: 0n,
    initialPasskeyY: 0n, initialPasskeyRpIdHash: zeroHash, initialPasskeyCredentialIdDigest: zeroHash };
  const encode = (salt: bigint) => encodeFunctionData({ abi: agentAccountFactoryAbi, functionName: 'createAgentAccount',
    args: [init, [0, 0, 0, 0, 0, 0, 0], salt] });
  const make = (data: Hex, factory = ap1.factory.address) => {
    const plan = { chainId: ap1.chainId, factory, address: ap1.manager.address, factoryCalldata: data,
      initializationDigest: keccak256(data) };
    const wrapper = serializeErc6492Signature({ address: factory, data, signature });
    return { purpose: 'account-signature' as const, plan, digest, wrapper };
  };
  const q = make(encode(0n));
  for (const invalid of [make('0x12345678'), make(encode(1n)), make(encode(0n), ap1.manager.address),
    make((encode(0n) + '00') as Hex), { ...q, wrapper: signature },
    { ...q, plan: { ...q.plan, initializationDigest: random() } }, { ...q, wrapper: make(encode(1n)).wrapper }])
    expect(await reader.verify(invalid)).toBe(false);
  const a = { ...q, purpose: 'delegation-grant' as const }, b = { ...a, digest: random() };
  for (const other of [q, a, { ...b, plan: { ...b.plan, address: ap1.factory.address } },
    { ...b, plan: { ...b.plan, initializationDigest: random() } }, { ...b, wrapper: signature }])
    expect(await reader.verifyPairAt!(a, other)).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

// Only the test replaces the immutable installation pins. Run the adapter
// against a disposable factory and gate network access at the socket boundary.
it.runIf(core)('checks a real disposable key, passkey, revocation and transition to deployment', async () => {
  const { startLocalChain, softPasskey } = await load('packages/chain-state-viem/test/integration/local-chain.ts');
  const { guardNetwork } = await load('packages/chain-state-viem/test/integration/network-guard.ts');
  const { holderPolicy } = await load('packages/chain-state-viem/test/integration/holder-policy.ts');
  const chain = await startLocalChain();
  const { client, factory, pins: { rpcUrl, chainId } } = chain;
  const guard = guardNetwork(rpcUrl);
  try {
    const manager = await chain.deployDelegationManager();
    const { policy: p } = await holderPolicy(chain);
    expect(keccak256(probe)).toBe(p.simulation.probeCreationHash);
    const local = { ...ap1, chainId, genesisHash: p.genesisHash, proxyCodeHash: p.proxyCodeHash,
      factory: { ...p.simulation.factory, address: lower(factory) }, bootstrap: p.simulation.bootstrap,
      implementation: p.implementation, custody: p.simulation.custodyPolicy,
      manager: { address: lower(manager.address), codeHash: manager.codeHash },
      timestamp: p.simulation.bootstrap, allowedMethods: p.implementation, allowedTargets: p.simulation.custodyPolicy };
    vi.resetModules();
    vi.doMock('../src/private-agent-reader-ap1.js', () => ({ ap1: local }));
    const { createPrivateAgentReader: create } = await import('../src/private-agent-reader.js');
    const config = { chainId, factory: local.factory.address, agreementDigest: random(), manager: local.manager.address,
      enforcers: { timestamp: local.timestamp.address, allowedTargets: local.allowedTargets.address, allowedMethods: local.allowedMethods.address } };
    const batches: number[] = [];
    let checkpoints = 0;
    const finality = { async verifiedHead() {
      checkpoints++;
      const b = await client.getBlock({ blockTag: 'latest' });
      return { height: Number(b.number), epoch: ap1.epoch, hash: b.hash, stateRoot: b.stateRoot, timestamp: Number(b.timestamp) };
    } };
    const send = globalThis.fetch;
    let reads = 0, forbidden = 0, revoked: Hex | undefined, substitutions = 0;
    const allowed = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getStorageAt', 'eth_call']);
    const route = async (url: string, init: RequestInit) => {
      if (url !== rpc) return send(url, init);
      const batch = JSON.parse(String(init.body));
      batches.push(batch.length);
      for (const q of batch) {
        if (!allowed.has(q.method)) { forbidden++; throw Error(); }
        if (!['eth_chainId', 'eth_getBlockByNumber'].includes(q.method) && !q.params.at(-1).requireCanonical)
          throw Error('unpinned read');
        reads++;
      }
      const r = await send(rpcUrl, init);
      if (revoked && batch.some((q: { params: { to?: string }[] }) => q.params[0]?.to === local.manager.address)) {
        // Emulate a newly revoked digest, leaving every other contract read real.
        const rows = await r.json() as { id: number; result: string }[];
        for (const row of rows) if (batch[row.id].params[0]?.to === local.manager.address &&
            batch[row.id].params[0].data.endsWith(revoked.slice(2))) {
          row.result = toHex(1n, { size: 32 }); substitutions++;
        }
        return Response.json(rows);
      }
      return r;
    };
    vi.stubGlobal('fetch', route);
    vi.spyOn(Date, "now").mockImplementation(() => chain.clock.now * 1000);
    const reader = create({ ...env, TOWN_FINALITY: finality }, config);
    const key = privateKeyToAccount(generatePrivateKey());
    const { AgentAccountClient } = await load('packages/agent-account/dist/index.js');
    const account = new AgentAccountClient({ chainId, rpcUrl, factory, entryPoint: chain.entryPoint });
    const start = await client.getBlock({ blockTag: 'latest' });
    const digest = random();
    const plan = await account.describeAgentAccount({ salt: 0n, custodians: [key.address] });
    const address = lower(plan.address);
    expect(await reader.state(address)).toBe('undeployed');
    expect([batches.splice(0).length, checkpoints]).toEqual([2, 2]);
    checkpoints = 0;
    const fresh = await reader.describe({ address, controller: { kind: 'key', signer: lower(key.address) } });
    expect(fresh?.factoryCalldata).toBe(plan.factoryCalldata);
    expect([batches.splice(0).length, checkpoints]).toEqual([2, 2]);
    checkpoints = 0;
    const wrapper = serializeErc6492Signature({ address: factory, data: plan.factoryCalldata,
      signature: await key.signMessage({ message: { raw: digest } }) });
    const q = { plan: fresh!, wrapper, digest, purpose: 'account-signature' as const };
    expect(await reader.verify(q)).toBe(true);
    expect(await reader.verify({ ...q, digest: random() })).toBe(false);
    batches.length = 0; checkpoints = 0;
    expect(await reader.verifyAt!({ ...q, purpose: 'delegation-grant' })).toEqual({
      block: Number(start.number), epoch: ap1.epoch, checkedAt: chain.clock.now,
    });
    expect([batches.length, checkpoints]).toEqual([3, 2]);
    expect(await reader.verify({ ...q, purpose: 'delegation-grant' })).toBe(true);
    expect([batches.length, checkpoints]).toEqual([6, 4]);
    const other = random();
    const first = { ...q, purpose: 'delegation-grant' as const };
    const second = { ...first, digest: other, wrapper: serializeErc6492Signature({ address: factory,
      data: plan.factoryCalldata, signature: await key.signMessage({ message: { raw: other } }) }) };
    batches.length = 0; checkpoints = 0;
    expect(await reader.verifyPairAt!(first, second)).toEqual({
      block: Number(start.number), epoch: ap1.epoch, checkedAt: chain.clock.now,
    });
    expect([batches.length, checkpoints]).toEqual([3, 2]);
    expect(batches.slice(1)).toEqual([2, 1]);
    expect(await reader.verifyPairAt!(first, { ...second, digest: random() })).toBeNull();
    expect(await reader.verifyPairAt!({ ...first, digest: random() }, second)).toBeNull();
    revoked = digest;
    expect(await reader.verify({ ...q, purpose: 'delegation-grant' })).toBe(false);
    expect(substitutions).toBe(1);
    expect(await reader.verifyAt!({ ...q, purpose: 'delegation-grant' })).toBeNull();
    for (const id of [digest, other]) {
      revoked = id;
      batches.length = 0;
      expect(await reader.verifyPairAt!(first, second)).toBeNull();
      expect(batches.length).toBe(1); // no probe after either failed revocation check
    }
    expect(substitutions).toBe(4);
    revoked = undefined;
    const passkey = softPasskey();
    const pk = await account.describeAgentAccount({ salt: 0n, passkey });
    const enrolled = await reader.describe({ address: lower(pk.address), controller: { kind: 'passkey',
      credentialIdDigest: passkey.credentialIdDigest, rpIdHash: passkey.rpIdHash,
      x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) } });
    expect(enrolled?.factoryCalldata).toBe(pk.factoryCalldata);
    const assertion = serializeErc6492Signature({ address: factory, data: pk.factoryCalldata,
      signature: await passkey.signDigest(digest) });
    expect(await reader.verify({ ...q, plan: enrolled!, wrapper: assertion })).toBe(true);
    expect((await client.getBlock({ blockTag: 'latest' })).hash).toBe(start.hash);
    // A valid head one block behind can race the node. Re-read from
    // scratch exactly once and require a new verified checkpoint.
    const prev = await client.getBlock({ blockNumber: start.number - 1n });
    const stale = { height: Number(prev.number), epoch: ap1.epoch, hash: prev.hash,
      stateRoot: prev.stateRoot, timestamp: Number(prev.timestamp) };
    const verifiedHead = vi.fn(finality.verifiedHead).mockResolvedValueOnce(stale).mockResolvedValueOnce(stale);
    const advancing = create({ ...env, TOWN_FINALITY: { verifiedHead } }, config);
    expect(await advancing.verify(q)).toBe(true);
    expect(verifiedHead).toHaveBeenCalledTimes(4);
    // Even after both successful simulations the exit checkpoint is mandatory.
    const current = await finality.verifiedHead();
    verifiedHead.mockClear().mockResolvedValueOnce(current).mockResolvedValueOnce({ ...current, stateRoot: random() });
    expect(await advancing.verifyPairAt!(first, second)).toBeNull();
    expect(verifiedHead).toHaveBeenCalledTimes(2);
    verifiedHead.mockClear().mockResolvedValue(stale);
    expect(await advancing.verify(q)).toBe(false);
    expect(verifiedHead).toHaveBeenCalledTimes(5);
    verifiedHead.mockClear().mockResolvedValueOnce(stale).mockResolvedValueOnce({ ...stale, hash: random() });
    expect(await advancing.verify(q)).toBe(false);
    expect(verifiedHead).toHaveBeenCalledTimes(2);
    expect(reads).toBeGreaterThan(0);
    expect(forbidden).toBe(0);

    // The test deploys locally through a separate fixture client.
    const wallet = createWalletClient({ chain: foundry, transport: http(rpcUrl) });
    const [payer] = await wallet.getAddresses();
    if (!payer || chainId !== foundry.id) throw Error('Requires loopback Anvil');
    await wallet.sendTransaction({ account: payer, to: factory, data: plan.factoryCalldata });
    await chain.settle();
    expect(await reader.state(address)).toBe('deployed');
    expect(await reader.verifyPairAt!(first, second)).toBeNull();
    expect(await reader.verify(q)).toBe(false);
    expect(guard.refused).toEqual([]);
  } finally {
    vi.doUnmock('../src/private-agent-reader-ap1.js');
    vi.unstubAllGlobals();
    guard.restore();
    await chain.stop();
  }
}, 120000);
