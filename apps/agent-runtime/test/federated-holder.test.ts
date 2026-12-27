import { describe, expect, it, vi } from 'vitest';
import { hashTypedData, type Address } from 'viem';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import { paymentDomain, paymentFromWire, PAYMENT_TYPES } from '../../home/src/lib/estate-services';
import { createEmailHolderWorker } from '../src/federated-holder-worker';
import { approveEstateBadge } from '../src/federated-home-bindings';
import {
  createFederatedHolderBinding, HOLDER_MAILBOX, memberOperation, type FederatedHolderConfig, type HolderMailbox,
  type HolderProofRequest, type HolderBadgeChallenge, type HolderIntent,
} from '../src/federated-holder';
import { quoteDigest } from '../src/federated-sponsor';

const hex = (letter = 'a', length = 64) => '0x' + letter.repeat(length);
const address = (x: string) => hex(x, 40);
const account = (x: string) => 'eip155:44:' + address(x);
const target = { estate: 'first', audience: address('8'), origin: 'https://first.example.invalid' };
const subject = account('4');
const identity = { subject, origin: target.origin, estate: target.estate };
const scope = { ...target, subject };
const issuers = { EmailVerified: address('9'), NameRegistered: address('a') };
const session = 'synthetic-custody-grade-session';
const email = 'synthetic@example.invalid';
const opening = { session, email, scope };
const signIn = 'verified-session-credential';
const operationId = hex('1');
const policy = { badgeType: 'Course', definitionDigest: hex('1'), policyDigest: hex('2'), rootDigest: hex('3') };
const badgeAudience = account('9');
const credits = address('d');
const offer = { type: 'EmailVerified', format: 'vc+jwt', credential: 'synthetic.private.credential' };
const reference = 'r'.repeat(32);
const challenge = 'c'.repeat(32);
const predicate = { purpose: 'name.register', claim: 'mailboxVerified', audience: account('7'), retention: 'none' };
const paymentDigest = (payment: HolderBadgeChallenge['payment'], contract: string) =>
  hashTypedData({ domain: paymentDomain(44, contract as Address), types: PAYMENT_TYPES,
    primaryType: 'Payment', message: paymentFromWire(payment) });

function fixture(emailOnly = false, enrolled?: { name: string; quoteDigest: string; holder: string; validUntil: number } | null) {
  const state = {
    now: Date.now(), stored: null as HolderMailbox | null, settled: false, custody: true, consent: true,
    recognized: true, held: true, verify: true, challengeOk: true, delay: 0, signer: 'signed-by-external-custodian',
  };
  const quote = { subject, operationId, name: 'synthetic.me', price: '10', payer: account('5'), beneficiary: account('6'),
    rule: 'mailbox', audience: predicate.audience, expiresAt: state.now + 60_000 };
  const nonce = hex('b');
  const expiry = Math.floor(state.now / 1000) + 27;
  const payment = { estate: hex('2'), rule: hex('3'), person: address('4'), limit: '12', chainId: '91',
    service: address('6'), kind: hex('4'), amount: '10', dataHash: hex('7'), bind: hex('0'), expiry: String(expiry), nonce };
  const badge = { subject, audience: badgeAudience, policy, credits, nonce, expiry, payment, requestDigest: paymentDigest(payment, credits) };
  const approve = { identity, session, purpose: 'estate.pay', consent: true, challenge: badge };
  const authorize = { scope, session, quote, request: predicate };
  const present = { ...authorize, offer };
  const signed: HolderProofRequest[] = [];
  const intents: HolderIntent[] = [];
  const vault = {
    read: vi.fn(async () => structuredClone(state.stored)),
    compareAndSet: vi.fn(async (owner, key, revision, next) => {
      expect(owner).toEqual(scope);
      expect(key).toBe(HOLDER_MAILBOX);
      if ((state.stored?.revision ?? 0) !== revision) return false;
      state.stored = structuredClone(next);
      return true;
    }),
  };
  const naming = {
    readQuote: vi.fn(async () => ({ quote, state: state.settled ? 'settled' as const : 'quoted' as const,
      holder: reference, validUntil: state.now + 3_600_000 })),
    verifyGrant: vi.fn(async () => state.recognized),
    verifyHeld: vi.fn(async (_scope, held) => state.held && held.credential === offer.credential),
    present: vi.fn(async () => reference),
  };
  const badgePorts = {
    audience: badgeAudience, policy, credits, paymentDigest,
    verifyGrant: vi.fn(async () => state.recognized),
    approve: vi.fn(async () => ({ requestDigest: state.challengeOk ? badge.requestDigest : hex('f'), presentationRef: reference })),
  };
  const config: FederatedHolderConfig = {
    scope: target, issuers, now: () => state.now, vault, naming, badge: badgePorts,
    verifySession: async token => token === session ? { ...identity, credential: signIn, role: 'custody-grade', validUntil: state.now + 5000 } : null,
    hasCustody: async () => state.custody,
    async authorize(_, intent) {
      intents.push(intent);
      return state.consent ? { decision: 'match', consentDigest: hex('1'), delegationDigest: hex('2'),
        intentDigest: credentialDigestOf(intent), validUntil: state.now + 60_000 } : null;
    },
    async sign(input) { signed.push(input); state.now += state.delay; return state.signer; },
    verify: async (proof, input) => state.verify && proof === state.signer && JSON.stringify(input) === JSON.stringify(signed.at(-1)),
  };
  if (emailOnly) {
    config.issuers = {EmailVerified: issuers.EmailVerified};
    delete config.naming;
  }
  const enrolments = { record: enrolled, reads: [] as string[] };
  if (enrolled !== undefined) {
    delete config.naming;
    config.enrolment = { async read(owner, id) { expect(owner).toEqual(scope); enrolments.reads.push(id); return enrolments.record ?? null; } };
  }
  const service = createFederatedHolderBinding(config);
  const call = async (path: string, body: unknown) => {
    const r = await service.fetch(new Request('https://holder.internal/' + path, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    expect(r.headers.get('cache-control')).toBe('no-store');
    const out = await r.json();
    if (r.status !== 200) {
      expect(r.status).toBe(403);
      expect(out).toEqual({ state: 'refused' });
      return null;
    }
    return out;
  };
  const proof = (connection: unknown, command: object) =>
    call('proof', { session, scope: { ...scope, purpose: 'email.connect', connection, ...command } });
  const registered = (command: object) =>
    call('proof', { session, scope: { ...scope, purpose: 'name.register', operationId, ...command } });
  return { config, service, call, proof, registered, state, vault, signed, intents, quote, authorize, present,
    naming, badge, approve, badgePorts, enrolments };
}

describe('private holder release', () => {
  it('reports binding expiry without signing, exposing or changing the private mailbox', async () => {
    const {call, state, vault, signed, intents} = fixture(true);
    const previous = await call('open',opening);
    const probe = {session, scope, connection:previous};
    const renew = {...opening,previous};
    state.now = state.stored!.validUntil - 1;
    expect(await call('mailbox-status',probe)).toEqual({restartable:false});
    expect(intents.at(-1)).toEqual({operation:'mailbox-status',scope,connection:previous});
    expect(await call('open',renew)).toBeNull();
    state.now++;
    expect(await call('mailbox-status',probe)).toEqual({restartable:true});
    expect(vault.compareAndSet).toHaveBeenCalledOnce();
    const next = await call('open',renew);
    expect(next).toBeTruthy();
    expect(next).not.toEqual(previous);
    expect(await call('open',renew)).toEqual(next);
    expect(await call('open',{...renew,email:'other@example.invalid'})).toBeNull();
    expect(await call('mailbox-status',{...probe,connection:next})).toEqual({restartable:false});
    expect(vault.compareAndSet).toHaveBeenCalledTimes(2);
    expect(signed).toHaveLength(0);
  });

  it('requires private authority and a confirmed mailbox read before allowing recovery', async () => {
    const {call,state,vault} = fixture(true);
    const connection = await call('open',opening);
    const probe = {session,scope,connection};
    state.consent = false;
    expect(await call('mailbox-status',probe)).toBeNull();
    state.consent = true;
    expect(await call('mailbox-status',{...probe,session:'different'})).toBeNull();
    expect(await call('mailbox-status',{...probe,email})).toBeNull();
    vault.read.mockRejectedValueOnce(Error('unavailable'));
    expect(await call('mailbox-status',probe)).toBeNull();
    state.stored = null; // the expired private address was already purged
    expect(await call('mailbox-status',probe)).toEqual({restartable:true});
    expect(vault.compareAndSet).toHaveBeenCalledOnce();
  });

  it('pins the session chain and separates verification from the signing service', async () => {
    const {config, signed, state} = fixture(true);
    const site = {...target, chainId:44, emailIssuer:issuers.EmailVerified};
    const authorize = vi.fn(config.authorize);
    const env = {
      HOLDER_SITE:JSON.stringify(site),
      HOLDER_SESSION:{verifySession:async (token:string) => ({...await config.verifySession(token)!, copiedToken:token})},
      HOLDER_CUSTODY:{hasCustody:config.hasCustody}, HOLDER_POLICY:{authorize},
      HOLDER_MAILBOX:config.vault, HOLDER_SIGNER:{sign:config.sign}, HOLDER_EVIDENCE:{verify:config.verify},
    };
    const call = (path:string,body:unknown) => createEmailHolderWorker(env,()=>state.now).fetch(
      new Request('https://holder.internal/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}));
    const open = await call('open',opening);
    expect(open.status).toBe(200);
    const connection = await open.json();
    const proof = {session, scope:{...scope, connection, purpose:'email.connect',operation:'send'}};
    expect((await call('proof',proof)).status).toBe(200);
    expect(signed).toHaveLength(1);
    expect(authorize.mock.calls[1]?.[2]).toBe(signed[0]!.nonce);
    expect(authorize.mock.calls[1]?.[1].scope).toEqual(scope);
    expect(JSON.stringify(signed)).not.toContain(email);
    expect(JSON.stringify([signed,authorize.mock.calls])).not.toContain(session);
    env.HOLDER_SITE = JSON.stringify({...site,chainId:45});
    expect((await call('proof',proof)).status).toBe(403);
    expect(signed).toHaveLength(1);
    const combined = {...env.HOLDER_SIGNER,...env.HOLDER_EVIDENCE};
    expect(() => createEmailHolderWorker({...env,HOLDER_SIGNER:combined,HOLDER_EVIDENCE:combined})).toThrow();
  });
  it('authorizes a mailbox without signing for an unconfigured naming issuer', async () => {
    const {call, proof, registered, signed, naming, config} = fixture(true);
    const connection = await call('open', opening);
    expect(await proof(connection, {operation:'send'})).toHaveProperty('proof');
    expect(await registered({operation:'registered', reference:operationId})).toBeNull();
    expect(signed.map(r=>r.action.issuer)).toEqual([issuers.EmailVerified]);
    expect(() => createFederatedHolderBinding({...config, naming})).toThrow();
  });
  it('authenticates live custody and an operation-specific grant before touching a mailbox', async () => {
    const { call, state, vault, config } = fixture();
    for (const changed of [{ session: 'app-session' }, { scope: { ...scope, subject: account('e') } },
      { scope: { ...scope, estate: 'second' } }, { scope: { ...scope, origin: 'https://other.invalid' } },
      { scope: { ...scope, audience: address('b') } }, { scope: { ...scope, plan: [] } }, { model: 'ask' },
      { email: 'bad@example.invalid\r\nBcc:other' }, { request: reference }]) {
      expect(await call('open', { ...opening, ...changed })).toBeNull();
    }
    state.custody = false;
    expect(await call('open', opening)).toBeNull();
    state.custody = true;
    state.consent = false;
    expect(await call('open', opening)).toBeNull();
    state.consent = true;
    const authorize = config.authorize;
    config.authorize = async (p, intent) => ({ ...(await authorize(p, intent))!, intentDigest: hex('f') });
    expect(await call('open', opening)).toBeNull();
    config.authorize = async (p, intent) => ({ ...(await authorize(p, intent))!, validUntil: state.now });
    expect(await call('open', opening)).toBeNull();
    expect(vault.read).not.toHaveBeenCalled();
    expect(vault.compareAndSet).not.toHaveBeenCalled();
  });

  it('reserves clock margin for the owner object and preserves earlier session expiry', async () => {
    const { liveBearer } = await import('../src/federated-holder-runtime');
    const now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let until = now + 60_000;
    const env = {
      ESTATE_ID: target.estate, CHAIN_ID: '44', ALLOWED_ORIGINS: target.origin, FEDERATED_HOME_ORIGIN: target.origin,
      FEDERATED_CREDENTIALS_PROFILE: JSON.stringify({ audience: target.audience }),
      HOLDER_HOME_AUTH: { fetch: async () => new Response(null, {
        status: 204, headers: { 'x-ap-session-exp': String(until / 1000) },
      }) },
    } as unknown as Parameters<typeof liveBearer>[0];
    try {
      expect(await liveBearer(env, session, subject)).toBe(now + 29_000);
      until = now + 2_000;
      expect(await liveBearer(env, session, subject)).toBe(until);
      until = now;
      await expect(liveBearer(env, session, subject)).rejects.toThrow();
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps a private mailbox in a CAS vault and recovers identical concurrent retries without reusing a changed version', async () => {
    const { call, state, vault, proof } = fixture();
    const [one, two] = await Promise.all([call('open', opening), call('open', opening)]);
    expect(one).toEqual(two);
    expect(Object.keys(one).sort()).toEqual(['holder', 'mailboxVersion', 'request']);
    expect(new Set(Object.values(one)).size).toBe(3);
    expect(state.stored).toEqual({ ...one, type: 'ap.federated-mailbox.v1', scope, revision: 1, email, validUntil: state.now + 3_599_000 });
    expect(await call('open', opening)).toEqual(one);
    expect(JSON.stringify(state.stored)).not.toContain(session);
    const changed = await call('open', { ...opening, email: 'another@example.invalid' });
    expect(changed.mailboxVersion).not.toBe(one.mailboxVersion);
    expect(await proof(one, { operation: 'send' })).toBeNull();
    state.now = state.stored!.validUntil;
    expect(await proof(changed, { operation: 'send' })).toBeNull();
    vault.read.mockRejectedValueOnce(Error(email));
    const calls = vault.compareAndSet.mock.calls.length;
    expect(await call('open', opening)).toBeNull();
    expect(vault.compareAndSet).toHaveBeenCalledTimes(calls);
  });

  it('never overwrites another concurrent address or adopts an incorrectly scoped vault record', async () => {
    const { call, state } = fixture();
    const out = await Promise.all([call('open', opening), call('open', { ...opening, email: 'different@example.invalid' })]);
    expect(out.filter(Boolean)).toHaveLength(1);
    expect(state.stored!.revision).toBe(1);
    state.stored!.scope.subject = account('5');
    expect(await call('open', opening)).toBeNull();
  });

  it('signs each exact issuer action with a fresh nonce, a stable mailbox and no code, raw address or session', async () => {
    const { call, proof, signed, state } = fixture();
    const connection = await call('open', opening);
    for (const cmd of [{ operation: 'send' }, { operation: 'confirm', challenge }, { operation: 'resume', challenge },
      { operation: 'receipt', reference }, { operation: 'offer', reference }]) {
      expect(await proof(connection, cmd)).toEqual({ proof: state.signer });
      const request = signed.at(-1)!;
      expect(request.action).toEqual({ ...cmd, purpose: 'email.connect', issuer: issuers.EmailVerified });
      expect(request.binding).toEqual({ ...scope, ...connection, validUntil: state.stored!.validUntil });
      expect(request.expiresAt).toBe(state.now + 5000);
      for (const secret of [email, session, signIn]) expect(JSON.stringify(request)).not.toContain(secret);
    }
    expect(new Set(signed.map(x => x.nonce)).size).toBe(5);
    for (const cmd of [{ operation: 'confirm' }, { operation: 'confirm', challenge, code: '12345678' },
      { operation: 'offer', reference, issuer: address('2') }, { operation: 'send', purpose: 'name.register' },
      { operation: 'send', reference }, { operation: 'send', rawDigest: hex() }]) {
      expect(await proof(connection, cmd)).toBeNull();
    }
    expect(signed).toHaveLength(5);
  });

  it('refuses expired or unverified custody proof, echoed credentials and revoked custody', async () => {
    const { call, proof, state } = fixture();
    const connection = await call('open', opening);
    const send = () => proof(connection, { operation: 'send' });
    state.custody = false;
    expect(await send()).toBeNull();
    state.custody = true;
    state.verify = false;
    expect(await send()).toBeNull();
    state.verify = true;
    for (const bad of ['', session, signIn]) { state.signer = bad; expect(await send()).toBeNull(); }
    state.signer = 'valid-proof';
    state.delay = 5000;
    expect(await send()).toBeNull();
  });

  it('binds name proofs to the authoritative settled operation, distinct issuer and quote digest', async () => {
    const { registered, state, signed, quote } = fixture();
    const command = { operation: 'registered', reference: operationId };
    expect(await registered(command)).toBeNull();
    state.settled = true;
    expect(await registered({ ...command, reference: hex('2') })).toBeNull();
    expect(await registered({ ...command, operationId: hex('2') })).toBeNull();
    expect(await registered(command)).toEqual({ proof: state.signer });
    expect(await registered({ operation: 'offer', reference })).toEqual({ proof: state.signer });
    expect(signed[0]!.binding).toMatchObject({ ...scope, operationId, request: operationId, name: quote.name, quoteDigest: quoteDigest(quote) });
    expect(signed[0]!.action).toEqual({ ...command, purpose: 'name.register', issuer: issuers.NameRegistered });
    expect(JSON.stringify(signed)).not.toContain('mailboxVersion');
  });

  it('proves an owned name from the recorded enrolment, with no quote, payment or mailbox', async () => {
    const held = { name: 'sample.me', quoteDigest: hex('6'), holder: reference, validUntil: 0 };
    const { registered, state, signed, intents, enrolments, call, config } = fixture(false, held);
    held.validUntil = state.now + 3_600_000;
    const enrol = { operation: 'enrol', reference: operationId };
    expect(await registered({ ...enrol, reference: hex('2') })).toBeNull();
    expect(await registered(enrol)).toEqual({ proof: state.signer });
    expect(await registered({ operation: 'registered', reference: operationId })).toEqual({ proof: state.signer });
    expect(await registered({ operation: 'offer', reference })).toEqual({ proof: state.signer });
    expect(signed.map(r => r.action.operation)).toEqual(['enrol', 'registered', 'offer']);
    for (const request of signed) {
      expect(request.binding).toEqual({ ...scope, operationId, request: operationId, name: held.name,
        quoteDigest: held.quoteDigest, holder: reference, validUntil: held.validUntil });
      expect(request.action).toMatchObject({ purpose: 'name.register', issuer: issuers.NameRegistered });
    }
    expect(intents.at(-1)).toMatchObject({ operation: 'proof', operationId });
    expect(enrolments.reads).toEqual([operationId, operationId, operationId]);
    expect(JSON.stringify(signed)).not.toContain('mailboxVersion');
    // Nothing recorded, a malformed record or a lapsed one refuses. The sponsored routes do not exist here.
    for (const record of [null, { ...held, name: 'Sample.me' }, { ...held, holder: operationId }, { ...held, extra: 1 },
        { ...held, validUntil: state.now }]) {
      enrolments.record = record as typeof held | null;
      expect(await registered(enrol)).toBeNull();
    }
    expect(await call('authorize', { session, scope, quote: {}, request: {} })).toBeNull();
    // One naming path per installation.
    expect(() => createFederatedHolderBinding({ ...config, naming: {} as NonNullable<FederatedHolderConfig['naming']> })).toThrow();
    expect(() => createFederatedHolderBinding({ ...config, issuers: { EmailVerified: issuers.EmailVerified } })).toThrow();
  });

  it('attests membership from the saved handle and the recomputed operation, beside the naming path', async () => {
    const held = { name: 'sample.me', quoteDigest: hex('6'), holder: reference, validUntil: 0 };
    const { config, state, signed, intents, enrolments } = fixture(false, held);
    held.validUntil = state.now + 3_600_000;
    const memberId = memberOperation(scope);
    expect(memberId).toBe(credentialDigestOf({ type: 'estate.member.v1', subject, estate: target.estate, origin: target.origin }));
    const membership = { record: { holder: 'h'.repeat(32), validUntil: state.now + 3_000_000 } as object | null, reads: [] as string[] };
    const member = { ...config, issuers: { ...issuers, EstateMember: issuers.NameRegistered },
      membership: { async read(owner: unknown, id: string) { expect(owner).toEqual(scope); membership.reads.push(id); return membership.record as never; } } };
    const service = createFederatedHolderBinding(member);
    const prove = async (command: object, at: object = scope) => {
      const r = await service.fetch(new Request('https://holder.internal/proof', { method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session, scope: { ...at, purpose: 'estate.member', operationId: memberId, ...command } }) }));
      return r.status === 200 ? r.json() : null;
    };
    const offerRef = 'b' + crypto.randomUUID().slice(1);
    expect(await prove({ operation: 'member', reference: memberId })).toEqual({ proof: state.signer });
    state.now += 1000;
    membership.record = { holder: 'h'.repeat(32), validUntil: state.now + 3_000_000 };
    expect(await prove({ operation: 'member', reference: memberId })).toEqual({ proof: state.signer });
    expect(await prove({ operation: 'offer', reference: offerRef })).toEqual({ proof: state.signer });
    expect(signed.map(r => r.action.operation)).toEqual(['member', 'member', 'offer']);
    for (const request of signed) {
      expect(Object.keys(request.binding).sort().join(' ')).toBe('audience estate holder operationId origin request subject validUntil');
      expect(request.binding).toMatchObject({ ...scope, operationId: memberId, request: memberId, holder: 'h'.repeat(32) });
      expect(request.action).toMatchObject({ purpose: 'estate.member', issuer: issuers.NameRegistered });
    }
    // A second proof differs in its own validity and nonce, never in what the reservation is made of.
    expect(signed[1]!.binding).toEqual({ ...signed[0]!.binding, validUntil: signed[1]!.binding.validUntil });
    expect(signed[1]!.binding.validUntil).not.toBe(signed[0]!.binding.validUntil);
    expect(intents.at(-1)).toMatchObject({ operation: 'proof', operationId: memberId });
    expect(membership.reads).toEqual([memberId, memberId, memberId]);
    expect(enrolments.reads).toEqual([]);
    // Another operation, estate, origin, audience or subject. A name operation. A handle of another type.
    for (const [command, at] of [
      [{ operation: 'member', reference: memberId, operationId }, scope],
      [{ operation: 'member', reference: operationId, operationId }, scope],
      [{ operation: 'member', reference: memberId }, { ...scope, estate: 'second' }],
      [{ operation: 'member', reference: memberId }, { ...scope, origin: 'https://second.example.invalid' }],
      [{ operation: 'member', reference: memberId }, { ...scope, audience: address('7') }],
      [{ operation: 'member', reference: memberId }, { ...scope, subject: account('5') }],
      [{ operation: 'registered', reference: memberId }, scope],
      [{ operation: 'enrol', reference: memberId }, scope],
      [{ operation: 'offer', reference: memberId }, scope],
      [{ operation: 'offer', reference: 'a' + crypto.randomUUID().slice(1) }, scope],
      [{ operation: 'member', reference: memberId, name: 'sample.me' }, scope],
    ] as const) expect(await prove(command, at)).toBeNull();
    // No handle, a malformed one, or one equal to the operation.
    for (const record of [null, { holder: memberId, validUntil: state.now + 1000 }, { holder: 'h'.repeat(32) },
        { holder: 'h'.repeat(32), validUntil: state.now + 1000, name: 'sample.me' }, { holder: 'h'.repeat(32), validUntil: state.now }]) {
      membership.record = record;
      expect(await prove({ operation: 'member', reference: memberId })).toBeNull();
    }
    expect(signed).toHaveLength(3);
    // The name path is unchanged, and a name command never reads the membership.
    const name = await service.fetch(new Request('https://holder.internal/proof', { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session, scope: { ...scope, purpose: 'name.register', operationId, operation: 'registered', reference: operationId } }) }));
    expect(name.status).toBe(200);
    expect(signed.at(-1)!.binding).toMatchObject({ name: held.name, quoteDigest: held.quoteDigest });
    expect(membership.reads).toHaveLength(8);
    // Membership is the naming issuer's second type or it is not installed.
    expect(() => createFederatedHolderBinding({ ...member, issuers: { ...issuers, EstateMember: address('b') } })).toThrow();
    expect(() => createFederatedHolderBinding({ ...member, issuers: { ...issuers, EstateMember: issuers.EmailVerified } })).toThrow();
    expect(() => createFederatedHolderBinding({ ...member, membership: undefined })).toThrow();
    expect(() => createFederatedHolderBinding({ ...config, membership: member.membership })).toThrow();
    // Not installed: a member command is refused before any signature.
    const { call } = fixture(false, held);
    expect(await call('proof', { session, scope: { ...scope, purpose: 'estate.member', operationId: memberId, operation: 'member', reference: memberId } })).toBeNull();
  });

  it('refuses to enrol through the sponsored path', async () => {
    const { registered, state } = fixture();
    state.settled = true;
    expect(await registered({ operation: 'enrol', reference: operationId })).toBeNull();
  });

  it('checks exact cost, authority and consent on every protected presentation before the private credential read', async () => {
    const { call, state, naming, quote, authorize, present } = fixture();
    expect(await call('authorize', authorize)).toEqual({ authorized: true });
    state.recognized = false;
    expect(await call('present', present)).toBeNull();
    state.recognized = true;
    state.consent = false;
    expect(await call('present', present)).toBeNull();
    state.consent = true;
    for (const changed of [{ request: { ...predicate, retention: 'one_day' } }, { request: { ...predicate, claim: 'email' } },
      { quote: { ...quote, payer: account('f') } }, { quote: { ...quote, price: '11' } }, { plan: {} },
      { offer: { ...offer, type: 'NameRegistered' } }]) {
      expect(await call('present', { ...present, ...changed })).toBeNull();
    }
    expect(naming.verifyHeld).not.toHaveBeenCalled();
    state.held = false;
    expect(await call('present', present)).toBeNull();
    expect(naming.present).not.toHaveBeenCalled();
    state.held = true;
    expect(await call('present', present)).toEqual({ proof: reference });
    expect(naming.present).toHaveBeenCalledWith(expect.objectContaining({ scope, quote, request: predicate, offer, expiresAt: state.now + 5000 }));
    naming.present.mockResolvedValueOnce(offer.credential);
    expect(await call('present', present)).toBeNull();
    state.now = quote.expiresAt;
    expect(await call('authorize', authorize)).toBeNull();
  });

  it('approves a matching estate payment through the real Home call and forwards only its private reference', async () => {
    const { service, approve, badgePorts, state } = fixture();
    expect(await approveEstateBadge({ FEDERATED_HOLDER: service }, identity, session, approve)).toEqual({ presentationRef: reference });
    expect(badgePorts.approve).toHaveBeenCalledWith(expect.objectContaining({ scope, challenge: approve.challenge, expiresAt: state.now + 5000 }));
  });

  it('refuses tampered EIP-712 terms, mismatched issuer policy, wrong verifier, missing consent, replay windows and swapped receipts', async () => {
    const { call, state, approve, badge, badgePorts } = fixture();
    for (const changed of [{ expiry: badge.expiry + 1 }, { expiry: 0 }, { subject: account('e') }, { audience: account('f') },
      { policy: { ...policy, rootDigest: hex('e') } }, { requestDigest: hex('c') }, { nonce: hex('e') },
      { credits: address('a') }, { payment: { ...badge.payment, amount: '11' } }, { payment: { ...badge.payment, service: address('e') } },
      { payment: { ...badge.payment, person: address('1') } }, { memo: 'extra' }]) {
      expect(await call('approve-badge', { ...approve, challenge: { ...badge, ...changed } })).toBeNull();
    }
    expect(await call('approve-badge', { ...approve, consent: false })).toBeNull();
    state.recognized = false;
    expect(await call('approve-badge', approve)).toBeNull();
    expect(badgePorts.approve).not.toHaveBeenCalled();
    state.recognized = true;
    state.challengeOk = false;
    expect(await call('approve-badge', approve)).toBeNull();
    state.now = badge.expiry * 1000;
    expect(await call('approve-badge', approve)).toBeNull();
    expect(badgePorts.approve).toHaveBeenCalledTimes(1);
  });
});
