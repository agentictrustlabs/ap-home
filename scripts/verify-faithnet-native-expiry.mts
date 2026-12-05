// Dry-run the same narrowly scoped native grant against real Faithchain block timestamps.
// The two RPCs evaluate the deployed manager and enforcers. They never submit a transaction.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createPublicClient, encodeFunctionData, hashTypedData, http, parseAbi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { delegationDomain, DELEGATION_EIP712_TYPES, encodeAllowedMethodsTerms, encodeAllowedTargetsTerms, encodeTimestampTerms, ROOT_AUTHORITY } from '@agenticprimitives/delegation';

import { askGrant, fixtureAccount, homeHeaders, readDemoVaultRecord, runtime, vaultEndpoint, vaultReadGrant } from './lib/faithnet-demo-grant.mts';
import { callAsPerson, isDelegationRefusal } from '../apps/home-mcp/src/a2a.ts';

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
// Exercise the actual Estate resource with the demo holder's ordinary Home signing path.
const person = await fixtureAccount('alice');
const key = generatePrivateKey();
const holder = privateKeyToAccount(key);
const vaultHeaders = await homeHeaders(person);
const recordType = 'aims-expiry-' + crypto.randomUUID();
const expiry = Math.floor(Date.now() / 1000) + 25;
const original = await askGrant(person, holder.address, expiry);
const originalVault = await vaultReadGrant(person, holder.address, expiry, recordType);
const readVault = (issued: typeof originalVault) => readDemoVaultRecord(issued.grant, holder, recordType, vaultHeaders);
function expectEmptyRecord(result: Awaited<ReturnType<typeof readVault>>) {
  assert.equal(result.status, 200);
  assert.ok(result.body.ok && result.body.owner?.toLowerCase() === person.actor && result.body.recordType === recordType && result.body.data === null);
}
function expectVaultRefusal(result: Awaited<ReturnType<typeof readVault>>) {
  assert.equal(result.status, 401);
  assert.equal(result.body.error, 'auth failed');
}
const resource = '/harness/records';
const read = (issued: typeof original) => callAsPerson({ agent: person.actor, privateKey: key, wire: issued.wire },
  runtime, resource, { addressee: person.actor });
const [first, vaultBefore] = await Promise.all([read(original), readVault(originalVault)]);
expectEmptyRecord(vaultBefore);
assert.ok(first.ok && first.status === 200 && Array.isArray(first.body.records), 'expected original scoped read');
assert.ok(Date.now() / 1000 < expiry, 'first read did not finish before expiry');
const deadlineMs = Date.now() + 90_000;
let observed = await rpc.getBlock();
while ((observed.timestamp <= BigInt(expiry) || Date.now() <= expiry * 1000) && Date.now() < deadlineMs) {
  await wait(1500);
  observed = await rpc.getBlock();
}
assert.ok(observed.timestamp > BigInt(expiry) && Date.now() > expiry * 1000, 'no observed block after the resource grant expired');
const [expired, vaultExpired] = await Promise.all([read(original), readVault(originalVault)]);
expectVaultRefusal(vaultExpired);
assert.ok(!expired.ok && isDelegationRefusal(expired.status, expired.error), 'expected the resource to refuse the expired wire');
const renewed = await askGrant(person, holder.address, Math.floor(Date.now() / 1000) + 90);
assert.notEqual(renewed.digest, original.digest);
const renewedVault = await vaultReadGrant(person, holder.address, Math.floor(Date.now() / 1000) + 90, recordType);
assert.notEqual(renewedVault.digest, originalVault.digest);
const [next, vaultNext] = await Promise.all([read(renewed), readVault(renewedVault)]);
expectEmptyRecord(vaultNext);
assert.ok(next.ok && next.status === 200 && Array.isArray(next.body.records), 'expected the same holder to read with its newly signed grant');
const [prior, vaultPrior] = await Promise.all([read(original), readVault(originalVault)]);
expectVaultRefusal(vaultPrior);
assert.ok(!prior.ok && isDelegationRefusal(prior.status, prior.error), 'expected original grant to remain expired');
console.log(JSON.stringify({ resource: runtime + resource, credentialClass: 'ask-as-me-wire', fixture: person.handle,
  originalDigest: original.digest, renewedDigest: renewed.digest, expiry, observedBlock: Number(observed.number),
  originalRead: first.status, expiredRead: expired.status, renewedRead: next.status, originalAfterRenewal: prior.status }));
console.log(JSON.stringify({ resource: vaultEndpoint, credentialClass: 'vault-record-scope-grant', fixture: person.handle,
  originalDigest: originalVault.digest, renewedDigest: renewedVault.digest, expiry, observedBlock: Number(observed.number),
  observedBlockHash: observed.hash, originalRead: vaultBefore.status, expiredRead: vaultExpired.status,
  renewedRead: vaultNext.status, originalAfterRenewal: vaultPrior.status, recordWasEmpty: true, publicTransactions: 0 }));
console.log('✓ verify-faithnet-native-expiry · the manager and the protected resource rejected expired grants and the holder renewed its resource grant');
