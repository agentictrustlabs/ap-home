// READ-ONLY (eth_call): can an owner's ONE signed operation enter the bridge, complete the move and take the new
// permission manager? Run against every account.  RPC_URL=… npx tsx scripts/chain-upgrade/simulate-one-signature.mts <record.json> <accounts.json>
import { createPublicClient, http, parseAbi, encodeFunctionData } from 'viem'; import { readFileSync } from 'node:fs';
const [,, recF, accF] = process.argv as string[]; const r = JSON.parse(readFileSync(recF!, 'utf8')), acc = JSON.parse(readFileSync(accF!, 'utf8')) as { a: `0x${string}` }[];
const c = createPublicClient({ transport: http(process.env.RPC_URL!, { retryCount: 4 }) });
const A = parseAbi(['function executeBatch((address target,uint256 value,bytes data)[] calls)', 'function upgradeToAndCall(address,bytes)', 'function completeMove(bytes)', 'function setDelegationManager(address)', 'function approveDigest(bytes32)']);
const f = (n: any, args: any) => encodeFunctionData({ abi: A, functionName: n, args } as any);
let ok = 0; const bad: string[] = [];
for (let i = 0; i < acc.length; i += 25) await Promise.all(acc.slice(i, i + 25).map(async ({ a }) => {
  const data = f('executeBatch', [[f('upgradeToAndCall', [r.generation5Bridge, '0x']), f('completeMove', ['0x']), f('setDelegationManager', [r.delegationManager]), f('approveDigest', [`0x${'11'.repeat(32)}`])].map((d) => ({ target: a, value: 0n, data: d }))]);
  await c.call({ account: r.entryPoint, to: a, data, gas: 3_000_000n }).then(() => { ok++; }, (e) => { bad.push(`${a} ${String(e.shortMessage ?? e).slice(0, 120)} ${String(e.cause?.data ?? '').slice(0, 74)}`); });
}));
console.log(`one signature is enough for ${ok} of ${acc.length}`); for (const b of bad.slice(0, 5)) console.log(b);
