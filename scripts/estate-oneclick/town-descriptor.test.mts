// A town from its signed descriptor (town.mts): checked before anything is built on it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { canonical, deploymentEpoch, loadTown, townFromDescriptor } from './town.mts';

const a = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const record = { chainId: 3432062, contractsGeneration: 5, agentAccountFactory: a(1), agentAccountImplementation: a(2), delegationManager: a(3), universalSignatureValidator: a(4) };
const descriptor = (over: Record<string, unknown> = {}) => ({
  type: 'ap.town-descriptor.v1', town: 'front-range-town', name: 'Front Range Town', issuedAt: '2026-12-20T00:00:00Z',
  chain: { id: 3432062, generation: 5, gateway: 'https://gw.example', deploymentEpoch: deploymentEpoch(record), deployment: record },
  services: { agent: 'https://agent.example', naming: 'https://naming.example', registry: 'https://registry.example', estates: 'https://agent.example/api/registry' },
  names: { roots: ['me', 'org'], estateRoot: 'estate' },
  hosting: { cloudflareAccount: 'acc', workersSubdomain: 'sub', gatewayTokensKv: 'kv' },
  keyCustody: { model: 'shared', issuer: 'https://akcs-pilot.faithnet.internal', audience: 'akcs-pilot' },
  ...over,
});
const key = generatePrivateKey();
const signer = privateKeyToAccount(key);
const sign = async (d: ReturnType<typeof descriptor>) => ({ descriptor: d, signer: signer.address, signature: await signer.signMessage({ message: canonical(d) }) }) as never;
const template = loadTown('faithchain');

test('a signed generation-5 descriptor becomes the town profile, with its own chain, services and token store', async () => {
  const p = await townFromDescriptor(await sign(descriptor()), { url: 'https://agent.example/.well-known/ap-town.json', template, expectSigner: signer.address });
  assert.equal(p.chain.id, 3432062);
  assert.equal(p.chain.gateway, 'https://gw.example');
  assert.equal(p.registry, 'https://agent.example/api/registry');
  assert.equal(p.gatewayTokensKv, 'kv');
  assert.equal(p.discoveryA2a, 'https://registry.example');
  assert.equal(p.hosted.workersSubdomain, 'sub');
  assert.deepEqual(p.deployment, record);
  assert.deepEqual(p.sibling, template.sibling, 'the estate template is the builder\'s own');
});

test('a descriptor is refused when its signature, signer, generation, chain or epoch is wrong', async () => {
  const signed = await sign(descriptor()) as { descriptor: ReturnType<typeof descriptor>; signer: string; signature: string };
  const o = { url: 'u', template };
  await assert.rejects(townFromDescriptor({ ...signed, descriptor: { ...signed.descriptor, name: 'Changed' } } as never, o), /not signed by/);
  await assert.rejects(townFromDescriptor(signed as never, { ...o, expectSigner: a(9) }), /not the town's/);
  await assert.rejects(townFromDescriptor(await sign(descriptor({ chain: { ...descriptor().chain, generation: 4 } })), o), /not generation 5/);
  await assert.rejects(townFromDescriptor(await sign(descriptor({ chain: { ...descriptor().chain, id: 1 } })), o), /for chain 3432062, not 1/);
  await assert.rejects(townFromDescriptor(await sign(descriptor({ chain: { ...descriptor().chain, deploymentEpoch: 'ep_0000000000000000' } })), o), /epoch/);
  await assert.rejects(townFromDescriptor(await sign(descriptor({ keyCustody: { model: 'own', issuer: 'https://kms.elsewhere' } })), o), /shared one/);
  await assert.rejects(townFromDescriptor(await sign(descriptor({ keyCustody: undefined })), o), /not declared/);
});

test('the epoch is agenticprimitives\' spec-311 epoch: case-blind over the four authority addresses', () => {
  assert.equal(deploymentEpoch({ ...record, agentAccountFactory: a(1).toUpperCase().replace('0X', '0x') }), deploymentEpoch(record));
  assert.match(deploymentEpoch(record), /^ep_[0-9a-f]{16}$/);
  assert.throws(() => deploymentEpoch({ ...record, contractsGeneration: 4 }), /generation 5/);
});
