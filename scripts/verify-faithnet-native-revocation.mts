// Spec 450 M12. One new test-only grant per run. The demo owner revokes only that grant through its Home.
import assert from 'node:assert/strict';
import { createPublicClient, defineChain, encodeFunctionData, http, parseAbi, parseEventLogs, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { callAsPerson } from '../apps/home-mcp/src/a2a.ts';
import { askGrant, chainId, fixtureAccount, homeHeaders, home, manager, post, runtime } from './lib/faithnet-demo-grant.mts';

const rpc = runtime + '/rpc';
const chain = defineChain({ id: chainId, name: 'Faithchain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const client = createPublicClient({ chain, transport: http(rpc), cacheTime: 0 });
assert.equal(await client.getChainId(), chain.id);
assert.equal(await client.getGasPrice(), 0n, 'expected the zero-fee Faithchain development deployment');
const person = await fixtureAccount('alice');
const privateKey = generatePrivateKey();
const delegate = privateKeyToAccount(privateKey);
const expires = Math.floor(Date.now() / 1000) + 600;
const { digest, grant, wire } = await askGrant(person, delegate.address, expires);
const path = '/harness/records';
const read = () => callAsPerson({ agent: person.actor, privateKey, wire }, runtime, path, { addressee: person.actor });
const abi = parseAbi([
  'function revokeDelegationByOwner((address delegator,address delegate,bytes32 authority,(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature) delegation)',
  'function isRevoked(bytes32 digest) view returns(bool)', 'event DelegationRevoked(bytes32 indexed delegationHash)',
]);
const revoked = (blockNumber: bigint) => client.readContract({ address: manager, abi, functionName: 'isRevoked', args: [digest], blockNumber });
const before = await client.getBlock();
assert.equal(await revoked(before.number), false);
const initial = await read();
assert.ok(initial.ok && initial.status === 200 && Array.isArray(initial.body.records), 'expected an authorized native read, got ' + initial.status);
// Generation 4 lets the delegator revoke its own struct without publishing the usable grant signature.
const inner = encodeFunctionData({ abi, functionName: 'revokeDelegationByOwner', args: [{ ...grant, caveats: grant.caveats.map(c => ({ ...c, args: c.args ?? '0x' })), signature: '0x' }] });
const callData = encodeFunctionData({ abi: parseAbi(['function execute(address target,uint256 value,bytes data)']),
  functionName: 'execute', args: [manager, 0n, inner] });
const headers = await homeHeaders(person);
const build = await post(home + '/a2a/account/build-call-userop', { sender: person.actor, callData, session: person.token }, headers);
const built = await build.json();
assert.ok(build.ok && built.ok && /^0x[0-9a-f]{64}$/i.test(built.userOpHash), 'Home could not prepare the test-grant revocation');
assert.ok(built.userOp.sender.toLowerCase() === person.actor && built.userOp.callData.toLowerCase() === callData.toLowerCase());
const signing = await post(home + '/connect/persona-sign', { digest: built.userOpHash }, { authorization: headers.authorization });
const { signature } = await signing.json();
assert.ok(signing.ok && typeof signature === 'string');
const submit = await post(home + '/a2a/account/submit-call-userop', { userOp: { ...built.userOp, signature }, session: person.token }, headers);
const submitted = await submit.json();
assert.ok(submit.ok && submitted.ok && /^0x[0-9a-f]{64}$/i.test(submitted.transactionHash), 'Home could not submit the test-grant revocation');
const hash = submitted.transactionHash as Hex;
const receipt = await client.waitForTransactionReceipt({ hash, timeout: 60_000, pollingInterval: 500 });
assert.equal(receipt.status, 'success');
const event = parseEventLogs({ abi, eventName: 'DelegationRevoked', logs: receipt.logs }).filter(e => e.address.toLowerCase() === manager.toLowerCase());
assert.equal(event.length, 1);
assert.equal(event[0].args.delegationHash, digest);
assert.equal(await revoked(receipt.blockNumber), true);
const observed = Date.now();
const after = await read();
const refusedAt = Date.now();
assert.ok(!after.ok && after.status === 401 && /app delegation did not verify/i.test(after.error), 'expected a native delegation refusal, got ' + after.status);
assert.ok(Date.now() / 1000 < expires, 'grant expired during the exercise');
assert.equal((await client.getBlock({ blockNumber: receipt.blockNumber })).hash, receipt.blockHash);
console.log(JSON.stringify({ chainId, resource: runtime + path, manager, grant: digest, fixture: person.handle, beforeBlock: Number(before.number),
  transaction: hash, revokedAtBlock: Number(receipt.blockNumber), blockHash: receipt.blockHash, firstRead: initial.status, firstReadAfterReceipt: after.status,
  refusalObservedMsAfterReceiptCheck: refusedAt - observed, unexpired: true, value: 0, gasPrice: 0 }));
console.log('✓ verify-faithnet-native-revocation · the next protected Estate read refused the same unexpired, revoked demo grant');
