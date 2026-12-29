// MOVE the accounts whose owners' keys are held here (demo people, their agents, operator accounts) to the new contracts.
// Everyone else moves at their next signature (apps/home/src/lib/account-generation.ts): only an owner can move an account.
// Each account's owner signs one operation: enter the bridge, complete the move, take the new permission manager. All
// three or none. The chain caps one transaction at 16,777,216 gas. Several accounts travel in one transaction; each succeeds or fails alone. Safe to repeat.
// An owner key held by the KEY SERVICE signs there: VAULT_ESTATE=<id> (its runtime settings name the key) and
// VAULT_TENANT / VAULT_LABEL as the key service has them, with the operator's Azure sign-in. The token stays in memory.
//   RPC_URL=… KEY_FILES=a.json,b.json RELAYER_KEY_FILE=… npx tsx scripts/chain-upgrade/move-accounts.mts <record.json> <accounts.json> [--only 0x…,0x…] [--run]
// Without --run it only counts. Keys are read from the files and never printed.
import { AgentAccountClient, buildExecuteBatchCallData } from '@agenticprimitives/agent-account';
import { createPublicClient, createWalletClient, decodeEventLog, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { LocalAccount } from 'viem';
import { readFileSync } from 'node:fs';
import { moveCalls, needsMove, type GenerationReader } from '../../apps/home/src/lib/account-generation.ts';
const [,, recF, accF, ...rest] = process.argv as string[]; const r = JSON.parse(readFileSync(recF!, 'utf8')); const run = rest.includes('--run');
const only = rest.includes('--only') ? new Set(rest[rest.indexOf('--only') + 1]!.toLowerCase().split(',')) : null; const rpc = process.env.RPC_URL!;
const all = (JSON.parse(readFileSync(accF!, 'utf8')) as { a: Address; owners: Address[] }[]).filter((x) => !only || only.has(x.a.toLowerCase()));
const keys = new Map<string, LocalAccount>();
const take = (v: unknown): void => { if (typeof v === 'string') { if (/^(0x)?[0-9a-fA-F]{64}$/.test(v.trim())) { try { const k = privateKeyToAccount((v.trim().startsWith('0x') ? v.trim() : `0x${v.trim()}`) as Hex); keys.set(k.address.toLowerCase(), k); } catch { /* a digest, not a key */ } } } else if (v && typeof v === 'object') Object.values(v).forEach(take); };
for (const f of (process.env.KEY_FILES ?? '').split(',').filter(Boolean)) { const t = readFileSync(f, 'utf8'); let j: unknown = t; try { j = JSON.parse(t); } catch { /* a bare key */ } take(j); }
if (process.env.VAULT_ESTATE) { const { vaultOwner } = await import('./vault-owner.mts'); const k = await vaultOwner(process.env.VAULT_ESTATE); keys.set(k.address.toLowerCase(), k); console.log(`the key service holds ${k.address}`); }
const chain = { id: Number(r.chainId), name: 'estate', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
const pc = createPublicClient({ chain, transport: http(rpc, { retryCount: 4 }), pollingInterval: 300 });
const mine = all.filter((x) => x.owners.some((o) => keys.has(o.toLowerCase()))); const todo: typeof mine = [];
for (let i = 0; i < mine.length; i += 25) { const c = mine.slice(i, i + 25); const n = await Promise.all(c.map((x) => needsMove(pc as unknown as GenerationReader, x.a, r.previousGeneration.agentAccountFactory))); c.forEach((x, k) => { if (n[k]) todo.push(x); }); }
console.log(`accounts ${all.length} · owner's key held here ${mine.length} · still to move ${todo.length}`);
if (run && todo.length) {
  const relayer = createWalletClient({ account: privateKeyToAccount(readFileSync(process.env.RELAYER_KEY_FILE!, 'utf8').trim() as Hex), chain, transport: http(rpc) });
  const client = new AgentAccountClient({ rpcUrl: rpc, chainId: chain.id, entryPoint: r.entryPoint, factory: r.agentAccountFactory });
  const EP = parseAbi(['struct Op { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }', 'function handleOps(Op[] ops, address beneficiary)', 'event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)']);
  let done = 0; const failed: string[] = [];
  for (let i = 0; i < todo.length; i += 6) {
    const ops = await Promise.all(todo.slice(i, i + 6).map(async (x) => {
      const b = await client.buildCallUserOp({ sender: x.a, callData: buildExecuteBatchCallData(moveCalls(x.a, r.generation5Bridge, r.delegationManager)), paymaster: r.smartAgentPaymaster, callGasLimit: 1_500_000n });
      return { ...b.userOp, signature: await keys.get(x.owners.find((o) => keys.has(o.toLowerCase()))!.toLowerCase())!.signMessage({ message: { raw: b.userOpHash } }) };
    }));
    const hash = await relayer.writeContract({ address: r.entryPoint, abi: EP, functionName: 'handleOps', args: [ops as never, relayer.account.address], gas: 16_700_000n, gasPrice: 0n } as never);
    const rc = await pc.waitForTransactionReceipt({ hash }); if (rc.status !== 'success') throw new Error(`transaction ${hash} reverted: nothing in it moved`);
    for (const l of rc.logs) { try { const e = decodeEventLog({ abi: EP, data: l.data, topics: l.topics }) as { args: { sender: string; success: boolean } }; if (e.args.success) done++; else failed.push(e.args.sender); } catch { /* another contract's */ } }
    console.log(`moved ${done} of ${todo.length} · gas ${rc.gasUsed}`);
  }
  if (failed.length) { console.log('NOT moved:', failed.join(' ')); process.exitCode = 1; }
}
