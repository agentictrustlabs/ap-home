import { describe, expect, it, vi } from 'vitest';
import { personalAssertion } from '@ap-home/shared/myorgwallet-publication';
import type { RegistryRow } from 'ap-network/ethereum';
import { keccak256, toBytes, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { publicNetworkEvidence, recentPublications } from '../src/network-public-evidence.js';

const person: Address = '0x1111111111111111111111111111111111111111';
const other: Address = '0x2222222222222222222222222222222222222222';
const digest = (value: string) => keccak256(toBytes(value));
const capability = 'adv:tax-position-analysis';
function publication(type = 'SocialAccountCredential', hash = digest(type + ' document')) {
  const { uid, fields } = personalAssertion({ person, hash, type });
  return {
    ...fields,
    uid,
    party2: zeroAddress,
    bilateralConsentRef: zeroHash,
    refUID: zeroHash,
    revocationEpochBucket: 0n,
  };
}
const badge = publication();
const endorsement = {
  ...badge,
  uid: digest('endorsement'),
  issuer: other,
  schemaId: digest(capability),
  credentialType: digest('CapabilityEndorsementCredential'),
};
type Row = RegistryRow & { credentialHash: Hex; offchainCredentialStatusList: Hex };
const projected = ({ uid, issuer, credentialType, schemaId }: Row) => ({
  uid,
  issuer,
  credentialType,
  schemaId,
  valid: true,
  label: 'invented',
  claims: { email: 'private@example.org' },
});
function setup(rows: Row[], trust = {}, lookup = {}) {
  const discovery = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/trust?key=' + person && init?.method === 'GET')
      return Response.json({
        ok: true,
        key: person,
        attestations: rows.map(projected),
        relationships: [{ relationshipType: 'HAS_MEMBER', counterparty: other }],
        ...trust,
      });
    if (path === '/lookup' && init?.method === 'POST' && init.body === JSON.stringify({ agents: [person] }))
      return Response.json({ ok: true, results: [{ smartAgent: person, capabilityIds: [capability] }], ...lookup });
    throw Error('unrecognized read');
  });
  const registry = {
    getAttestation: vi.fn(async (ref: Hex) => rows.find((row) => row.uid === ref) ?? null),
    isValid: vi.fn(async (_ref: Hex) => true),
  };
  return { discovery, registry, read: () => publicNetworkEvidence(person, discovery, registry) };
}

describe('public directory evidence', () => {
  it('labels holder publications and declared capability endorsements without exposing document content or paths', async () => {
    const { read, registry } = setup([badge, endorsement, badge]);
    expect(await read()).toEqual({
      partial: false,
      claims: [
        { ref: badge.uid, issuer: person, label: 'Social account · owner-published' },
        { ref: endorsement.uid, issuer: other, label: 'Tax Position Analysis · capability endorsement' },
      ],
    });
    expect(registry.isValid).toHaveBeenCalledTimes(2);
  });

  it('accepts only known personal categories and refuses a mismatched publication digest', async () => {
    const { read, registry } = setup([
      publication('OrganizationMembershipCredential'),
      publication('AccountDelegationCredential'),
      publication('OrganizationIdentityCredential'),
      publication('UnknownCredential'),
      { ...badge, issuer: other },
      { ...publication('PhoneCredential'), credentialHash: digest('substitution') },
      { ...endorsement, issuer: person },
      publication('EmailCredential'),
    ]);
    expect((await read()).claims.map((c) => c.label)).toEqual(['Email · owner-published']);
    expect(registry.isValid).toHaveBeenCalledTimes(1);
  });

  it('rejects joint, linked, externally tracked, revoked, substituted or invalid records even when projected valid', async () => {
    for (const change of [
      { party2: other },
      { refUID: digest('ref') },
      { bilateralConsentRef: digest('agreement') },
      { offchainCredentialStatusList: digest('status') },
      { revocationEpochBucket: 1n },
      { subject: other },
      { issuer: other },
      { credentialType: digest('unknown') },
      { uid: digest('wrong') },
      { schemaId: endorsement.schemaId },
    ]) {
      const { read, registry } = setup([badge]);
      registry.getAttestation.mockResolvedValue({ ...badge, ...change });
      expect((await read()).claims).toEqual([]);
    }
    const { read, registry } = setup([badge]);
    registry.isValid.mockResolvedValue(false);
    expect((await read()).claims).toEqual([]);
  });

  it('requires a matching public capability and reports incomplete lookups', async () => {
    for (const results of [
      [{ smartAgent: other, capabilityIds: [capability] }],
      [{ smartAgent: person, capabilityIds: ['other'] }],
      [],
    ]) {
      expect((await setup([endorsement], {}, { results }).read()).claims).toEqual([]);
    }
    const { read } = setup([badge, endorsement], {}, { truncated: true });
    expect(await read()).toEqual({
      partial: true,
      claims: [{ ref: badge.uid, issuer: person, label: 'Social account · owner-published' }],
    });
  });

  it('distinguishes an empty window from wrong, malformed, conflicting or unreachable data', async () => {
    expect(await setup([]).read()).toEqual({ partial: false, claims: [] });
    for (const trust of [
      { key: other },
      { ok: false },
      { attestations: null },
      { attestations: [projected(badge), { ...projected(badge), valid: false }] },
    ]) {
      const { read, registry } = setup([badge], trust);
      expect(await read()).toEqual({ partial: true, claims: [] });
      expect(registry.getAttestation).not.toHaveBeenCalled();
    }
    const { read, registry, discovery } = setup([badge]);
    discovery.mockRejectedValueOnce(Error('private upstream response'));
    expect(await read()).toEqual({ partial: true, claims: [] });
    registry.isValid.mockRejectedValueOnce(Error('RPC unavailable'));
    expect(await read()).toEqual({ partial: true, claims: [] });
  });

  it('recovers a public badge missing from the index and still checks its current validity', async () => {
    const getLogs = vi.fn(async ({ fromBlock }: { fromBlock: bigint; toBlock: bigint }) =>
      fromBlock === 149505n
        ? [{ args: badge }, { args: { ...badge, issuer: other } }, { args: { ...badge, uid: zeroHash } }]
        : [],
    );
    const rpc = { getChainId: async () => 34348, getBlockNumber: async () => 159504n, getLogs };
    const logs = await recentPublications(rpc as unknown as Parameters<typeof recentPublications>[0]);
    expect(getLogs.mock.calls.map(([args]) => [args.fromBlock, args.toBlock])).toEqual([
      [154505n, 159504n],
      [149505n, 154504n],
      [149504n, 149504n],
    ]);
    expect(logs.partial).toBe(false);
    expect(logs.byOwner.get(person)).toHaveLength(1);
    const { discovery, registry } = setup([badge], { attestations: [] });
    const read = () => publicNetworkEvidence(person, discovery, registry, logs);
    expect((await read()).claims.map((c) => c.label)).toEqual(['Social account · owner-published']);
    registry.isValid.mockResolvedValue(false);
    expect((await read()).claims).toEqual([]);
  });

  it('does not read other networks or describe a bounded log scan as complete', async () => {
    const getLogs = vi.fn(async () => []);
    const read = (chain: number) =>
      recentPublications({
        getChainId: async () => chain,
        getBlockNumber: async () => 350000n,
        getLogs,
      } as unknown as Parameters<typeof recentPublications>[0]);
    await expect(read(1)).rejects.toThrow('Public registry unavailable');
    expect(getLogs).not.toHaveBeenCalled();
    expect((await read(34348)).partial).toBe(true);
    expect(getLogs).toHaveBeenCalledTimes(20);
  });

  it('bounds live registry reads and reports incomplete coverage', async () => {
    const { read, registry } = setup(
      Array.from({ length: 7 }, (_, i) => publication('EmailCredential', digest(String(i)))),
    );
    const result = await read();
    expect(result.partial).toBe(true);
    expect(result.claims).toHaveLength(5);
    expect(registry.getAttestation).toHaveBeenCalledTimes(5);
  });
});
