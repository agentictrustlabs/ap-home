// Two chains for account-only Email Verified, behind the same doors a Worker has (its JSON-RPC reader, the finality
// service) and the issuer account's one way to send a call.
//   fakeAccountChain   a table that answers the reads; for the negatives, with a clock a test can move
//   localAccountChain  a loopback Anvil with the REAL contracts (fixtures/account-email-contracts.json.gz: bytecode of
//                      Ring 0 packages/contracts at 22f3b16d): factory, account, approved hashes, delegation, registry
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import {
  createPublicClient, createTestClient, createWalletClient, decodeFunctionData, encodeFunctionData, encodeFunctionResult, http, keccak256, parseAbi, parseEther,
  recoverAddress, zeroAddress, zeroHash, type Abi, type Address, type Hex,
} from 'viem';
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { approvedHashKey } from '@agenticprimitives/agent-account';
import { credentialStandingAbi } from '@agenticprimitives/chain-state-viem';
import { APPROVED_DIGEST_SENTINEL } from '@agenticprimitives/delegation';
import type { Finality } from '@ap-home/shared/verified-chain';
import type { SentOperation } from '../../src/issuer-sender.js';

export const CHAIN_URL = 'https://chain.example';
export interface AccountChain {
  /** The loopback node, when there is one. */
  rpcUrl?: string;
  chainId: number; issuer: Address; custodian: PrivateKeyAccount; custodyEpoch: number; now(): number;
  genesisHash: Hex; registry: { address: Address; codeHash: Hex }; approvedAccounts: { codeHashes: Hex[]; implementations: Address[] };
  approvedHashRegistry: Address; delegationManager: Address; validator: Address;
  /** The JSON-RPC body a Worker posts to `CHAIN_URL`. */
  rpc(body: unknown): Promise<unknown>;
  finality: Finality;
  /** One call from the issuer's account. */
  send(call: { to: Address; data: Hex }): Promise<SentOperation>;
  approve(hash: Hex, on: boolean): Promise<void>;
  sent: { to: Address; data: Hex }[];
  stop(): Promise<void>;
}
const a = (c: string) => ('0x' + c.repeat(40)) as Address, h = (c: string) => ('0x' + c.repeat(64)) as Hex;

const READS = [...parseAbi([
  'function custodyEpoch() view returns (uint64)', 'function isValidSignature(bytes32,bytes) view returns (bytes4)', 'function isApproved(address,bytes32) view returns (bool)',
  'function isRevoked(bytes32) view returns (bool)', 'function isValidSig(address,bytes32,bytes) returns (bool)', 'function isValidSigView(address,bytes32,bytes) view returns (bool)',
]), ...credentialStandingAbi] as unknown as Abi;

export function fakeAccountChain(start = 1_800_000_000) {
  const custodian = privateKeyToAccount(generatePrivateKey());
  const issuer = a('1'), registry = a('2'), implementation = a('3'), ACCOUNT = '0x6001' as Hex, REGISTRY = '0x6002' as Hex;
  const state = { now: start, height: 100, epoch: 1, custodian: custodian.address, revoked: new Set<Hex>(), approved: new Set<string>(), down: false, revertNext: false, loseNext: false };
  const anchored = new Map<Hex, [bigint, bigint]>(), revokedAt = new Map<Hex, bigint>(), suspension = new Map<Hex, [bigint, boolean]>();
  const blockHash = (n: number) => ('0x' + n.toString(16).padStart(8, '0') + 'ab'.repeat(28)) as Hex, times = new Map<number, number>([[0, start - 1000]]);
  const time = (n: number) => { if (!times.has(n)) times.set(n, state.now); return times.get(n)!; };
  const signedBy = async (digest: Hex, sig: Hex) => sig.length === 132 && (await recoverAddress({ hash: digest, signature: sig })) === state.custodian;
  const sent: AccountChain['sent'] = [];
  const one = async ({ id, method, params }: { id: number; method: string; params: never[] }) => {
    const answer = async (): Promise<unknown> => {
      const p = params as unknown[];
      if (method === 'eth_chainId') return '0x29';
      if (method === 'eth_getBlockByNumber') { const n = Number(p[0]); return { number: '0x' + n.toString(16), hash: blockHash(n), stateRoot: h('c'), timestamp: '0x' + time(n).toString(16) }; }
      if ((p.at(-1) as { requireCanonical?: boolean })?.requireCanonical !== true) throw Error('an unpinned read');
      if (method === 'eth_getCode') return p[0] === issuer ? ACCOUNT : String(p[0]).toLowerCase() === registry ? REGISTRY : '0x';
      if (method === 'eth_getStorageAt') return '0x' + implementation.slice(2).padStart(64, '0');
      const { functionName, args = [] } = decodeFunctionData({ abi: READS, data: (p[0] as { data: Hex }).data }) as { functionName: string; args?: readonly never[] };
      const g = args as readonly unknown[] as readonly Hex[];
      const result = functionName === 'custodyEpoch' ? BigInt(state.epoch)
        : functionName === 'isValidSignature' ? (await signedBy(g[0]!, g[1]!) ? '0x1626ba7e' : '0xffffffff')
        : functionName === 'isApproved' ? state.approved.has(g[1]!)
        : functionName === 'isRevoked' ? state.revoked.has(g[0]!)
        : functionName.startsWith('isValidSig') ? (g[2] === APPROVED_DIGEST_SENTINEL ? state.approved.has(approvedHashKey(g[1]!, BigInt(state.epoch))) : (await recoverAddress({ hash: g[1]!, signature: g[2]! })).toLowerCase() === g[0]!.toLowerCase())
        : functionName === 'getInclusion' ? anchored.get(g[0]!) ?? [0n, 0n] : functionName === 'getRevokeOffchain' ? revokedAt.get(g[1]!) ?? 0n : suspension.get(g[1]!) ?? [0n, false];
      return encodeFunctionResult({ abi: READS, functionName, result } as never);
    };
    try { return { jsonrpc: '2.0', id, result: await answer() }; } catch (e) { return { jsonrpc: '2.0', id, error: { code: 3, message: String(e) } }; }
  };
  const chain: AccountChain & { state: typeof state } = {
    state, sent, chainId: 41, issuer, custodian, custodyEpoch: 1, now: () => state.now, genesisHash: blockHash(0), registry: { address: registry, codeHash: keccak256(REGISTRY) },
    approvedAccounts: { codeHashes: [keccak256(ACCOUNT)], implementations: [implementation] }, approvedHashRegistry: a('4'), delegationManager: a('a'), validator: a('9'),
    rpc: async (body) => { if (state.down) throw Error('down'); return Array.isArray(body) ? Promise.all(body.map(one)) : one(body as never); },
    finality: { verifiedHead: async () => state.down ? null : { height: state.height, hash: blockHash(state.height), stateRoot: h('c'), timestamp: time(state.height), epoch: 'ep_test' } },
    async send(call) {
      sent.push(call);
      if (state.revertNext) { state.revertNext = false; return { blockNumber: 1n, blockHash: h('1'), outcome: 'reverted' }; }
      if (call.to !== registry) throw Error('another target');
      state.height++;
      const { functionName, args } = decodeFunctionData({ abi: credentialStandingAbi, data: call.data }) as { functionName: string; args: readonly [Hex, bigint, boolean] };
      if (functionName === 'timestamp') anchored.set(args[0], [BigInt(time(state.height)), BigInt(state.height)]);
      else if (functionName === 'revokeOffchain') revokedAt.set(args[0], BigInt(time(state.height)));
      else { const [revision] = suspension.get(args[0]) ?? [0n]; if (revision !== args[1]) throw Error('revision'); suspension.set(args[0], [revision + 1n, args[2]]); }
      if (state.loseNext) { state.loseNext = false; throw Error('no receipt'); }
      return { blockNumber: BigInt(state.height), blockHash: blockHash(state.height), outcome: 'ran' };
    },
    async approve(hash, on) { const k = approvedHashKey(hash, 1n); if (on) state.approved.add(k); else state.approved.delete(k); },
    stop: async () => undefined,
  };
  return chain;
}

export const anvilHere = (): boolean => spawnSync('anvil', ['--version'], { stdio: 'ignore' }).status === 0;

export async function localAccountChain(): Promise<AccountChain & { rpcUrl: string }> {
  const contracts = JSON.parse(gunzipSync(readFileSync(new URL('../fixtures/account-email-contracts.json.gz', import.meta.url))).toString()) as Record<string, { abi: Abi; bytecode: Hex }>;
  const anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', '0', '--accounts', '1', '--slots-in-an-epoch', '1', '--hardfork', 'osaka'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise<void>((r) => { anvil.once('exit', () => r()); anvil.once('error', () => r()); });
  const kill = () => { anvil.kill('SIGKILL'); };
  process.once('exit', kill);
  const stop = async () => { kill(); await exited; process.off('exit', kill); };
  try {
    const port = await new Promise<string>((ok, no) => {
      const timer = setTimeout(() => no(Error('Anvil did not start')), 15_000);
      let text = '';
      anvil.stdout.on('data', (c) => { const hit = /Listening on 127\.0\.0\.1:(\d+)/.exec(text += String(c)); if (hit) { clearTimeout(timer); ok(hit[1]!); } });
    });
    const rpcUrl = 'http://127.0.0.1:' + port, options = { chain: foundry, transport: http(rpcUrl, { retryCount: 0 }), cacheTime: 0, pollingInterval: 30 };
    const client = createPublicClient(options), wallet = createWalletClient(options), test = createTestClient({ ...options, mode: 'anvil' });
    const [payer] = await wallet.getAddresses() as [Address];
    const mined = async (hash: Hex) => { const r = await client.waitForTransactionReceipt({ hash }); if (r.status !== 'success') throw Error('reverted'); return r; };
    const deploy = async (name: string, args: unknown[] = []) => (await mined(await wallet.deployContract({ account: payer, abi: contracts[name]!.abi, bytecode: contracts[name]!.bytecode, args }))).contractAddress!.toLowerCase() as Address;
    const entryPoint = await deploy('EntryPoint'), policy = await deploy('CustodyPolicy'), validator = await deploy('UniversalSignatureValidator'), registry = await deploy('CredentialStandingRegistry');
    const hashes = await deploy('ERC1967Proxy', [await deploy('ApprovedHashRegistry'), encodeFunctionData({ abi: contracts.ApprovedHashRegistry!.abi, functionName: 'initialize', args: [zeroAddress] })]);
    const delegationManager = await deploy('DelegationManager', [zeroAddress]);
    const factory = await deploy('AgentAccountFactory', [entryPoint, delegationManager, policy, payer, payer, payer, hashes, false, zeroAddress]);
    const f = { address: factory, abi: contracts.AgentAccountFactory!.abi };
    const custodian = privateKeyToAccount(generatePrivateKey());
    const init = [{ mode: 0, custodians: [custodian.address], trustees: [], initialPasskeyCredentialIdDigest: zeroHash, initialPasskeyX: 0n, initialPasskeyY: 0n, initialPasskeyRpIdHash: zeroHash }, [0, 0, 0, 0, 0, 0, 0], 0n];
    const issuer = (await client.readContract({ ...f, functionName: 'getAddressForAgentAccount', args: init }) as Address).toLowerCase() as Address;
    await mined(await wallet.writeContract({ account: payer, ...f, functionName: 'createAgentAccount', args: init }));
    const implementation = (await client.readContract({ ...f, functionName: 'accountImplementation' }) as Address).toLowerCase() as Address;
    await test.setBalance({ address: issuer, value: parseEther('1') });
    const settle = () => test.mine({ blocks: 3, interval: 0 });
    // Anvil sends the account's calls itself: the account's code and storage run, the ERC-4337 envelope around them does not.
    const sent: AccountChain['sent'] = [];
    const send = async (call: { to: Address; data: Hex }): Promise<SentOperation> => {
      sent.push(call);
      await test.impersonateAccount({ address: issuer });
      try { const r = await mined(await wallet.sendTransaction({ account: issuer, ...call })); await settle(); return { blockNumber: r.blockNumber, blockHash: r.blockHash, outcome: 'ran' }; }
      finally { await test.stopImpersonatingAccount({ address: issuer }); }
    };
    await settle();
    const code = async (address: Address) => keccak256((await client.getCode({ address }))!);
    const agent = contracts.AgentAccount!.abi;
    return {
      rpcUrl, chainId: foundry.id, issuer, custodian, sent, send, stop, now: () => Math.floor(Date.now() / 1000), approvedHashRegistry: hashes, delegationManager, validator,
      custodyEpoch: Number(await client.readContract({ address: issuer, abi: agent, functionName: 'custodyEpoch' })),
      genesisHash: (await client.getBlock({ blockNumber: 0n })).hash, registry: { address: registry, codeHash: await code(registry) },
      approvedAccounts: { codeHashes: [await code(issuer)], implementations: [implementation] },
      rpc: async (body) => (await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json(),
      finality: { async verifiedHead() { const b = await client.getBlock({ blockTag: 'finalized' }); return { height: Number(b.number), hash: b.hash, stateRoot: b.stateRoot, timestamp: Number(b.timestamp), epoch: 'ep_test' }; } },
      async approve(hash, on) { await send({ to: issuer, data: encodeFunctionData({ abi: agent, functionName: on ? 'approveDigest' : 'revokeDigest', args: [hash] }) }); sent.pop(); },
    };
  } catch (e) { await stop(); throw e; }
}
