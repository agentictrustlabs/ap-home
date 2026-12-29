// Spec 455. Both Home producers against a disposable local validator.
// No external RPC, signed-in user, roster write or member deployment.
import { expect, it, vi } from 'vitest';
import { createPublicClient, encodeFunctionData, http, keccak256, serializeErc6492Signature, zeroHash, type Hex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { agentAccountAbi, agentAccountFactoryAbi } from '@agenticprimitives/agent-account';
import { universalSignatureValidatorAbi } from '@agenticprimitives/chain-state-viem';
import { delegationOfWire } from '@agenticprimitives/a2a';
import { buildVaultRecordScopeCaveat, encodeTimestampTerms, encodeValueTerms, hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { workspaceMember, workspaceProof } from '@ap-home/shared/workspace-session';
import { issueOrganizationResourceAccessDelegation, toWire } from '../../home/src/lib/delegation';
import { membershipDigest, membershipWire } from '../src/workspace-consent.js';
import { anvilHere, localAccountChain } from './helpers/account-email-chain.js';

// Give both producers the same disposable deployment. The helper's chain does
// not deploy the time/value enforcers. They are signed identifiers in this test.
const local = vi.hoisted(() => ({ CONTRACTS: {} }));
vi.mock('@ap-home/deployments/fr-town-2', () => local);
vi.mock('../../home/src/lib/chain', () => ({
  ...local, CHAIN_ID: 31337, OVERSIGHT_CONTRACTS: {}, PERMISSIONLESS_SUBREGISTRIES: {},
}));
const hex = (id: number, width = 64) => ('0x' + id.toString(16).padStart(width, '0')) as Hex;

it.skipIf(!anvilHere())('validates governor and reserved member grants without installing the member', async ({ onTestFinished }) => {
  const chain = await localAccountChain();
  onTestFinished(() => chain.stop());
  const rpc = createPublicClient({ transport: http(chain.rpcUrl), cacheTime: 0 });
  const governor = chain.issuer;
  const factory = (await rpc.readContract({ address: governor, abi: agentAccountAbi, functionName: 'factory' })).toLowerCase() as Hex;
  const controller = privateKeyToAccount(generatePrivateKey());
  const args = [{ mode: 0, custodians: [controller.address], trustees: [], initialPasskeyCredentialIdDigest: zeroHash,
    initialPasskeyX: 0n, initialPasskeyY: 0n, initialPasskeyRpIdHash: zeroHash }, [0, 0, 0, 0, 0, 0, 0], 71n] as const;
  const data = encodeFunctionData({ abi: agentAccountFactoryAbi, functionName: 'createAgentAccount', args });
  const owner = (await rpc.readContract({ address: factory, abi: agentAccountFactoryAbi,
    functionName: 'getAddressForAgentAccount', args })).toLowerCase() as Hex;
  const code = () => rpc.request({ method: 'eth_getCode', params: [owner, 'latest'] });
  const blockNumber = await rpc.getBlockNumber();
  expect(await code()).toBe('0x');
  const created = chain.now(), expires = created + 600, epoch = 'ep_0123456789abcdef';
  const timestampEnforcer = hex(51, 40), valueEnforcer = hex(52, 40);
  Object.assign(local.CONTRACTS, { chainId: chain.chainId, deploymentEpoch: epoch, agentAccountFactory: factory,
    delegationManager: chain.delegationManager, timestampEnforcer, valueEnforcer });
  const access = await issueOrganizationResourceAccessDelegation(governor, owner, 'demo-mcp', hash => chain.custodian.sign({ hash }));
  const invitation = hashDelegation(access, chain.chainId, chain.delegationManager);
  const proof = workspaceProof.parse({
    profile: 'ap-home-workspace-consent-v1', owner, enrollment: hex(1), homeSession: hex(2), session: hex(3),
    sessionKey: hex(4, 40), method: 'email', initializationDigest: keccak256(data), chainId: chain.chainId,
    requestDigest: hex(5), codeChallenge: 'A'.repeat(43), created, expires,
    client: { issuer: 'https://home.example', town: 'local', chainId: chain.chainId, epoch, factory, client_id: 'app',
      clientName: 'Local', redirect_uri: 'https://app.example/cb', governor, workspace: hex(6, 40),
      operations: ['project.read'], membership: 'profile-pair-v1' },
    membership: { invitation, action: 'join', expires, salt: hex(7) },
  });
  const hash = membershipDigest(proof);
  const signature = serializeErc6492Signature({ address: factory, data, signature: await controller.sign({ hash }) });
  const pair = workspaceMember.parse({ relationship: 'member', orgAgent: governor, memberAccessDelegation: toWire(access),
    membershipDelegation: membershipWire(proof, signature) });
  const consent = delegationOfWire(pair.membershipDelegation);
  const readScope = (resource: string) => buildVaultRecordScopeCaveat([{ server: 'demo-mcp', resources: [resource], ops: ['read'] }]);
  expect(pair.memberAccessDelegation).toMatchObject({ delegator: governor, delegate: owner, authority: ROOT_AUTHORITY });
  expect(pair.memberAccessDelegation.caveats[0]).toMatchObject(readScope('vault:org.profile'));
  expect(consent).toMatchObject({ delegator: owner, delegate: governor, authority: ROOT_AUTHORITY, salt: 7n, caveats: [
    readScope('vault:member.profile:' + governor), { enforcer: timestampEnforcer, terms: encodeTimestampTerms(created, expires) },
    { enforcer: valueEnforcer, terms: encodeValueTerms(0n) },
  ] });
  const valid = (wire: typeof pair.membershipDelegation) => rpc.readContract({ blockNumber, address: chain.validator,
    abi: universalSignatureValidatorAbi, functionName: 'isValidSig',
    args: [wire.delegator, hashDelegation(delegationOfWire(wire), chain.chainId, chain.delegationManager), wire.signature as Hex] });
  for (const wire of [pair.memberAccessDelegation, pair.membershipDelegation]) {
    expect(await valid(wire)).toBe(true);
    expect(await valid({ ...wire, salt: (BigInt(wire.salt) + 1n).toString() })).toBe(false);
  }
  expect(() => membershipDigest({ ...proof, client: { ...proof.client, epoch: 'ep_1111111111111111' } })).toThrow();
  expect(() => membershipDigest({ ...proof, client: { ...proof.client, factory: hex(55, 40) } })).toThrow();
  expect(await code()).toBe('0x');
  expect(await rpc.getBlockNumber()).toBe(blockNumber);
}, 30_000);
