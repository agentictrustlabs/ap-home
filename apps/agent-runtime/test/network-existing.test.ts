import { vi, describe, it, expect } from 'vitest';
import { actReadsOf } from '@ap-home/shared/authority-observations';
import { observedActReads, TEST_DM, TEST_USV } from './helpers/observed-chain.js';
import { friendGrantFor } from '../src/friend-offers.js';
import { invitationGrantFor, invitationKey } from '../src/friend-invitations.js';
import { existingFriendships } from '../src/network-existing.js';
import { type Address, type Hex, keccak256, toBytes } from 'viem';
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';
vi.mock('@ap-home/shared/authority-observations', async (original) => ({
  ...(await original<typeof import('@ap-home/shared/authority-observations')>()),
  actReadsOf: vi.fn(),
}));
const addr = (digit: string) => ('0x' + digit.repeat(40)) as Address;
const a = addr('a'),
  b = addr('b'),
  harness = addr('c');
const env = {
  ESTATE_ID: 'faithnet',
  CHAIN_ID: '34348',
  DELEGATION_MANAGER: TEST_DM,
  UNIVERSAL_SIGNATURE_VALIDATOR: TEST_USV,
  TIMESTAMP_ENFORCER: addr('3'),
  VALUE_ENFORCER: addr('4'),
  HARNESS_AGENT_SA: harness,
};
const deps = {
  env,
  enforcers: { timestamp: env.TIMESTAMP_ENFORCER, value: env.VALUE_ENFORCER, digestBinding: addr('5') },
  vaultServerId: 'demo-mcp',
};
const wire = (d: Delegation) => ({ ...d, salt: String(d.salt), signature: '0x1234' });
const allow = async () => true;
function world() {
  const now = Date.now();
  const records = new Map<string, unknown>();
  const revoked = new Set<string>();
  const permit = new Map<string, string>();
  const offer = (from: Address, to: Address) => {
    const { grant, digest } = friendGrantFor(
      deps,
      from,
      to,
      { intentDigest: 'test', validAfter: Math.floor(now / 1000) },
      'friend',
    );
    permit.set(digest, from);
    const record = {
      type: 'ap.friend-offer.v1',
      offeredTo: to,
      friendType: 'friend',
      offeredAt: now,
      status: 'standing',
      grantDigest: digest,
      delegation: wire(grant),
    };
    records.set(from + 'friend:' + to, record);
    return record;
  };
  const mine = offer(a, b),
    theirs = offer(b, a);
  const chain = () =>
    vi.mocked(actReadsOf).mockReturnValue(
      observedActReads(
        {
          isValidSig: (signer, digest, sig) => permit.get(digest) === signer && sig === '0x1234',
          isRevoked: (digest: Hex) => revoked.has(digest),
        },
        env,
      ),
    );
  chain();
  const read = vi.fn(async (issuer: string, key: string) => records.get(issuer + key));
  const port = existingFriendships(env, {
    survey: async () =>
      ['friend:' + b, 'friend:invitation:' + b, 'contact:' + a, 'friend:' + b, 'impact-profile'].map((recordType) => ({
        recordType,
      })),
    readSubjectRecord: read,
  });
  return { port, mine, theirs, revoked, chain, permit, records, read, now };
}
describe('two live owner-held offers', () => {
  it('uses signed, scoped, unrevoked offers only, without reading private profiles or changing source records', async () => {
    const { port, records, revoked, read, theirs, chain } = world();
    const before = structuredClone(records);
    expect(await port.candidates(a)).toEqual([b]);
    expect(await port.reciprocal(a, b, async () => false)).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await port.reciprocal(a, b, allow)).toBe(true);
    expect(records).toEqual(before);
    expect(read.mock.calls.every(([_, key]) => key === 'friend:' + a || key === 'friend:' + b)).toBe(true);
    revoked.add(theirs.grantDigest);
    chain();
    expect(await port.reciprocal(a, b, allow)).toBe(false);
  });
  it('rejects withdrawn, unconfirmed, tampered, stale or overbroad claims', async () => {
    const { port, records, theirs } = world();
    for (const record of [
      null,
      { ...theirs, status: 'withdrawn' },
      { ...theirs, type: 'ap.contact.v1', mutual: true },
      { ...theirs, grantDigest: '0x00' },
      { ...theirs, delegation: { ...theirs.delegation, signature: '0x1235' } },
      { ...theirs, delegation: { ...theirs.delegation, caveats: [] } },
    ]) {
      records.set(b + 'friend:' + a, record);
      expect(await port.reciprocal(a, b, allow)).toBe(false);
    }
  });
  it('checks a redeemed invitation against the signed root, exact signed child and original recipient', async () => {
    const { port, records, theirs, permit, now, revoked, chain } = world();
    const token = '1'.repeat(48),
      invitation = invitationKey(token),
      expiresAt = now + 60000;
    const { grant, digest } = invitationGrantFor(deps, b, token, expiresAt);
    const child = {
      ...grant,
      delegator: harness,
      delegate: a,
      authority: digest,
      salt: BigInt(keccak256(toBytes(invitation + ':' + a))),
    };
    const hash = hashDelegation(child, 34348, TEST_DM);
    permit.set(hash, harness);
    permit.set(digest, b);
    records.set(b + 'friend:' + a, {
      ...theirs,
      delegation: wire(child),
      grantDigest: hash,
      viaInvitation: { invitation, root: wire(grant) },
    });
    expect(await port.reciprocal(a, b, allow)).toBe(false);
    records.set(b + 'friend:invitation:' + invitation, {
      type: 'ap.friend-invitation-offer.v1',
      status: 'redeemed',
      redeemedBy: a,
      invitation,
      grantDigest: digest,
      redeemedAt: now,
      expiresAt,
    });
    expect(await port.reciprocal(a, b, allow)).toBe(true);
    revoked.add(digest);
    chain();
    expect(await port.reciprocal(a, b, allow)).toBe(false);
  });
});
