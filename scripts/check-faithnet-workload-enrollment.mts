// Read-only inventory of publicly listed clients at one Faithchain block. No holder material is requested.
import assert from 'node:assert/strict';
import { createPublicClient, http, parseAbi, type Address } from 'viem';
import { agentProfileResolverAbi, CLIENT_KEYS, decodeClientKeys, liveClientKeys } from '@agenticprimitives/agent-profile';
import { runtime, chainId } from './lib/faithnet-demo-grant.mts';

const resolver = '0xc86d67D5ef2ed185e26a5f97f63e506CdA4e45C1'; // Faithnet federation door, generation four
const client = createPublicClient({ transport: http(runtime + '/rpc'), cacheTime: 0 });
assert.equal(await client.getChainId(), chainId);
const block = await client.getBlock();
const response = await fetch(runtime + '/workload-identities/published', { redirect: 'error' });
assert.ok(response.ok);
const roster = await response.json();
assert.equal(roster.estate, 'faithnet');
assert.equal(roster.trustDomain, 'faithnet.io');
const ids = new Set<string>(roster.identities.map((r: { agentId: string }) => r.agentId));
assert.ok(ids.size > 0 && ids.size === roster.identities.length);
let listedWorkloadKeys = 0, currentWorkloadKeys = 0, accountsWithClientKeys = 0, malformedRecords = 0;
for (const id of ids) {
  assert.match(id, /^eip155:34348:0x[a-f0-9]{40}$/);
  const account = id.split(':')[2] as Address;
  const raw = await client.readContract({ address: resolver, abi: agentProfileResolverAbi, functionName: 'getStringProperty',
    args: [account, CLIENT_KEYS], blockNumber: block.number });
  if (!raw) continue;
  const record = decodeClientKeys(raw);
  if (!record) { malformedRecords++; continue; }
  if (record.keys.length) accountsWithClientKeys++;
  const n = record.keys.filter(k => k.scope === 'workload').length;
  if (!n) continue;
  listedWorkloadKeys += n;
  const epoch = await client.readContract({ address: account, abi: parseAbi(['function custodyEpoch() view returns (uint64)']),
    functionName: 'custodyEpoch', blockNumber: block.number });
  currentWorkloadKeys += liveClientKeys(record, { currentCustodyEpoch: Number(epoch), now: Number(block.timestamp) }).filter(k => k.scope === 'workload').length;
}
assert.equal((await client.getBlock({ blockNumber: block.number })).hash, block.hash);
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), estate: roster.estate, chainId, resolver, block: Number(block.number),
  blockHash: block.hash, publishedAccounts: ids.size, accountsWithClientKeys, listedWorkloadKeys, currentWorkloadKeys, malformedRecords }, null, 2));
