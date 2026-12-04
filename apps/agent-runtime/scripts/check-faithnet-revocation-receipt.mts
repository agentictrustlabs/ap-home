// A read-only, historical delivery of a signed Faithnet gate's real event to a separate instance of the released cache.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, toEventSelector, type Address, type Hex } from 'viem';
import { createAuthorityObservationCache, createChainAuthorityReader } from '@agenticprimitives/chain-state';
import { createViemChainProvider } from '@agenticprimitives/chain-state-viem';
import { outputFile, readRunnerKey, verifyScopedOutput } from '../../../scripts/lib/faithnet-gate-reports.mts';
import { chainId, home, manager, runtime } from '../../../scripts/lib/faithnet-demo-grant.mts';

if (!process.argv[2]) throw new Error('expected a signed Faithnet assessment directory');
const directory = resolve(process.argv[2]);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const key = readRunnerKey(root);
const gate = 'verify-faithnet-native-revocation';
const scope = key.scopes.find(s => s.gates.includes(gate))!;
const collection = JSON.parse(readFileSync(join(directory, 'estate.json'), 'utf8'));
let report;
for (const entry of collection.reports) {
  const verified = await verifyScopedOutput(entry.jws, key, scope.subject, directory);
  if (verified.gateId !== gate) continue;
  assert.ok(!report && verified.result === 'green' && verified.checks.skipped === 0);
  report = verified;
}
assert.ok(report);
const raw = readFileSync(join(directory, outputFile(report)), 'utf8').split('\n').find(line => line.startsWith('{'));
assert.ok(raw);
const evidence = JSON.parse(raw);
assert.equal(evidence.chainId, chainId);
assert.equal(evidence.manager.toLowerCase(), manager.toLowerCase());
assert.equal(evidence.fixture, 'alice');
const roster = await fetch(home + '/connect/demo-personas', { redirect: 'error' });
assert.equal(roster.status, 200);
const owner = (await roster.json()).personas.find((p: { handle: string }) => p.handle === evidence.fixture)?.sa.toLowerCase() as Address;
assert.match(owner, /^0x[a-f0-9]{40}$/);
const client = createPublicClient({ transport: http(runtime + '/rpc'), cacheTime: 0 });
assert.equal(await client.getChainId(), chainId);
const receipt = await client.getTransactionReceipt({ hash: evidence.transaction as Hex });
assert.ok(receipt.status === 'success' && receipt.blockHash === evidence.blockHash && Number(receipt.blockNumber) === evidence.revokedAtBlock);
const changes = receipt.logs.filter(l => l.address.toLowerCase() === manager.toLowerCase() && l.topics[0] === toEventSelector('DelegationRevoked(bytes32)') && l.topics[1] === evidence.grant);
assert.equal(changes.length, 1);
assert.ok(receipt.logs.some(l => l.address.toLowerCase() === '0x107060f796bdf2495c6ce9074ed49fe785bffe0b' &&
  l.topics[0] === toEventSelector('UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)') && l.topics[2]?.slice(-40) === owner.slice(2)));
let height = BigInt(evidence.beforeBlock);
assert.ok(height < receipt.blockNumber);
const provider = createViemChainProvider({ source: 'faithnet-history', delegationManager: manager, universalSignatureValidator: '0x0B4B34b21a4E396489344cDFEe1d15F3EDE7AE4E',
  client: { getBlock: () => client.getBlock({ blockNumber: height }), getCode: args => client.getCode(args),
    readContract: args => client.readContract(args as Parameters<typeof client.readContract>[0]) } });
const reader = createChainAuthorityReader({ chainId, providers: [provider] });
const cache = createAuthorityObservationCache({ reader, deployment: scope.subject.deployment });
const read = () => cache.isDelegationRevoked(owner, evidence.grant, 'private-read');
const before = await read(), warm = await read();
assert.ok(!before.revoked && !warm.revoked && before.observation.blockNumber === height && warm.observation.derivation === 'derived');
height = receipt.blockNumber;
assert.equal((await client.getBlock({ blockNumber: height })).hash, receipt.blockHash);
await cache.invalidate(owner);
const after = await read();
assert.ok(after.revoked && after.observation.source === provider.source && after.observation.derivation === 'chain' && after.observation.blockHash === receipt.blockHash);
console.log(JSON.stringify({ mode: 'historical delivery to operator process', checkedAt: new Date().toISOString(), gateOutputDigest: report.outputDigest,
  transaction: receipt.transactionHash, manager, grant: evidence.grant, logIndex: changes[0].logIndex, beforeBlock: evidence.beforeBlock,
  revokedAtBlock: Number(height), blockHash: receipt.blockHash, cachedBeforeNotice: warm.observation.derivation, readAfterNotice: after.observation.derivation, revoked: after.revoked }, null, 2));
