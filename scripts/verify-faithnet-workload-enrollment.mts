// Revalidate the operator's recorded native presentation against canonical chain history.
// The gate runner preserves observedAt. A later run cannot renew the presentation's evidence age.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPublicClient, http, parseAbi, type Hex } from 'viem';
import { CLIENT_KEYS, agentProfileResolverAbi, decodeClientKeys } from '@agenticprimitives/agent-profile';
import { runtime, chainId } from './lib/faithnet-demo-grant.mts';
const obs = JSON.parse(readFileSync(new URL('../docs/aims/faithnet-workload-holder/observation.json', import.meta.url), 'utf8'));
const origin = 'https://door-faithnet.ap-federation.faithnet.io';
const account = '0x3d5d90c8f34cdb2af7fbf056b9a131e201421bd3';
const resolver = '0xc86d67D5ef2ed185e26a5f97f63e506CdA4e45C1';
const pc = createPublicClient({ transport: http(runtime + '/rpc'), cacheTime: 0 });
assert.equal(await pc.getChainId(), chainId);
const receipt = await pc.getTransactionReceipt({ hash: obs.registryTransaction as Hex });
assert.equal(receipt.status, 'success');
assert.equal(receipt.blockHash, obs.blockHash);
assert.equal(Number(receipt.blockNumber), obs.block);
const block = await pc.getBlock({ blockNumber: receipt.blockNumber });
const at = Date.parse(obs.observedAt) / 1000;
assert.ok(block.hash === receipt.blockHash && Number(block.timestamp) <= at && at <= obs.requestExpiresAt && obs.requestExpiresAt <= obs.bindingExpiresAt);
assert.equal(obs.receiver, origin + '/federation/workload/verify');
assert.equal(obs.mechanism, 'erc1271-client-key-rfc9421');
assert.equal(obs.status, 200);
assert.equal(obs.subject, 'wimse://faithnet.io/agent/eip155/34348/' + account);
const readAt = async (blockNumber: bigint) => decodeClientKeys(await pc.readContract({ address: resolver, abi: agentProfileResolverAbi,
  functionName: 'getStringProperty', args: [account, CLIENT_KEYS], blockNumber }))?.keys ?? [];
const listed = (await readAt(block.number)).filter(k => k.thumbprint === obs.holderKeyThumbprint);
assert.equal(listed.length, 1);
assert.ok(!(await readAt(block.number - 1n)).some(k => k.thumbprint === obs.holderKeyThumbprint));
assert.ok(listed[0].clientId === origin && listed[0].scope === 'workload' && listed[0].alg === 'ES256' &&
  listed[0].notAfter === obs.bindingExpiresAt && listed[0].custodyEpoch === obs.custodyEpoch);
assert.equal(Number(await pc.readContract({ address: account, abi: parseAbi(['function custodyEpoch() view returns (uint64)']),
  functionName: 'custodyEpoch', blockNumber: block.number })), obs.custodyEpoch);
console.log(JSON.stringify(obs));
console.log('✓ verify-faithnet-workload-enrollment · original operator presentation corroborated at the enrollment block');
