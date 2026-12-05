// Spec 450 M12. One new test-only grant per run. The demo owner revokes only that grant through its Home.
import assert from 'node:assert/strict';
import { createPublicClient, defineChain, encodeFunctionData, http, parseAbi, toEventSelector, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { buildVaultRecordScopeCaveat, mintDelegationToken, hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { buildExecuteBatchCallData } from '@agenticprimitives/agent-account';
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
  'function verifyAuthorization((address delegator,address delegate,bytes32 authority,(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature)[] delegations,address sender) view returns(bool,string)',
  'function isRevoked(bytes32 digest) view returns(bool)', 'event DelegationRevoked(bytes32 indexed delegationHash)',
]);
const revoked = (blockNumber: bigint) => client.readContract({ address: manager, abi, functionName: 'isRevoked', args: [digest], blockNumber });
// An offline child names this parent by its signed digest and inherits its exact caveats.
const childAddress = privateKeyToAccount(generatePrivateKey()).address;
const child: Delegation = { ...grant, delegator: delegate.address, delegate: childAddress, authority: digest };
const childDigest = hashDelegation(child, chainId, manager);
child.signature = await delegate.signMessage({ message: { raw: childDigest } });
const asTuple = (d: Delegation) => ({ ...d, caveats: d.caveats.map(c => ({ ...c, args: c.args ?? '0x' })) });
const chainStatus = (blockNumber: bigint) => client.readContract({ address: manager, abi, functionName: 'verifyAuthorization',
  args: [[asTuple(child), asTuple(grant)], childAddress], blockNumber });
const before = await client.getBlock();
assert.equal(await revoked(before.number), false);
assert.deepEqual(await chainStatus(before.number), [true, '']);
const initial = await read();
assert.ok(initial.ok && initial.status === 200 && Array.isArray(initial.body.records), 'expected an authorized native read, got ' + initial.status);
// Park a proposed read grant on a synthetic Library document. No document grant is signed.
const identity = { agent: person.actor, privateKey, wire };
const ask = (body: Record<string, unknown>) => callAsPerson(identity, runtime, '/harness/ask', { addressee: person.actor, ...body });
const id = 'aims-revocation-' + crypto.randomUUID();
const save = await ask({ message: 'Save my private audit fixture ' + id, plan: { steps: [{ id: 's0', toolId: 'library.file.save',
  args: { id, name: id + '.md', kind: 'md', text: 'Disposable Faithnet revocation fixture.', accessPolicy: 'private' } }] } });
assert.ok(save.ok && (save.body.reply as { result?: { saved?: boolean } })?.result?.saved, 'could not save the private fixture');
const proposal = await ask({ message: 'Grant a one-day read of my audit fixture ' + id, plan: { steps: [{ id: 's0', toolId: 'library.grant.issue',
  args: { id, delegate: childAddress, validDays: 1 } }] } });
assert.ok(proposal.ok, 'could not request a parked run');
const parked = proposal.body.reply as { kind?: string; runRef?: string; delegator?: string; alsoApprove?: { purpose: string }[] };
assert.ok(parked?.kind === 'authority_required' && parked.delegator?.toLowerCase() === person.actor &&
  typeof parked.runRef === 'string' && parked.alsoApprove?.some(a => a.purpose.includes(id)), 'expected an approval for this fixture');
const runRef = parked.runRef;
console.log('parked synthetic owner request', runRef);
const ownerHeaders = await homeHeaders(person);
let stopped = false;
async function cancelFixture() {
  const res = await post(runtime + '/harness/cancel', { session: person.token, addressee: person.actor, runRef, note: 'AIMS demo completed' }, ownerHeaders);
  const result = await res.json();
  assert.ok(res.ok && result.ok && result.state === 'canceled' && Array.isArray(result.happened) && result.stoppedAfter === result.happened.length,
    'expected owner cancellation with a checkpoint summary, status ' + res.status + ', result ' + (result.state ?? result.error ?? 'unknown'));
  stopped = true;
  return result.stoppedAfter as number;
}
// Each resource has its own grant shape. Revoke both disposable grants in the same account transaction.
const vaultResource = 'aims-revocation-' + crypto.randomUUID();
const vaultGrant: Delegation = { ...grant, caveats: [grant.caveats[0], buildVaultRecordScopeCaveat([
  {server: 'demo-mcp', resources: ['vault:' + vaultResource], ops: ['read']}])], signature: '0x' };
const vaultDigest = hashDelegation(vaultGrant, chainId, manager);
const controlGrant = { ...vaultGrant, salt: vaultGrant.salt + 1n };
const controlDigest = hashDelegation(controlGrant, chainId, manager);
for (const issued of [vaultGrant, controlGrant]) {
  const response = await post(home + '/connect/persona-sign', { digest: hashDelegation(issued, chainId, manager) }, { authorization: ownerHeaders.authorization });
  assert.ok(response.ok);
  issued.signature = (await response.json()).signature;
}
const vaultEndpoint = 'https://edge.faithnet.io/mcp/vault/get';
const { authorization: _homeBearer, ...vaultHeaders } = ownerHeaders;
async function vaultRead(issued = vaultGrant) {
  const { token } = await mintDelegationToken({ iss: 'faithnet-aims-observer', aud: 'urn:mcp:server:person', sub: person.actor,
    delegation: issued, sessionKeyAddress: delegate.address, ttlSeconds: 60, usageLimit: 1 }, message => delegate.signMessage({ message }));
  const res = await post(vaultEndpoint, { token, recordType: vaultResource }, vaultHeaders);
  return { status: res.status, body: await res.json() };
}
try {
  // Generation 4 lets the delegator revoke its own struct without publishing the usable grant signature.
  const callData = buildExecuteBatchCallData([grant, vaultGrant].map(issued => ({ to: manager as Hex, value: 0n,
    data: encodeFunctionData({ abi, functionName: 'revokeDelegationByOwner', args: [{ ...issued,
      caveats: issued.caveats.map(c => ({ ...c, args: c.args ?? '0x' })), signature: '0x' }] }) })));
  const headers = ownerHeaders;
  const build = await post(home + '/a2a/account/build-call-userop', { sender: person.actor, callData, session: person.token }, headers);
  const built = await build.json();
  assert.ok(build.ok && built.ok && /^0x[0-9a-f]{64}$/i.test(built.userOpHash), 'Home could not prepare the test-grant revocation');
  assert.ok(built.userOp.sender.toLowerCase() === person.actor && built.userOp.callData.toLowerCase() === callData.toLowerCase());
  const signing = await post(home + '/connect/persona-sign', { digest: built.userOpHash }, { authorization: headers.authorization });
  const { signature } = await signing.json();
  assert.ok(signing.ok && typeof signature === 'string');
  const [warmNative, warmVault] = await Promise.all([read(), vaultRead()]);
  assert.ok(warmNative.ok && warmVault.status === 200 && warmVault.body.ok && warmVault.body.owner.toLowerCase() === person.actor &&
    warmVault.body.recordType === vaultResource && warmVault.body.data === null, 'both deployed consumers must authorize only the disposable fixture');
  const submit = await post(home + '/a2a/account/submit-call-userop', { userOp: { ...built.userOp, signature }, session: person.token }, headers);
  const submitted = await submit.json();
  assert.ok(submit.ok && submitted.ok && /^0x[0-9a-f]{64}$/i.test(submitted.transactionHash), 'Home could not submit the test-grant revocation');
  const hash = submitted.transactionHash as Hex;
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 60_000, pollingInterval: 500 });
  assert.equal(receipt.status, 'success');
  const event = receipt.logs.filter(e => e.address.toLowerCase() === manager.toLowerCase() &&
    e.topics[0] === toEventSelector('DelegationRevoked(bytes32)'));
  assert.deepEqual(event.map(log => log.topics[1]).sort(), [digest, vaultDigest].sort());
  assert.equal(await revoked(receipt.blockNumber), true);
  const observed = Date.now();
  const [after, vaultAfter] = await Promise.all([read(), vaultRead()]);
  const refusedAt = Date.now();
  console.log(JSON.stringify({ vault: vaultEndpoint, transaction: hash, before: warmVault.status, firstReadAfterReceipt: vaultAfter.status,
    reason: typeof vaultAfter.body.error === 'string' ? vaultAfter.body.error.slice(0,100) : vaultAfter.body.code ?? null }));
  assert.equal(vaultAfter.status, 401);
  assert.equal(vaultAfter.body.error, 'auth failed'); // The public resource returns an opaque authentication refusal.
  assert.equal(await client.readContract({ address: manager, abi, functionName: 'isRevoked', args: [vaultDigest], blockNumber: receipt.blockNumber }), true);
  assert.equal(await client.readContract({ address: manager, abi, functionName: 'isRevoked', args: [controlDigest], blockNumber: receipt.blockNumber }), false);
  const controlAfter = await vaultRead(controlGrant);
  assert.ok(controlAfter.status === 200 && controlAfter.body.ok && controlAfter.body.owner.toLowerCase() === person.actor &&
    controlAfter.body.recordType === vaultResource && controlAfter.body.data === null,
    'the matching unrevoked control must still read the same empty fixture');


  // The child has no revocation of its own. Its existing chain stops validating at the parent's receipt block.
  assert.equal(await client.readContract({ address: manager, abi, functionName: 'isRevoked', args: [childDigest], blockNumber: receipt.blockNumber }), false);
  assert.deepEqual(await chainStatus(receipt.blockNumber), [false, 'revoked']);
  assert.equal((await client.getBlock({ blockNumber: before.number })).hash, before.hash);
  assert.ok(!after.ok && after.status === 401 && /app delegation did not verify/i.test(after.error), 'expected a native delegation refusal, got ' + after.status);
  const resumed = await ask({ runRef, supplied: [{ stepRef: 's0', data: { keep: 'yes' } }] });
  assert.ok(!resumed.ok && resumed.status === 401 && /app delegation did not verify/i.test(resumed.error),
    'expected a revoked caller to be refused before resume, status ' + resumed.status);
  assert.ok(Date.now() / 1000 < expires, 'grant expired during the exercise');
  assert.equal((await client.getBlock({ blockNumber: receipt.blockNumber })).hash, receipt.blockHash);
  const checkpointSteps = await cancelFixture();
  const listed = await post(runtime + '/harness/ask', { session: person.token, addressee: person.actor,
    message: 'List my read grants for my audit fixture ' + id,
    plan: { steps: [{ id: 's0', toolId: 'library.grants.list', args: { id, delegate: childAddress } }] } }, ownerHeaders);
  const reply = (await listed.json()).reply;
  const ledger = reply?.results?.find((step: { toolId: string }) => step.toolId === 'library.grants.list')?.result ?? reply?.result;
  assert.ok(listed.ok && ledger?.owner?.toLowerCase() === person.actor && Array.isArray(ledger.grants) && ledger.grants.length === 0,
    'expected the private ledger to contain no grant for the synthetic document and delegate');
  console.log(JSON.stringify({ chainId, resource: runtime + path, manager, grant: digest, fixture: person.handle, beforeBlock: Number(before.number),
    transaction: hash, revokedAtBlock: Number(receipt.blockNumber), blockHash: receipt.blockHash, firstRead: initial.status, firstReadAfterReceipt: after.status,
    vaultGrant: vaultDigest, vaultWarmRead: warmVault.status, vaultControlAfterReceipt: controlAfter.status, vaultFirstReadAfterReceipt: vaultAfter.status, revokedGrantsInTransaction: 2,
    childGrant: childDigest, childSeparatelyRevoked: false, derivedChainBefore: 'valid', derivedChainAfter: 'revoked',
    parkedRun: runRef, resumeStatus: resumed.status, ownerCanceled: stopped, checkpointSteps, documentGrantsIssued: 0,
    refusalObservedMsAfterReceiptCheck: refusedAt - observed, unexpired: true, value: 0, gasPrice: 0 }));
} catch (error) {
  if (!stopped) await cancelFixture().catch(cleanup => console.error(String(cleanup)));
  throw error;
}
console.log('✓ verify-faithnet-native-revocation · the next protected Estate read refused the same unexpired, revoked demo grant');
