import { describe, expect, it, vi } from 'vitest';
import { credentialDigestOf, matchesOpenBadge } from '@agenticprimitives/verifiable-credentials';
import { approvedMembershipBadge, createMembershipIssuer, membershipBadge, membershipCredentialId, membershipHarness, SETTLING_WAITS_MS, type HarnessReply, type MembershipIssuerSettings } from '../src/estate-membership-issuer';
import { estateMembershipProfile } from '../src/estate-membership';
import { checkEstateBadge } from '../src/evidence/estate-badge';
import { ESTATE_VC_FACET_CREDENTIAL_TYPES } from '../src/estate-credential-types';

const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const settings: MembershipIssuerSettings = { estate: 'hope', estateName: 'Hope', homeOrigin: 'https://home.example', chainId: 22,
  issuer: hex('1'), keyId: 'issuer-key:vc-jose:hope-connect-1', akcsKeyId: 'key-1' };
const custody = { kind: 'eoa' as const, address: hex('7') };
const member = hex('2'), operation = hex('a', 64), attempt = hex('b', 64);
const slots = [{ list: settings.keyId, index: 7 }, { list: 'issuer-key:sd-jwt:hope-connect-1', index: 9 }];
const facet = { subjectAgent: settings.issuer, keyId: settings.keyId, suite: 'es256-vc-jose', credentialTypes: [...ESTATE_VC_FACET_CREDENTIAL_TYPES] };
const open = (over: object = {}): HarnessReply => ({ state: 'open', connection: { member, operation: attempt, observedAt: 1_000, expiresAt: 1_300 }, slots, ...over } as HarnessReply);

function world(first: HarnessReply = open()) {
  const harness = { open: vi.fn(async () => first), record: vi.fn(async (): Promise<HarnessReply> => ({ state: 'pending', operation: attempt })),
    advance: vi.fn(async (_operation: string): Promise<HarnessReply> => ({ state: 'pending', operation: attempt })) };
  const sign = vi.fn(async (_o: unknown, credential: Record<string, unknown>) => ({ jwt: 'h.p.s', digest: credentialDigestOf(credential) }));
  const issuer = createMembershipIssuer({ settings, now: () => 1_000_500, harness, facet: async () => facet as never, sign, wait: async () => {} });
  return { harness, sign, issue: () => issuer.issue({ member, custody, chainId: 22, operation }) };
}

describe('the credential a connection allows', () => {
  it('is the same document for every party: fixed id, dates from the first observation, status at the vc+jwt slot', () => {
    const a = membershipBadge(settings, { member, operation: attempt, observedAt: 1_000 }, slots);
    expect(credentialDigestOf(a)).toBe(credentialDigestOf(membershipBadge(settings, { member, operation: attempt, observedAt: 1_000 }, slots)));
    expect(a.id).toBe('urn:uuid:' + membershipCredentialId(attempt));
    expect(membershipCredentialId(attempt)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a.nbf).toBe(1_000);
    expect(a.iss).toBe('did:web:home.example:a:' + settings.issuer);
    const { definition, pins } = estateMembershipProfile(settings.homeOrigin);
    expect(matchesOpenBadge(a, definition, pins.policyDigest, 'did:pkh:eip155:22:' + member)).toBe(true);
    const status = a.credentialStatus as Array<{ statusListIndex: string; statusListCredential: string }>;
    expect(status.map((e) => e.statusListIndex)).toEqual(['7', '7']);
    expect(status.every((e) => e.statusListCredential.startsWith('https://home.example/status/'))).toBe(true);
    expect(JSON.stringify(status)).not.toContain(member.slice(2));
    expect(() => membershipBadge(settings, { member, operation: attempt, observedAt: 1_000 }, [...slots].reverse())).toThrow();
  });
});

describe('the independent approval', () => {
  it('accepts the rebuilt badge under the pinned profile, and nothing built from other records', () => {
    const { pins } = estateMembershipProfile(settings.homeOrigin);
    const jwk = { kty: 'EC' as const, crv: 'P-256' as const, x: 'x'.repeat(43), y: 'y'.repeat(43) };
    const policy = { estate: 'hope', homeOrigin: settings.homeOrigin, ...pins, publicKeyJwk: jwk };
    const order = { kind: 'estate-membership' as const, credentialType: 'urn:ap:EstateMembership' as const, subject: settings.issuer, member,
      keyId: settings.keyId, akcsKeyId: 'key-1', operation: attempt };
    const connection = { estate: 'hope', chainId: 22, member, operation: attempt, accepted: true, custody: true, credential: { kind: 'eoa' as const, address: hex('7') }, observedAt: 1_000, expiresAt: 1_300 };
    const reservation = { operation: attempt, issuer: 'eip155:22:' + settings.issuer, policyDigest: pins.policyDigest, slots };
    const live = { ...facet, publicKeyJwk: jwk } as never;
    const badge = approvedMembershipBadge(settings, { connection, reservation }, live);
    const checked = checkEstateBadge(order, 22, policy, { connection, badge }, 1_010);
    expect(checked.credentialDigest).toBe(credentialDigestOf(membershipBadge(settings, connection, slots)));
    expect(() => checkEstateBadge(order, 22, policy, { connection, badge }, 1_301)).toThrow();
    const moved = approvedMembershipBadge(settings, { connection, reservation: { ...reservation, slots: [{ ...slots[0]!, index: 8 }, slots[1]!] } }, live);
    expect(() => checkEstateBadge(order, 22, policy, { connection, badge: { ...moved, reservation } }, 1_010)).toThrow();
    const late = approvedMembershipBadge(settings, { connection: { ...connection, observedAt: 1_100 }, reservation }, live);
    expect(() => checkEstateBadge(order, 22, policy, { connection: { ...connection, member: hex('3') }, badge }, 1_010)).toThrow();
    expect(checkEstateBadge(order, 22, policy, { connection, badge: late }, 1_110).credentialDigest).not.toBe(checked.credentialDigest);
    expect(() => approvedMembershipBadge(settings, { connection, reservation: { ...reservation, operation: operation } }, live)).toThrow();
  });
});

describe('issuing for a verified connection', () => {
  it('opens with the time it saw the session, signs the harness’s connection, and hands the signed credential back', async () => {
    const w = world();
    expect(await w.issue()).toEqual({ pending: true, signed: true });      // signed and kept by the harness, not delivered yet
    expect(w.harness.open).toHaveBeenCalledWith(expect.objectContaining({ member, observedAt: 1_000, expiresAt: 1_300 }));
    const [order, credential] = w.sign.mock.calls[0]!;
    expect(order).toEqual({ kind: 'estate-membership', credentialType: 'urn:ap:EstateMembership', subject: settings.issuer, member,
      keyId: settings.keyId, akcsKeyId: 'key-1', operation: attempt });
    expect(credentialDigestOf(credential)).toBe(credentialDigestOf(membershipBadge(settings, { member, operation: attempt, observedAt: 1_000 }, slots)));
    expect(w.harness.record).toHaveBeenCalledWith({ operation: attempt, credential: 'h.p.s' });
  });
  it('signs nothing when the harness already holds a signed credential, and delivers one whose status is confirmed', async () => {
    const pending = world({ state: 'pending', operation: attempt });
    expect(await pending.issue()).toEqual({ pending: true, signed: true });
    const done = world({ state: 'delivered', operation: attempt, credential: 'x.y.z' });
    expect(await done.issue()).toEqual({ credential: 'x.y.z' });
    expect(pending.sign).not.toHaveBeenCalled();
    expect(done.sign).not.toHaveBeenCalled();
  });
  it('asks a signed credential twice more before it answers "pending", so a request that meets another one storing it gets it (spec 466 L8)', async () => {
    const w = world({ state: 'pending', operation: attempt });
    w.harness.advance.mockResolvedValueOnce({ state: 'pending', operation: attempt }).mockResolvedValueOnce({ state: 'delivered', operation: attempt, credential: 'x.y.z' });
    expect(await w.issue()).toEqual({ credential: 'x.y.z' });
    expect(w.harness.advance.mock.calls).toEqual([[attempt], [attempt]]);
    // It stops after its two asks, and an ask that fails leaves the answer as it was.
    const still = world({ state: 'pending', operation: attempt });
    expect(await still.issue()).toEqual({ pending: true, signed: true });
    expect(still.harness.advance).toHaveBeenCalledTimes(SETTLING_WAITS_MS.length);
    const down = world({ state: 'pending', operation: attempt });
    down.harness.advance.mockRejectedValue(new Error('membership_issue_refused'));
    expect(await down.issue()).toEqual({ pending: true, signed: true });
    expect(down.harness.advance).toHaveBeenCalledTimes(1);
    expect(w.sign).not.toHaveBeenCalled();
  });
  it('asks again while the issuer says "not yet", each time as a new proposal, and never fails the person for it (spec 466 L6)', async () => {
    const notYet: HarnessReply = { state: 'not_yet', reason: 'custody_not_final' };
    const make = (replies: HarnessReply[]) => {
      const w = world();
      let time = 1_000_500;
      const waits: number[] = [];
      w.harness.open.mockImplementation(async () => replies.shift() ?? notYet);
      const issuer = createMembershipIssuer({ settings, now: () => time, harness: w.harness, facet: async () => facet as never, sign: w.sign,
        wait: async (ms) => { waits.push(ms); time += ms; } });
      return { w, waits, issue: () => issuer.issue({ member, custody, chainId: 22, operation }) };
    };
    // Twice "not yet", then open: the issuance goes on in the same request.
    const third = make([notYet, notYet, open()]);
    expect(await third.issue()).toEqual({ pending: true, signed: true });         // signed and recorded; the harness said pending
    expect(third.waits).toEqual([1_000, 1_000, ...SETTLING_WAITS_MS]);
    expect(third.w.sign).toHaveBeenCalledTimes(1);
    const proposals = third.w.harness.open.mock.calls.map((c) => (c as unknown as [{ observedAt: number; operation: string }])[0]);
    expect(proposals.map((p) => p.observedAt)).toEqual([1_000, 1_001, 1_002]);    // its own time each ask
    expect(new Set(proposals.map((p) => p.operation)).size).toBe(3);              // and its own attempt
    // Never open: nine asks, eight pauses, and the answer is "pending", which the page asks about again by itself.
    const never = make([]);
    expect(await never.issue()).toEqual({ pending: true });
    expect(never.w.harness.open).toHaveBeenCalledTimes(9);
    expect(Math.min(...never.waits)).toBeGreaterThanOrEqual(1_000);                // an attempt's id names its second
    expect(never.waits).toEqual([1_000, 1_000, 1_500, 2_000, 3_000, 5_000, 8_000, 8_500]);
    expect(never.w.sign).not.toHaveBeenCalled();
    // A refusal is still a refusal, at once: the harness throws, nothing is asked twice.
    const refused = make([]);
    refused.w.harness.open.mockImplementation(async () => { throw Error('membership_issue_refused'); });
    expect(await refused.issue()).toBeNull();
    expect(refused.w.harness.open).toHaveBeenCalledTimes(1);
    expect(refused.waits).toEqual([]);
  });
  it('takes "not yet" from the harness only for `open`, with a reason', async () => {
    const h = (body: unknown) => membershipHarness({ fetch: async () => Response.json(body) }, 't'.repeat(43));
    expect(await h({ state: 'not_yet', reason: 'custody_not_final' }).open({ member, custody, operation: attempt, observedAt: 1, expiresAt: 2 }))
      .toEqual({ state: 'not_yet', reason: 'custody_not_final' });
    await expect(h({ state: 'not_yet' }).open({ member, custody, operation: attempt, observedAt: 1, expiresAt: 2 })).rejects.toThrow('membership_issue_refused');
    await expect(h({ state: 'not_yet', reason: 'custody_not_final' }).advance(attempt)).rejects.toThrow('membership_issue_refused');
    await expect(h({ state: 'not_yet', reason: 'custody_not_final' }).record({ operation: attempt, credential: 'a.b.c' })).rejects.toThrow('membership_issue_refused');
  });
  it('refuses another member’s connection, another chain, a facet that is not live, and a declined signature', async () => {
    const other = world(open({ connection: { member: hex('3'), operation: attempt, observedAt: 1_000, expiresAt: 1_300 } }));
    expect(await other.issue()).toBeNull();
    expect(other.sign).not.toHaveBeenCalled();
    const w = world();
    const issuer = createMembershipIssuer({ settings, now: () => 1_000_500, harness: w.harness, facet: async () => null, sign: w.sign });
    expect(await issuer.issue({ member, custody, chainId: 22, operation })).toBeNull();
    expect(await issuer.issue({ member, custody, chainId: 23, operation })).toBeNull();
    expect(w.sign).not.toHaveBeenCalled();
    const declined = createMembershipIssuer({ settings, now: () => 1_000_500, harness: w.harness, facet: async () => facet as never,
      sign: async () => { throw Error('estate_badge_evidence'); } });
    expect(await declined.issue({ member, custody, chainId: 22, operation })).toBeNull();
    expect(w.harness.record).not.toHaveBeenCalled();
  });
  it('reaches the harness only on its private paths with its own token, and treats any other answer as a refusal', async () => {
    const fetch = vi.fn(async (_r: Request) => Response.json({ state: 'pending', operation: attempt }));
    await membershipHarness({ fetch }, 't'.repeat(43)).advance(attempt);
    const request = fetch.mock.calls[0]![0];
    expect(request.url).toBe('https://estate-membership-issuer.internal/v1/estate-membership/advance');
    expect(request.headers.get('authorization')).toBe('Bearer ' + 't'.repeat(43));
    for (const bad of [Response.json({ error: 'x' }, { status: 403 }), Response.json({ state: 'approved' })])
      await expect(membershipHarness({ fetch: async () => bad }, 't'.repeat(43)).advance(attempt)).rejects.toThrow();
  });
});
