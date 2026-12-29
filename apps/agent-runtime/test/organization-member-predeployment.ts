// Spec 470 T23. Only this test harness can deploy the predicted account. The
// issuer and the independent workshop receive separate read-only verification inputs.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import { createWalletClient, encodeFunctionData, http, type Abi, type Address, type Hex } from 'viem';
import { foundry } from 'viem/chains';
import type { MembershipBoundHolderReader } from '../src/organization-member-bound.js';
import type { BoundMembershipEnrollment } from '@ap-home/shared/membership-exchange';

type Chain = {
  pins: { rpcUrl: string; chainId: number };
  factory: Address; entryPoint: Address; accountAbi: Abi;
  client: {
    getCode(q: { address: Address }): Promise<Hex | undefined>;
    getTransactionCount(q: { address: Address }): Promise<number>;
    getBalance(q: { address: Address }): Promise<bigint>;
    waitForTransactionReceipt(q: { hash: Hex }): Promise<{ status: string }>;
  };
  settle(): Promise<void>;
  custodyEpoch(address: Address): Promise<number>;
};

export async function prepareUndeployedMember(chain: Chain) {
  const root = resolve(process.env.AP_ISSUER_CORE!, 'packages');
  const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(resolve(root, file)).href);
  const { softPasskey } = await load('chain-state-viem/test/integration/local-chain.ts');
  const { holderPolicy } = await load('chain-state-viem/test/integration/holder-policy.ts');
  const { createBoundHolderReader } = await load('chain-state-viem/dist/index.js');
  const { AgentAccountClient, wrapPredeploymentSignature } = await load('agent-account/dist/index.js');
  const { pins: { chainId, rpcUrl }, factory, entryPoint } = chain;
  const key = softPasskey();
  const client = new AgentAccountClient({ chainId, rpcUrl, factory, entryPoint });
  const { address, factoryCalldata, initializationDigest } = await client.describeAgentAccount({ passkey: key, salt: 6492n });
  const descriptor: Omit<BoundMembershipEnrollment, 'baseAgreementDigest' | 'policyDigest'> =
    { chainId, address, factory, factoryCalldata, initializationDigest };
  const pins = await holderPolicy(chain);
  const reader: MembershipBoundHolderReader & { policyDigest: Hex } =
    createBoundHolderReader({ ...pins, address, initializationDigest });
  const person = {
    address, did: 'did:pkh:eip155:' + chainId + ':' + address.toLowerCase(),
    custodian: { sign: key.sign, signDigest: key.signDigest, add: '0x', remove: encodeFunctionData({
      abi: chain.accountAbi, functionName: 'removePasskey', args: [key.credentialIdDigest],
    }) },
  };
  const { now: _clock, ...policy } = pins.policy;
  const artifact = resolve(root, 'contracts/out/AccountControlProbe.sol/AccountControlProbe.json');
  const probeCreationCode: Hex = JSON.parse(readFileSync(artifact, 'utf8')).bytecode.object;
  const workshop = { policy, address, initializationDigest, probeCreationCode };
  const wrap = (signature: Hex): Hex => wrapPredeploymentSignature(descriptor, signature);
  async function unchanged() {
    expect(await chain.client.getCode({ address })).toBeUndefined();
    expect(await chain.client.getTransactionCount({ address })).toBe(0);
    expect(await chain.client.getBalance({ address })).toBe(0n);
  }
  async function deploy() {
    const wallet = createWalletClient({ chain: foundry, transport: http(rpcUrl) });
    const [payer] = await wallet.getAddresses();
    const hash = await wallet.sendTransaction({ account: payer!, to: factory, data: factoryCalldata });
    expect((await chain.client.waitForTransactionReceipt({ hash })).status).toBe('success');
    await chain.settle();
    expect(await chain.client.getCode({ address })).toBeTruthy();
    expect(await chain.custodyEpoch(address)).toBe(0);
  }
  await unchanged();
  return { person, descriptor, reader, workshop, wrap, unchanged, deploy };
}
