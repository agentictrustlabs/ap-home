// A town from its signed descriptor (town.mts): checked before anything is built on it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonical, deploymentEpoch, loadTown, resolveTown, townFromDescriptor, townFromDescriptorFile } from './town.mts';
import { paymasterServiceForDeployment, townVarsFromDeployment } from '../estate-shape.mts';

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

test('town canonical bytes include extension fields, preserve array order and omit undefined properties', () => {
  assert.equal(canonical({ z: { second: [2, 1], first: 'town' }, skipped: undefined, a: false }),
    '{"a":false,"z":{"first":"town","second":[2,1]}}');
});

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

const federation = {
  coin: { commonsChainId: 3431798, coin: a(0x11), credits: a(0x12), services: a(0x13), desk: a(0x14), bridge: a(0x15), commonsSubregistries: { me: a(0x16), org: a(0x17) } },
  approvals: 'https://federation.example/approvals',
};

test('a town that joined the federation coin carries its signed federation block; one that did not carries none', async () => {
  const joined = await townFromDescriptor(await sign(descriptor({ federation })), { url: 'u', template });
  assert.equal(joined.federation?.coin.commonsChainId, 3431798);
  assert.equal(joined.federation?.coin.credits, a(0x12));
  assert.equal(joined.federation?.coin.commonsSubregistries.org, a(0x17));
  assert.equal(joined.federation?.approvals, 'https://federation.example/approvals');
  const not = await townFromDescriptor(await sign(descriptor()), { url: 'u', template });
  assert.equal(not.federation, undefined);
});

test('a malformed federation block stops the build rather than being read as "not joined"', async () => {
  const o = { url: 'u', template };
  await assert.rejects(townFromDescriptor(await sign(descriptor({ federation: { coin: { ...federation.coin, credits: 'nope' } } })), o), /federation.coin.credits is not an address/);
  await assert.rejects(townFromDescriptor(await sign(descriptor({ federation: { coin: { ...federation.coin, coin: a(0) } } })), o), /federation.coin.coin is not an address/);
  await assert.rejects(townFromDescriptor(await sign(descriptor({ federation: { approvals: 'x' } })), o), /has no coin/);
  await assert.rejects(townFromDescriptor(await sign(descriptor({ federation: { ...federation, approvals: 'http://x' } })), o), /approvals is not an https URL/);
});

// THE TOWN'S PAYMASTER SERVICE comes from its signed record (ERC-7677; apps/shared/src/paymaster-service.ts): a
// generation-5 paymaster with a verifying signer is asked through the town's gateway, and nothing else is.
test('the record says whether the town\'s gateway signs paymaster data: a verifying signer on generation 5, and only that', () => {
  assert.equal(paymasterServiceForDeployment({ ...record, verifyingSigner: a(7) }), 'chain-gateway');
  assert.equal(townVarsFromDeployment({ ...record, verifyingSigner: a(7) }).vars.PAYMASTER_SERVICE, 'chain-gateway');
  for (const dep of [record, { ...record, verifyingSigner: a(0) }, { ...record, verifyingSigner: 'nope' }, { ...record, contractsGeneration: 4, verifyingSigner: a(7) }]) {
    assert.equal(paymasterServiceForDeployment(dep), null);
    assert.equal(townVarsFromDeployment(dep).vars.PAYMASTER_SERVICE, undefined);
    assert.ok(!townVarsFromDeployment(dep).missing.some((m) => m.includes('PAYMASTER_SERVICE')), 'no service is a setting, not a missing one');
  }
});

test('resolveTown hands every script the town\'s setting — set from the record, removed when the record has none', async () => {
  const keep = { fetch: globalThis.fetch, env: { ...process.env } };
  try {
    for (const [dep, want] of [[{ ...record, verifyingSigner: a(7) }, 'chain-gateway'], [record, undefined]] as const) {
      const signed = await sign(descriptor({ chain: { ...descriptor().chain, deploymentEpoch: deploymentEpoch(dep), deployment: dep } }));
      globalThis.fetch = (async () => new Response(JSON.stringify(signed), { status: 200 })) as typeof fetch;
      process.env.TOWN_DESCRIPTOR_URL = 'https://agent.example/.well-known/ap-town.json';
      delete process.env.TOWN_PROFILE_FILE; delete process.env.TOWN_DESCRIPTOR_SIGNER;
      process.env.PAYMASTER_SERVICE = 'left-over-from-the-shell';
      await resolveTown();
      assert.equal(process.env.PAYMASTER_SERVICE, want);
    }
  } finally {
    globalThis.fetch = keep.fetch;
    for (const k of Object.keys(process.env)) if (!(k in keep.env)) delete process.env[k];
    Object.assign(process.env, keep.env);
  }
});

test('a saved signed descriptor gives the profile resolveTown gives, with no town file, no fetch and no environment change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'town-descriptor-'));
  const keep = { fetch: globalThis.fetch, env: { ...process.env } };
  try {
    const signed = await sign(descriptor({ federation }));
    const file = join(dir, 'ap-town.json');
    writeFileSync(file, JSON.stringify(signed));
    const url = 'https://agent.example/.well-known/ap-town.json';
    // No file under towns/ names this town: loadTown cannot answer for it.
    delete process.env.TOWN_PROFILE_FILE;
    assert.throws(() => loadTown('front-range-town'), /ENOENT/);
    globalThis.fetch = (async () => { throw new Error('a saved descriptor is read from disk only'); }) as typeof fetch;
    const before = JSON.stringify(process.env);
    const p = await townFromDescriptorFile(file, { expectSigner: signer.address, url });
    assert.equal(JSON.stringify(process.env), before);
    assert.deepEqual(p, await townFromDescriptor(signed, { url, template, expectSigner: signer.address }));
    assert.equal(p.town, 'front-range-town');
    assert.equal(p.chain.id, 3432062);
    assert.equal(p.federation?.coin.commonsChainId, 3431798);
    // The same profile resolveTown produces for the same descriptor.
    globalThis.fetch = (async () => new Response(JSON.stringify(signed), { status: 200 })) as typeof fetch;
    process.env.TOWN_DESCRIPTOR_URL = url;
    process.env.TOWN_DESCRIPTOR_SIGNER = signer.address;
    assert.deepEqual(p, await resolveTown());
    // Even while the environment names a build's profile file, the template is the builder's own town.
    assert.deepEqual(await townFromDescriptorFile(file, { url }), p);
    // Without a URL the file's own location is recorded; everything else is the same.
    const local = await townFromDescriptorFile(file);
    assert.equal(local.descriptor?.url, pathToFileURL(file).href);
    assert.deepEqual({ ...local, descriptor: { ...local.descriptor, url } }, p);
    // The checks are townFromDescriptor's: another signer, a changed descriptor, and a file that is not one.
    await assert.rejects(townFromDescriptorFile(file, { expectSigner: a(9) }), /not the town's/);
    writeFileSync(file, JSON.stringify({ ...(signed as object), descriptor: { ...(signed as { descriptor: object }).descriptor, name: 'Changed' } }));
    await assert.rejects(townFromDescriptorFile(file), /not signed by/);
    writeFileSync(file, '{"type":"something else"}');
    await assert.rejects(townFromDescriptorFile(file), /not a town descriptor/);
    await assert.rejects(townFromDescriptorFile(join(dir, 'absent.json')), /no signed town descriptor could be read/);
  } finally {
    globalThis.fetch = keep.fetch;
    for (const k of Object.keys(process.env)) if (!(k in keep.env)) delete process.env[k];
    Object.assign(process.env, keep.env);
    rmSync(dir, { recursive: true, force: true });
  }
});
