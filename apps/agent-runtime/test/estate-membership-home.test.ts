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
    custody: { kind: 'eoa', address: ('0x' + '7'.repeat(40)) as `0x${string}` },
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
    expect(issue).toHaveBeenCalledWith({ member: expected.member, custody: w.ports.custody, chainId: 22, operation: membershipOperation('hope', expected, 0) });
    expect(w.writes).toHaveLength(1);
    expect(w.writes[0]).toMatchObject({ revision: 0, estate: 'hope', subject: 'eip155:22:' + expected.member });
    await w.act('connect');
    expect(issue).toHaveBeenCalledTimes(1);
  });
  it('asks for the estate’s types together, each from its own record, and fails only once every one has settled (spec 466 L4)', async () => {
    const { estateCredentialActions } = await import('../src/estate-membership-home');
    const { ESTATE_CREDENTIAL_TYPES } = await import('../src/estate-credential-types');
    const receipt = ['aGVhZGVy', 'cGF5bG9hZA', 'c2ln'].join('.');
    const make = (fail?: 'member') => {
      const started: string[] = [], finished: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const worlds = { member: world(null, { issue: vi.fn() }), email: world(null, { issue: vi.fn() }) };
      const portsFor = (row: { key: string }, r: string | undefined): MembershipHomePorts => {
        const key = row.key as 'member' | 'email';
        return { ...worlds[key].ports, ...(r ? { receipt: r } : {}), issuer: { issue: async () => {
          started.push(key);
          await gate;                                  // neither answers until both have been asked
          if (fail === key) { finished.push(key + ':failed'); throw Error('vault_unavailable'); }
          await new Promise((r2) => setTimeout(r2, key === 'member' ? 5 : 20));
          finished.push(key);
          return { credential: token('valid') };
        } } };
      };
      const run = estateCredentialActions(portsFor as never, { action: 'connect', types: ['member', 'email'], receipt });
      return { run, started, finished, release, worlds };
    };
    const both = make();
    await vi.waitFor(() => expect(both.started.sort()).toEqual(['email', 'member']));   // the second did not wait for the first
    both.release();
    const out = await both.run as { results: Record<string, MembershipView> };
    expect(Object.keys(out.results)).toEqual(['member', 'email']);                      // in the order asked
    expect(out.results.member).toMatchObject({ held: true });
    expect(out.results.email).toMatchObject({ held: true });
    expect(both.worlds.member.writes).toHaveLength(1);
    expect(both.worlds.email.writes).toHaveLength(1);
    // One fails: the other still finishes and keeps its credential before the command fails.
    const one = make('member');
    await vi.waitFor(() => expect(one.started).toHaveLength(2));
    one.release();
    await expect(one.run).rejects.toThrow('vault_unavailable');
    expect(one.finished).toEqual(['member:failed', 'email']);
    expect(one.worlds.email.writes).toHaveLength(1);
    expect(ESTATE_CREDENTIAL_TYPES.email.key).toBe('email');
  });
  it('begins the estate’s part when the only thing wrong is that the person’s vault is not ready, and still fails as before (spec 466 L7)', async () => {
    const notReady = Error('credential_vault_grant_required');
    const make = (over: Partial<MembershipHomePorts> = {}) => {
      const issue = vi.fn(async () => ({ pending: true as const, signed: true as const }));
      const kept: Promise<unknown>[] = [];
      const w = world(null, { issue });
      const ports: MembershipHomePorts = { ...w.ports, read: async () => { throw notReady; },
        vaultNotReady: (e) => e === notReady, background: (work) => { kept.push(work); }, ...over };
      return { issue, kept, w, act: (action: string) => membershipAction(ports, { action }) };
    };
    const a = make();
    await expect(a.act('connect')).rejects.toBe(notReady);                       // the request fails exactly as before
    expect(a.issue).toHaveBeenCalledWith({ member: expected.member, custody: a.w.ports.custody, chainId: 22, operation: membershipOperation('hope', expected, 0) });
    expect(a.kept).toHaveLength(1);                                             // and the estate's part is left running
    await Promise.all(a.kept);
    expect(a.w.writes).toHaveLength(0);                                         // nothing kept, nothing delivered
    // Not on a read (`status`), not for any other failure, not without a way to keep it running, not without custody.
    for (const [over, action] of [[{}, 'status'], [{ read: async () => { throw Error('vault_read_failed'); } }, 'connect'],
      [{ background: undefined }, 'connect'], [{ custody: undefined }, 'connect']] as const) {
      const b = make(over as Partial<MembershipHomePorts>);
      await expect(b.act(action)).rejects.toThrow();
      expect(b.issue).not.toHaveBeenCalled();
    }
  });
  it('a request made to begin (a new agent) starts every type and is held open until each has settled, then refuses as before', async () => {
    const { estateCredentialActions } = await import('../src/estate-membership-home');
    const receipt = ['aGVhZGVy', 'cGF5bG9hZA', 'c2ln'].join('.');
    const notReady = Error('credential_vault_grant_required');
    const make = (command: Record<string, unknown>) => {
      const started: string[] = [];
      let release!: () => void, answered = false;
      const gate = new Promise<void>((r) => { release = r; });
      const run = estateCredentialActions((row, asked) => ({ ...world(null).ports, row, ...(asked ? { receipt: asked } : {}),
        read: async () => { throw notReady; }, vaultNotReady: (e: unknown) => e === notReady, background: () => {},
        issuer: { issue: async () => { started.push(row.key); await gate; return { pending: true as const }; } } }) as MembershipHomePorts, command)
        .catch((e: unknown) => e).finally(() => { answered = true; });
      return { run, started, release, answered: () => answered };
    };
    const connect = { action: 'connect', types: ['member', 'email'], receipt };
    const begin = make({ ...connect, begin: true });
    await vi.waitFor(() => expect([...begin.started].sort()).toEqual(['email', 'member']));
    await new Promise((r) => setTimeout(r, 10));
    expect(begin.answered()).toBe(false);
    begin.release();
    expect(await begin.run).toBe(notReady);
    const plain = make(connect);                          // any other request is answered at once, as before
    expect(await plain.run).toBe(notReady);
    expect(plain.started).toHaveLength(2);
    plain.release();
    for (const bad of [{ action: 'status', types: ['member'], begin: true }, { ...connect, begin: false }, { action: 'connect', begin: true }])
      expect(await make(bad).run).toMatchObject({ message: 'invalid_action' });
  });
  it('a new agent’s first request starts the estate’s part before her vault answers, once, and uses that one issuance (spec 466 L56)', async () => {
    const { estateCredentialActions } = await import('../src/estate-membership-home');
    const issue = vi.fn(async () => ({ pending: true as const }));
    let answer!: () => void;
    const vault = new Promise<void>((r) => { answer = r; });
    const run = (begin: boolean) => estateCredentialActions((row) => ({ ...world(null).ports, row, background: () => {},
      read: async () => { await vault; return null; }, issuer: { issue } }) as MembershipHomePorts,
    { action: 'connect', types: ['member'], ...(begin ? { begin: true } : {}) });
    const later = run(false);
    await new Promise((r) => setTimeout(r, 5));
    expect(issue).not.toHaveBeenCalled();                 // any other request reads what she holds first
    const first = run(true);
    await vi.waitFor(() => expect(issue).toHaveBeenCalledTimes(1));
    answer();
    expect(await first).toMatchObject({ results: { member: { pending: true } } });
    await later;
    expect(issue).toHaveBeenCalledTimes(2);               // one for each request, never two for one
  });
  it('carries "signed" on a pending view only when the estate holds the signed credential', async () => {
    const signed = world(null, { issue: async () => ({ pending: true as const, signed: true as const }) });
    expect(await signed.act('connect')).toEqual({ held: false, pending: true, signed: true });
    const checking = world(null, { issue: async () => ({ pending: true as const }) });
    expect(await checking.act('connect')).toEqual({ held: false, pending: true });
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
  it('asks nobody when the session names no custody credential', async () => {
    const issue = vi.fn();
    const w = world(null, { issue });
    delete w.ports.custody;
    expect(await w.act('connect')).toEqual({ held: false });
    expect(issue).not.toHaveBeenCalled();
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
  it('has an issuer only when one is supplied, and never treats a missing accreditation reader as accredited', async () => {
    const deps = { now: () => 1, resolveFacet: async () => ({ ok: false as const, reason: 'issuer_key_unresolved' as const }), statusList: async () => '' };
    const env = { BROKER_ISS: 'https://home.example' };
    expect(membershipServices(env, deps).issuer).toBeUndefined();
    const issuer = { issue: async () => null };
    expect(membershipServices(env, { ...deps, issuer }).issuer).toBe(issuer);
  });
});
