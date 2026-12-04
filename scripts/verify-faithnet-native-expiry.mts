// Dry-run the same narrowly scoped native grant against real Faithchain block timestamps.
// The two RPCs evaluate the deployed manager and enforcers. They never submit a transaction.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createPublicClient, encodeFunctionData, hashTypedData, http, parseAbi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { delegationDomain, DELEGATION_EIP712_TYPES, encodeAllowedMethodsTerms, encodeAllowedTargetsTerms, encodeTimestampTerms, ROOT_AUTHORITY } from '@agenticprimitives/delegation';

const rpc = createPublicClient({ transport: http('https://a2a.faithnet.io/rpc'), cacheTime: 0 });
const chainId = 34348;
const manager = '0x3BBeCcC7a52E1CE04a3BF7E7404D3BCBF566C490';
const asset = '0xAe86bE64FAeC447e58DE215787e400DaDDD0FC89';
const clock = '0x5A11D8ff4E5Ef341c66C98dFD2441b5858d8e293';
const targets = '0x8421F81d4F5f7f64F2e518d8b2a12ef4C1d11088';
const methods = '0x2d1C7730D29Ba8aEE1D02f59eF0BBE88b439560e';
const abi = parseAbi(['function verifyAuthorizationForCall((address delegator,address delegate,bytes32 authority,(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature)[] delegations,address sender,address target,uint256 value,bytes data) view returns(bool,string)']);
assert.equal(await rpc.getChainId(), chainId);
const before = await rpc.getBlock();
const issuer = privateKeyToAccount(generatePrivateKey());
const delegate = privateKeyToAccount(generatePrivateKey()).address;
const data = encodeFunctionData({ abi: parseAbi(['function balanceOf(address) view returns(uint256)']), functionName: 'balanceOf', args: [delegate] });
const until = before.timestamp + 3n;
const wire = { delegator: issuer.address, delegate, authority: ROOT_AUTHORITY, salt: 1n,
  caveats: [{ enforcer: clock as Address, terms: encodeTimestampTerms(Number(before.timestamp), Number(until)), args: '0x' as Hex },
    { enforcer: targets as Address, terms: encodeAllowedTargetsTerms([asset]), args: '0x' as Hex },
    { enforcer: methods as Address, terms: encodeAllowedMethodsTerms([data.slice(0, 10) as Hex]), args: '0x' as Hex }] };
const digest = hashTypedData({ domain: delegationDomain(chainId, manager), primaryType: 'Delegation', types: DELEGATION_EIP712_TYPES, message: wire });
const signature = await issuer.signMessage({ message: { raw: digest } });
const verify = (blockNumber: bigint) => rpc.readContract({ address: manager, abi, functionName: 'verifyAuthorizationForCall',
  args: [[{ ...wire, signature }], delegate, asset, 0n, data], blockNumber });
const accepted = await verify(before.number);
assert.deepEqual(accepted, [true, '']);
const deadline = Date.now() + 90_000;
let after = await rpc.getBlock();
while (after.timestamp <= until && Date.now() < deadline) { await wait(2000); after = await rpc.getBlock(); }
assert.ok(after.timestamp > until && after.number > before.number, 'no newer chain timestamp after expiration');
assert.deepEqual(await verify(after.number), [false, 'caveat-failed']);
// A different block hash at either height invalidates the recorded comparison.
assert.equal((await rpc.getBlock({blockNumber: before.number})).hash, before.hash);
assert.equal((await rpc.getBlock({blockNumber: after.number})).hash, after.hash);
console.log(JSON.stringify({chainId, manager, grantDigest: digest, expiry: Number(until), method: 'balanceOf', value: 0,
  accepted: { block: Number(before.number), hash: before.hash, time: Number(before.timestamp) },
  refused: { block: Number(after.number), hash: after.hash, time: Number(after.timestamp) }, publicTransactions: 0}));
console.log('✓ verify-faithnet-native-expiry · identical signed read grant accepted inside its window and refused after expiry on Faithchain');
