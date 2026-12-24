import { describe, expect, it, vi } from 'vitest';
import {
  membershipAction, membershipExpectation, membershipOperation, membershipServices, type MembershipHomePorts,
} from '../src/estate-membership-home';
import type { MembershipExpectation, MembershipRecordV1 } from '../src/estate-membership';
import type { MembershipView } from '@ap-home/shared/estate-membership';

const hex = (c: string, n = 40) => ('0x' + c.repeat(n)) as `0x${string}`;
const expected: MembershipExpectation = { homeOrigin: 'https://home.example', issuerDid: 'did:web:home.example:a:' + hex('1'), chainId: 22, member: hex('2') };
const held = (credential: string, revision = 0): MembershipRecordV1 => ({ type: 'ap.home-estate-membership.v1', revision,
  subject: 'eip155:22:' + expected.member, estate: 'hope', origin: expected.homeOrigin, held: { format: 'vc+jwt', credential, acceptedAt: 1 } });
// A stand-in credential the stub verifier understands: header.payload.signature with the VC's dates in the payload.
const token = (standing: string) => ['h', Buffer.from(JSON.stringify({ standing, validFrom: '2027-01-01T00:00:00.000Z', validUntil: '2028-01-01T00:00:00.000Z' })).toString('base64url'), 's'].join('.');

function world(start: MembershipRecordV1 | null = null, issue?: MembershipHomePorts['issuer']) {
  let record = start;
  const writes: MembershipRecordV1[] = [];
  const verify = vi.fn(async (credential: string) => JSON.parse(Buffer.from(credential.split('.')[1]!, 'base64url').toString()).standing);
  const ports: MembershipHomePorts = {
    estate: 'hope', expected, now: () => 5_000, verify: verify as never,
    read: async () => record, write: async (next) => { writes.push(next); record = next; }, issuer: issue,
  };
  return { ports, writes, verify, act: (action: string) => membershipAction(ports, { action }) as Promise<MembershipView> };
}

describe('the membership ceremony', () => {
  it('reports nothing held, and asks nobody, on status', async () => {
    const issue = vi.fn();
    const w = world(null, { issue });
    expect(await w.act('status')).toEqual({ held: false });
    expect(issue).not.toHaveBeenCalled();
  });
  it('on connect asks the estate once per connection, keeps a credential that verifies, and then stops asking', async () => {
    const issue = vi.fn(async () => ({ credential: token('valid') }));
    const w = world(null, { issue });
    expect(await w.act('connect')).toMatchObject({ held: true, standing: 'valid' });
    expect(issue).toHaveBeenCalledWith({ member: expected.member, chainId: 22, operation: membershipOperation('hope', expected, 0) });
    expect(w.writes).toHaveLength(1);
    expect(w.writes[0]).toMatchObject({ revision: 0, estate: 'hope', subject: 'eip155:22:' + expected.member });
    await w.act('connect');
    expect(issue).toHaveBeenCalledTimes(1);
  });
  it('says pending while the estate has not published the status yet, with the same operation on the retry', async () => {
    const issue = vi.fn(async () => ({ pending: true as const }));
    const w = world(null, { issue });
    expect(await w.act('connect')).toEqual({ held: false, pending: true });
    await w.act('connect');
    expect(issue.mock.calls[0]).toEqual(issue.mock.calls[1]);
    expect(w.writes).toHaveLength(0);
  });
  it('keeps nothing the verifier does not call valid, and nothing when the estate refuses', async () => {
    for (const answer of [{ credential: token('revoked') }, { credential: token('unknown') }, null]) {
      const w = world(null, { issue: async () => answer });
      expect(await w.act('connect')).toEqual({ held: false });
      expect(w.writes).toHaveLength(0);
    }
  });
  it('does not ask for another credential over a suspended, revoked or unreadable one; an expired one is renewed', async () => {
    for (const standing of ['suspended', 'revoked', 'unknown']) {
      const issue = vi.fn();
      const w = world(held(token(standing)), { issue });
      expect((await w.act('connect')).standing).toBe(standing);
      expect(issue).not.toHaveBeenCalled();
    }
    const issue = vi.fn(async () => ({ credential: token('valid') }));
    const w = world(held(token('expired'), 3), { issue });
    expect(await w.act('connect')).toMatchObject({ held: true, standing: 'valid' });
    expect(issue).toHaveBeenCalledWith(expect.objectContaining({ operation: membershipOperation('hope', expected, 4) }));
    expect(w.writes[0]!.revision).toBe(4);
  });
  it('without an issuer nothing is asked or held; the view never carries the credential', async () => {
    const w = world(held(token('valid')));
    const view = await w.act('connect');
    expect(view).toMatchObject({ held: true, standing: 'valid' });
    expect(JSON.stringify(view)).not.toContain(token('valid'));
    expect(await world(null).act('connect')).toEqual({ held: false });
  });
  it('exports the credential only while it is valid, and refuses anything that is not one of the three actions', async () => {
    const out = await membershipAction(world(held(token('valid'))).ports, { action: 'export' });
    expect(out).toMatchObject({ format: 'vc+jwt', credential: token('valid') });
    await expect(membershipAction(world(held(token('suspended'))).ports, { action: 'export' })).rejects.toThrow('not_exportable');
    await expect(membershipAction(world(null).ports, { action: 'export' })).rejects.toThrow('not_exportable');
    for (const bad of [null, {}, { action: 'accept' }, { action: 'status', credential: 'x' }, 'status'])
      await expect(membershipAction(world(null).ports, bad)).rejects.toThrow('invalid_action');
  });
});

describe('this deployment’s settings and bindings', () => {
  const issuer = JSON.stringify({ type: 'ap.estate-issuer.v1', statusMode: 'vault', agent: hex('1'), chainId: 22, attestationRegistry: hex('5'), facets: [] });
  it('expects the estate’s own issuer at the Home’s own origin, or nothing when there is no issuer', () => {
    const env = { ISSUER: issuer, BROKER_ISS: 'https://home.example', ESTATE_ID: 'hope', CHAIN_ID: '22' };
    expect(membershipExpectation(env, expected.member)).toEqual({ estate: 'hope', expected });
    expect(membershipExpectation({ ...env, ISSUER: undefined }, expected.member)).toBeNull();
    expect(membershipExpectation({ ...env, CHAIN_ID: '23' }, expected.member)).toBeNull();
    expect(membershipExpectation({ ...env, BROKER_ISS: 'http://home.example' }, expected.member)).toBeNull();
  });
  it('treats a missing or disagreeing accreditation reader as not accredited, and maps the issuer’s answers', async () => {
    const deps = { now: () => 1, resolveFacet: async () => ({ ok: false as const, reason: 'issuer_key_unresolved' as const }), statusList: async () => '' };
    const env = { BROKER_ISS: 'https://home.example' };
    expect(membershipServices(env, deps).issuer).toBeUndefined();
    const reply = (status: number, body: object) => ({ fetch: vi.fn(async () => Response.json(body, { status })) });
    const order = { member: expected.member, chainId: 22, operation: hex('a', 64) };
    const ok = reply(200, { credential: 'a.b.c' });
    expect(await membershipServices({ ...env, ESTATE_MEMBERSHIP_ISSUER: ok }, deps).issuer!.issue(order)).toEqual({ credential: 'a.b.c' });
    expect(new URL((ok.fetch.mock.calls[0]![0] as Request).url).href).toBe('https://estate-membership-issuer.internal/issue');
    expect(await membershipServices({ ...env, ESTATE_MEMBERSHIP_ISSUER: reply(202, { pending: true }) }, deps).issuer!.issue(order)).toEqual({ pending: true });
    for (const bad of [reply(403, { error: 'no' }), reply(200, {}), reply(200, { credential: 'x'.repeat(20_000) })])
      expect(await membershipServices({ ...env, ESTATE_MEMBERSHIP_ISSUER: bad }, deps).issuer!.issue(order).catch(() => null)).toBeNull();
  });
});
