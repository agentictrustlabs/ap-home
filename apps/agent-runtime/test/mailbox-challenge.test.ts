// Spec 465 §6.3 rule 2 (H4): the mailbox challenge and its receipt.
import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAILBOX_RECEIPT_TYP, b64urlDecode, b64urlEncode, mailboxReceiptSigningInput, memoryMailboxReceiptLedger,
  verifyMailboxReceipt, type MailboxChallengeReceiptV1, type MailboxReceiptKey,
} from '@ap-home/shared/mailbox-receipt';
import {
  createMailboxChallenge, mailboxAddressCommitment, mailboxAddressMatches, memoryMailboxChallengeStorage,
  webCryptoMailboxSigner, type MailboxChallenge, type MailboxReceiptSigner,
} from '../src/evidence/mailbox-challenge';
import {
  MailboxChallengeDO, MailboxReceiptLedgerDO, durableMailboxReceiptLedger, mailboxSigner, objectReceiptLedger,
  type MailboxChallengeEnv,
} from '../src/evidence/mailbox-challenge-do';
import Entrypoint from '../src/evidence/mailbox-challenge-worker';

const ESTATE = 'test-estate';
const ORIGIN = 'https://home.example.test';
const AUDIENCE = 'urn:example:estate-issuer';
const AGENT = 'eip155:34348:0x' + 'ab'.repeat(20);
const OTHER_AGENT = 'eip155:34348:0x' + 'cd'.repeat(20);
const ADDRESS = 'person@example.test';
const commitmentKey = new Uint8Array(32).fill(7);

async function keyPair() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { pair, privateJwk, publicKey: { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y! } as MailboxReceiptKey };
}

interface Bench {
  challenge: MailboxChallenge; publicKey: MailboxReceiptKey; signer: MailboxReceiptSigner;
  storage: ReturnType<typeof memoryMailboxChallengeStorage>;
  sent: Array<{ to: string; code: string; expiresInSeconds: number }>;
  clock: { now: number }; mail: { fail: boolean };
}

async function bench(over: { signer?: MailboxReceiptSigner } = {}): Promise<Bench> {
  const { pair, publicKey } = await keyPair();
  const storage = memoryMailboxChallengeStorage();
  const sent: Bench['sent'] = [];
  const clock = { now: 1_800_000_000 };
  const mail = { fail: false };
  const signer = over.signer ?? webCryptoMailboxSigner(pair.privateKey);
  const challenge = createMailboxChallenge({ estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, publicKey, commitmentKey }, {
    storage, now: () => clock.now, random: (n) => crypto.getRandomValues(new Uint8Array(n)),
    mail: { send: async (m) => { if (mail.fail) throw Error('provider down'); sent.push(m); } },
    signer,
  });
  return { challenge, publicKey, signer, storage, sent, clock, mail };
}

const wrong = (code: string) => (code === '000000' ? '000001' : '000000');
const expectation = (b: Bench, over: Record<string, unknown> = {}) =>
  ({ key: b.publicKey, estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, agent: AGENT, now: b.clock.now, ...over });

async function receiptOf(b: Bench, agent: string = AGENT): Promise<string> {
  await b.challenge.start({ address: ADDRESS, audience: AUDIENCE });
  const r = await b.challenge.check({ address: ADDRESS, code: b.sent.at(-1)!.code, agent, audience: AUDIENCE });
  if (!r.ok || !r.receipt) throw Error('no receipt');
  return r.receipt;
}

describe('mailbox challenge', () => {
  let b: Bench;
  beforeEach(async () => { b = await bench(); });

  it('start mails a six-digit code and reveals nothing about it', async () => {
    const r = await b.challenge.start({ address: `  ${ADDRESS.toUpperCase()} `, audience: AUDIENCE });
    expect(r).toEqual({ ok: true, expiresAt: b.clock.now + 300 });
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]!.to).toBe(ADDRESS);
    expect(b.sent[0]!.code).toMatch(/^\d{6}$/);
    expect(JSON.stringify(r)).not.toContain(b.sent[0]!.code);
  });

  it('stores only a keyed digest: neither the code nor the address is in storage', async () => {
    await b.challenge.start({ address: ADDRESS, audience: AUDIENCE });
    const key = await mailboxAddressCommitment(commitmentKey, ESTATE, ADDRESS);
    const record = await b.storage.get(key);
    expect(record).toMatchObject({ tries: 0, expiresAt: b.clock.now + 300 });
    const stored = JSON.stringify({ key, record });
    expect(stored).not.toContain(b.sent[0]!.code);
    expect(stored).not.toContain(ADDRESS);
    expect(Object.keys(record!).sort()).toEqual(['digest', 'expiresAt', 'salt', 'tries']);
  });

  it('refuses an invalid address and an audience that is not the pinned one', async () => {
    expect(await b.challenge.start({ address: 'not-an-address', audience: AUDIENCE })).toEqual({ ok: false, reason: 'invalid_address' });
    expect(await b.challenge.start({ address: ADDRESS, audience: 'urn:example:other' })).toEqual({ ok: false, reason: 'audience_mismatch' });
    expect(b.sent).toHaveLength(0);
    await b.challenge.start({ address: ADDRESS, audience: AUDIENCE });
    expect(await b.challenge.check({ address: ADDRESS, code: b.sent[0]!.code, agent: AGENT, audience: 'urn:example:other' }))
      .toEqual({ ok: false, reason: 'audience_mismatch' });
    expect(await b.challenge.check({ address: ADDRESS, code: b.sent[0]!.code, agent: '0xnot-an-agent', audience: AUDIENCE }))
      .toEqual({ ok: false, reason: 'invalid_agent' });
  });

  it('a mail failure leaves no challenge behind', async () => {
    b.mail.fail = true;
    expect(await b.challenge.start({ address: ADDRESS, audience: AUDIENCE })).toEqual({ ok: false, reason: 'mail_unavailable' });
    expect(b.storage.size()).toBe(0);
  });

  it('a wrong code is refused and the right one still works afterwards', async () => {
    await b.challenge.start({ address: ADDRESS, audience: AUDIENCE });
    const code = b.sent[0]!.code;
    expect(await b.challenge.check({ address: ADDRESS, code: wrong(code), agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'wrong_code' });
    const r = await b.challenge.check({ address: ADDRESS, code, agent: AGENT, audience: AUDIENCE });
    expect(r.ok).toBe(true);
  });

  it('allows at most 5 tries: the fifth wrong code ends the challenge and the right code is then refused', async () => {
    await b.challenge.start({ address: ADDRESS, audience: AUDIENCE });
    const code = b.sent[0]!.code;
    const reasons: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await b.challenge.check({ address: ADDRESS, code: wrong(code), agent: AGENT, audience: AUDIENCE });
      reasons.push(r.ok ? 'ok' : r.reason);
    }
    expect(reasons).toEqual(['wrong_code', 'wrong_code', 'wrong_code', 'wrong_code', 'too_many_tries']);
    expect(await b.challenge.check({ address: ADDRESS, code, agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'no_challenge' });
  });

  it('the code expires at 300 seconds', async () => {
    await b.challenge.start({ address: ADDRESS, audience: AUDIENCE });
    const code = b.sent[0]!.code;
    b.clock.now += 299;
    const late = await bench();
    await late.challenge.start({ address: ADDRESS, audience: AUDIENCE });
    late.clock.now += 300;
    expect(await late.challenge.check({ address: ADDRESS, code: late.sent[0]!.code, agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'expired' });
    expect(late.storage.size()).toBe(0);
    expect((await b.challenge.check({ address: ADDRESS, code, agent: AGENT, audience: AUDIENCE })).ok).toBe(true);
  });

  it('a code is single use: replaying it is refused', async () => {
    await b.challenge.start({ address: ADDRESS, audience: AUDIENCE });
    const code = b.sent[0]!.code;
    expect((await b.challenge.check({ address: ADDRESS, code, agent: AGENT, audience: AUDIENCE })).ok).toBe(true);
    expect(await b.challenge.check({ address: ADDRESS, code, agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'no_challenge' });
  });

  it('starting again replaces the code and resets the tries', async () => {
    await b.challenge.start({ address: ADDRESS, audience: AUDIENCE });
    const first = b.sent[0]!.code;
    await b.challenge.check({ address: ADDRESS, code: wrong(first), agent: AGENT, audience: AUDIENCE });
    let second = first;
    while (second === first) { await b.challenge.start({ address: ADDRESS, audience: AUDIENCE }); second = b.sent.at(-1)!.code; }
    const key = await mailboxAddressCommitment(commitmentKey, ESTATE, ADDRESS);
    expect((await b.storage.get(key))!.tries).toBe(0);
    expect(await b.challenge.check({ address: ADDRESS, code: first, agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'wrong_code' });
    expect((await b.challenge.check({ address: ADDRESS, code: second, agent: AGENT, audience: AUDIENCE })).ok).toBe(true);
  });

  /** A first-time person: the code is right and there is no agent yet. */
  async function confirmed(bn: Bench = b) {
    await bn.challenge.start({ address: ADDRESS, audience: AUDIENCE });
    const r = await bn.challenge.check({ address: ADDRESS, code: bn.sent.at(-1)!.code, agent: null, audience: AUDIENCE });
    if (!r.ok || r.receipt !== null) throw Error('not confirmed');
    return r;
  }
  const bindWith = (confirmation: string, over: Record<string, string> = {}, bn: Bench = b) =>
    bn.challenge.bind({ address: ADDRESS, confirmation, agent: AGENT, audience: AUDIENCE, ...over });

  it('a correct code with no agent spends the code, signs nothing, and keeps only a confirmation', async () => {
    const r = await confirmed();
    expect(r).toEqual({ ok: true, receipt: null, confirmation: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), checkedAt: b.clock.now });
    const key = await mailboxAddressCommitment(commitmentKey, ESTATE, ADDRESS);
    expect(await b.storage.get(key)).toBeNull(); // the code is spent
    const kept = await b.storage.get(`confirmed:${key}`);
    expect(Object.keys(kept!).sort()).toEqual(['audience', 'checkedAt', 'commitment', 'handleDigest']);
    expect(kept).toMatchObject({ commitment: key, audience: AUDIENCE, checkedAt: b.clock.now });
    const stored = JSON.stringify(kept);
    expect(stored).not.toContain(r.confirmation);
    expect(stored).not.toContain(ADDRESS);
    expect(await b.challenge.check({ address: ADDRESS, code: b.sent[0]!.code, agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'no_challenge' });
  });

  it('bind signs the receipt for the agent with the ORIGINAL check time: the window is not extended', async () => {
    const r = await confirmed();
    const checkedAt = b.clock.now;
    b.clock.now += 120;
    const bound = await bindWith(r.confirmation);
    if (!bound.ok) throw Error(bound.reason);
    const v = await verifyMailboxReceipt(bound.receipt, expectation(b));
    if (!v.ok) throw Error(v.reason);
    expect(v.receipt).toMatchObject({ agent: AGENT, checkedAt, exp: checkedAt + 300, audience: AUDIENCE });
    expect(v.receipt.addressCommitment).toBe(await mailboxAddressCommitment(commitmentKey, ESTATE, ADDRESS));
    expect((await verifyMailboxReceipt(bound.receipt, expectation(b, { now: checkedAt + 300 }))).ok).toBe(false);
    expect(b.storage.size()).toBe(0);
  });

  it('bind works exactly once', async () => {
    const r = await confirmed();
    expect((await bindWith(r.confirmation)).ok).toBe(true);
    expect(await bindWith(r.confirmation)).toEqual({ ok: false, reason: 'no_confirmation' });
    expect(await bindWith(r.confirmation, { agent: OTHER_AGENT })).toEqual({ ok: false, reason: 'no_confirmation' });
  });

  it('bind refuses a wrong handle and leaves the confirmation for the right one', async () => {
    const r = await confirmed();
    expect(await bindWith('A'.repeat(22))).toEqual({ ok: false, reason: 'wrong_confirmation' });
    expect(await bindWith('')).toEqual({ ok: false, reason: 'wrong_confirmation' });
    expect((await bindWith(r.confirmation)).ok).toBe(true);
  });

  it('bind refuses another audience, another address, an invalid agent, and a bind with nothing confirmed', async () => {
    const r = await confirmed();
    expect(await bindWith(r.confirmation, { audience: 'urn:example:other' })).toEqual({ ok: false, reason: 'audience_mismatch' });
    expect(await bindWith(r.confirmation, { address: 'someone-else@example.test' })).toEqual({ ok: false, reason: 'no_confirmation' });
    expect(await bindWith(r.confirmation, { address: 'not-an-address' })).toEqual({ ok: false, reason: 'invalid_address' });
    expect(await bindWith(r.confirmation, { agent: '0xnot-an-agent' })).toEqual({ ok: false, reason: 'invalid_agent' });
    expect((await bindWith(r.confirmation)).ok).toBe(true);
    const fresh = await bench();
    expect(await bindWith('A'.repeat(22), {}, fresh)).toEqual({ ok: false, reason: 'no_confirmation' });
  });

  it('a late bind is refused: at checkedAt + 300 the confirmation is over', async () => {
    const r = await confirmed();
    b.clock.now += 299;
    const other = await bench();
    const late = await confirmed(other);
    other.clock.now += 300;
    expect(await bindWith(late.confirmation, {}, other)).toEqual({ ok: false, reason: 'expired' });
    expect(other.storage.size()).toBe(0);
    expect(await bindWith(late.confirmation, {}, other)).toEqual({ ok: false, reason: 'no_confirmation' });
    expect((await bindWith(r.confirmation)).ok).toBe(true);
  });

  it('a second confirmation replaces the first, and a failed signer still spends the confirmation', async () => {
    const first = await confirmed();
    const second = await confirmed();
    expect(await bindWith(first.confirmation)).toEqual({ ok: false, reason: 'wrong_confirmation' });
    expect((await bindWith(second.confirmation)).ok).toBe(true);
    const down = await bench({ signer: { sign: async () => { throw Error('down'); } } });
    const r = await confirmed(down);
    expect(await bindWith(r.confirmation, {}, down)).toEqual({ ok: false, reason: 'signer_unavailable' });
    expect(await bindWith(r.confirmation, {}, down)).toEqual({ ok: false, reason: 'no_confirmation' });
  });

  it('the receipt verifies and carries exactly the agreed fields', async () => {
    const jws = await receiptOf(b, AGENT.toUpperCase().replace('EIP155', 'eip155').replace('0X', '0x'));
    const v = await verifyMailboxReceipt(jws, expectation(b));
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(Object.keys(v.receipt).sort()).toEqual(['addressCommitment', 'agent', 'audience', 'checkedAt', 'estate', 'exp', 'jti', 'origin', 'ruleId', 'type']);
    expect(v.receipt).toMatchObject({
      type: 'MailboxChallengeReceiptV1', estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, agent: AGENT,
      ruleId: 'mailbox-challenge-v1', checkedAt: b.clock.now, exp: b.clock.now + 300,
      addressCommitment: await mailboxAddressCommitment(commitmentKey, ESTATE, ADDRESS),
    });
    expect(JSON.parse(new TextDecoder().decode(b64urlDecode(jws.split('.')[0]!)))).toEqual({ alg: 'ES256', typ: MAILBOX_RECEIPT_TYP });
    expect(jws).not.toContain(ADDRESS);
    expect(new TextDecoder().decode(b64urlDecode(jws.split('.')[1]!))).not.toContain('person@');
  });

  it('the commitment answers for its own address only, and only with the key', async () => {
    const v = await verifyMailboxReceipt(await receiptOf(b), expectation(b));
    if (!v.ok) throw Error('receipt refused');
    expect(await mailboxAddressMatches(commitmentKey, v.receipt, ` ${ADDRESS.toUpperCase()}`)).toBe(true);
    expect(await mailboxAddressMatches(commitmentKey, v.receipt, 'someone-else@example.test')).toBe(false);
    expect(await mailboxAddressMatches(new Uint8Array(32).fill(8), v.receipt, ADDRESS)).toBe(false);
    const plain = b64urlEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ADDRESS))));
    expect(v.receipt.addressCommitment).not.toBe(plain);
  });

  it('a receipt for another agent, audience, estate or origin is refused', async () => {
    const jws = await receiptOf(b);
    expect(await verifyMailboxReceipt(jws, expectation(b, { agent: OTHER_AGENT }))).toEqual({ ok: false, reason: 'agent' });
    expect(await verifyMailboxReceipt(jws, expectation(b, { audience: 'urn:example:other' }))).toEqual({ ok: false, reason: 'audience' });
    expect(await verifyMailboxReceipt(jws, expectation(b, { estate: 'other-estate' }))).toEqual({ ok: false, reason: 'estate' });
    expect(await verifyMailboxReceipt(jws, expectation(b, { origin: 'https://other.example.test' }))).toEqual({ ok: false, reason: 'origin' });
  });

  it('an expired receipt is refused, and one dated ahead of the reader is refused', async () => {
    const jws = await receiptOf(b);
    expect((await verifyMailboxReceipt(jws, expectation(b, { now: b.clock.now + 299 }))).ok).toBe(true);
    expect(await verifyMailboxReceipt(jws, expectation(b, { now: b.clock.now + 300 }))).toEqual({ ok: false, reason: 'expired' });
    expect(await verifyMailboxReceipt(jws, expectation(b, { now: b.clock.now - 6 }))).toEqual({ ok: false, reason: 'not_yet_valid' });
    await expect(verifyMailboxReceipt(jws, expectation(b, { now: b.clock.now * 1000 }))).rejects.toThrow('unix seconds');
  });

  it('a tampered receipt is refused', async () => {
    const jws = await receiptOf(b);
    const [h, p, s] = jws.split('.') as [string, string, string];
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(p))) as MailboxChallengeReceiptV1;
    const enc = (v: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(v)));
    expect(await verifyMailboxReceipt(`${h}.${enc({ ...payload, agent: OTHER_AGENT })}.${s}`, expectation(b, { agent: OTHER_AGENT })))
      .toEqual({ ok: false, reason: 'signature' });
    const sig = b64urlDecode(s); sig[10] = sig[10]! ^ 1;
    expect(await verifyMailboxReceipt(`${h}.${p}.${b64urlEncode(sig)}`, expectation(b))).toEqual({ ok: false, reason: 'signature' });
    expect(await verifyMailboxReceipt(`${h}.${p}`, expectation(b))).toEqual({ ok: false, reason: 'malformed' });
    const other = await keyPair();
    expect(await verifyMailboxReceipt(jws, expectation(b, { key: other.publicKey }))).toEqual({ ok: false, reason: 'signature' });
  });

  it('the verifier takes no key from the token: a kid or jwk header, another alg, or an extra field refuses it', async () => {
    const jws = await receiptOf(b);
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(jws.split('.')[1]!))) as MailboxChallengeReceiptV1;
    const enc = (v: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(v)));
    const resign = async (header: unknown, body: unknown) => {
      const input = `${enc(header)}.${enc(body)}`;
      return `${input}.${b64urlEncode(await b.signer.sign(new TextEncoder().encode(input)))}`;
    };
    const good = { alg: 'ES256', typ: MAILBOX_RECEIPT_TYP };
    expect((await verifyMailboxReceipt(await resign(good, payload), expectation(b))).ok).toBe(true);
    expect(await verifyMailboxReceipt(await resign({ ...good, kid: 'any' }, payload), expectation(b))).toEqual({ ok: false, reason: 'header' });
    expect(await verifyMailboxReceipt(await resign({ ...good, jwk: b.publicKey }, payload), expectation(b))).toEqual({ ok: false, reason: 'header' });
    expect(await verifyMailboxReceipt(await resign({ alg: 'none', typ: MAILBOX_RECEIPT_TYP }, payload), expectation(b))).toEqual({ ok: false, reason: 'header' });
    expect(await verifyMailboxReceipt(await resign(good, { ...payload, extra: 1 }), expectation(b))).toEqual({ ok: false, reason: 'fields' });
    expect(await verifyMailboxReceipt(await resign(good, { ...payload, exp: payload.exp + 600 }), expectation(b))).toEqual({ ok: false, reason: 'fields' });
    expect(await verifyMailboxReceipt(await resign(good, { ...payload, ruleId: 'custody-now-v1' }), expectation(b))).toEqual({ ok: false, reason: 'fields' });
    expect(mailboxReceiptSigningInput(payload)).toBe(jws.split('.').slice(0, 2).join('.'));
  });

  it('a signer holding another key yields no receipt, and the code is still spent', async () => {
    const stranger = await keyPair();
    const bad = await bench({ signer: webCryptoMailboxSigner(stranger.pair.privateKey) });
    await bad.challenge.start({ address: ADDRESS, audience: AUDIENCE });
    const code = bad.sent[0]!.code;
    expect(await bad.challenge.check({ address: ADDRESS, code, agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'signer_unavailable' });
    expect(await bad.challenge.check({ address: ADDRESS, code, agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'no_challenge' });
    const down = await bench({ signer: { sign: async () => { throw Error('down'); } } });
    await down.challenge.start({ address: ADDRESS, audience: AUDIENCE });
    expect(await down.challenge.check({ address: ADDRESS, code: down.sent[0]!.code, agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'signer_unavailable' });
  });

  it('refuses a configuration with a short commitment key or a private key as the pin', async () => {
    const { publicKey, privateJwk } = await keyPair();
    const ports = { storage: memoryMailboxChallengeStorage(), now: () => 1, random: (n: number) => new Uint8Array(n), mail: { send: async () => {} }, signer: { sign: async () => new Uint8Array(64) } };
    const config = { estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, publicKey, commitmentKey };
    expect(() => createMailboxChallenge({ ...config, commitmentKey: new Uint8Array(16) }, ports)).toThrow('32 bytes');
    expect(() => createMailboxChallenge({ ...config, publicKey: privateJwk as never }, ports)).toThrow('public key');
    expect(() => createMailboxChallenge({ ...config, origin: 'http://home.example.test' }, ports)).toThrow('https');
  });
});

describe('single-use receipt ledger', () => {
  it('the in-memory double spends a receipt once per scope and forgets it after its end', async () => {
    const clock = { now: 1000 };
    const ledger = memoryMailboxReceiptLedger(() => clock.now);
    const entry = { jti: 'a'.repeat(22), exp: 1300 };
    expect(await ledger.consume({ ...entry, scope: 'urn:example:member' })).toBe(true);
    expect(await ledger.consume({ ...entry, scope: 'urn:example:member' })).toBe(false);
    expect(await ledger.consume({ ...entry, scope: 'urn:example:email' })).toBe(true);
    clock.now = 1300;
    expect(await ledger.consume({ ...entry, scope: 'urn:example:phone' })).toBe(false);
  });

  it('the durable ledger does the same over object storage', async () => {
    const storage = objectStorage();
    const ledger = objectReceiptLedger(storage, () => 1000);
    expect(await ledger.consume({ scope: 'urn:example:member', exp: 1300 })).toBe(true);
    expect(await ledger.consume({ scope: 'urn:example:member', exp: 1300 })).toBe(false);
    expect(await ledger.consume({ scope: 'urn:example:email', exp: 1300 })).toBe(true);
    expect(await ledger.consume({ scope: 'urn:example:late', exp: 1000 })).toBe(false);
    expect(await ledger.consume({ scope: 'bad scope', exp: 1300 })).toBe(false);
    expect(storage.alarm).toBe(1_360_000);
  });
});

function objectStorage() {
  const m = new Map<string, unknown>();
  const s = {
    alarm: null as number | null,
    get: async <T>(k: string) => m.get(k) as T | undefined,
    put: async (k: string, v: unknown) => void m.set(k, structuredClone(v)),
    delete: async (k: string) => m.delete(k),
    deleteAll: async () => m.clear(),
    setAlarm: async (at: number) => { s.alarm = at; },
    m,
  };
  return s;
}

/** A namespace of objects built the way the runtime builds them: one instance and one storage per name. */
function namespace<T>(make: (ctx: unknown) => T) {
  const objects = new Map<string, { object: T; storage: ReturnType<typeof objectStorage> }>();
  return {
    objects,
    idFromName: (name: string) => name,
    get(id: unknown) {
      const name = id as string;
      if (!objects.has(name)) { const storage = objectStorage(); objects.set(name, { storage, object: make({ storage }) }); }
      return objects.get(name)!.object;
    },
  };
}

describe('the private Worker over its objects', () => {
  async function worker(over: Partial<MailboxChallengeEnv> = {}) {
    const { privateJwk, publicKey } = await keyPair();
    const sent: Array<{ to: string; subject: string; text: string }> = [];
    const env = {
      SEND_EMAIL: { send: async (m: { to: string; subject: string; text: string }) => { sent.push(m); } },
      EMAIL_FROM: 'sign-in@example.test', MAIL_BRAND: 'Example Home',
      MAILBOX_ESTATE: ESTATE, MAILBOX_ORIGIN: ORIGIN, MAILBOX_AUDIENCE: AUDIENCE,
      MAILBOX_COMMITMENT_KEY: b64urlEncode(commitmentKey),
      MAILBOX_RECEIPT_JWK: JSON.stringify(publicKey),
      MAILBOX_RECEIPT_SIGNER: 'worker-key', MAILBOX_RECEIPT_PRIVATE_JWK: JSON.stringify(privateJwk),
      ...over,
    } as unknown as MailboxChallengeEnv;
    const challenges = namespace((ctx) => new MailboxChallengeDO(ctx as never, env));
    const receipts = namespace((ctx) => new MailboxReceiptLedgerDO(ctx as never, env));
    Object.assign(env, { MAILBOX_CHALLENGES: challenges, MAILBOX_RECEIPTS: receipts });
    const entry = new (Entrypoint as unknown as new () => Entrypoint)();
    (entry as unknown as { env: MailboxChallengeEnv }).env = env;
    const codeOf = () => /code is (\d{6})/.exec(sent.at(-1)!.text)![1]!;
    return { entry, env, sent, challenges, receipts, publicKey, codeOf };
  }

  it('one code yields a receipt signed by the Worker-held key; object names and storage never hold the address', async () => {
    const w = await worker();
    expect(await w.entry.start({ address: ADDRESS, audience: AUDIENCE })).toMatchObject({ ok: true });
    expect(w.sent[0]).toMatchObject({ to: ADDRESS, from: { email: 'sign-in@example.test', name: 'Example Home' } });
    expect(w.sent[0]!.text).toContain('5 minutes');
    const code = w.codeOf();
    const [[name, held]] = [...w.challenges.objects];
    expect(name).toBe(await mailboxAddressCommitment(commitmentKey, ESTATE, ADDRESS));
    const stored = JSON.stringify([...held!.storage.m]);
    expect(stored).not.toContain(code);
    expect(stored).not.toContain(ADDRESS);
    expect(held!.storage.alarm).toBeGreaterThan(Date.now());
    const r = await w.entry.check({ address: ADDRESS, code, agent: AGENT, audience: AUDIENCE });
    if (!r.ok || !r.receipt) throw Error('no receipt');
    const v = await verifyMailboxReceipt(r.receipt, { key: w.publicKey, estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, agent: AGENT, now: Math.floor(Date.now() / 1000) });
    expect(v.ok).toBe(true);
    expect(await w.entry.check({ address: ADDRESS, code, agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'no_challenge' });
    expect((await w.entry.fetch()).status).toBe(404);
  });

  it('issuance spends a receipt once per purpose, for its own agent and address only', async () => {
    const w = await worker();
    await w.entry.start({ address: ADDRESS, audience: AUDIENCE });
    const r = await w.entry.check({ address: ADDRESS, code: w.codeOf(), agent: AGENT, audience: AUDIENCE });
    if (!r.ok || !r.receipt) throw Error('no receipt');
    const receipt = r.receipt;
    const use = (over: Record<string, string> = {}) => w.entry.useReceipt({ receipt, agent: AGENT, address: ADDRESS, scope: 'urn:example:email', ...over });
    expect(await use({ agent: OTHER_AGENT })).toEqual({ ok: false, reason: 'agent' });
    expect(await use({ address: 'someone-else@example.test' })).toEqual({ ok: false, reason: 'address' });
    expect((await use()).ok).toBe(true);
    expect(await use()).toEqual({ ok: false, reason: 'spent' });
    expect((await use({ scope: 'urn:example:member' })).ok).toBe(true);
    expect(await use({ scope: 'urn:example:member' })).toEqual({ ok: false, reason: 'spent' });
    const ledger = durableMailboxReceiptLedger(w.env);
    expect(await ledger.consume({ scope: 'urn:example:email', jti: 'not a jti', exp: 9_999_999_999 })).toBe(false);
  });

  it('a first-time person: check with no agent keeps a confirmation in the object, and bind signs it once', async () => {
    const w = await worker();
    await w.entry.start({ address: ADDRESS, audience: AUDIENCE });
    const r = await w.entry.check({ address: ADDRESS, code: w.codeOf(), agent: null, audience: AUDIENCE });
    if (!r.ok || r.receipt !== null) throw Error('not confirmed');
    const [[, held]] = [...w.challenges.objects];
    expect([...held!.storage.m.keys()]).toEqual(['confirmed']);
    expect(JSON.stringify([...held!.storage.m])).not.toContain(r.confirmation);
    expect(held!.storage.alarm).toBe((r.checkedAt + 301) * 1000);
    expect(await w.entry.bind({ address: ADDRESS, confirmation: 'A'.repeat(22), agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'wrong_confirmation' });
    const bound = await w.entry.bind({ address: ADDRESS, confirmation: r.confirmation, agent: AGENT, audience: AUDIENCE });
    if (!bound.ok) throw Error(bound.reason);
    const v = await verifyMailboxReceipt(bound.receipt, { key: w.publicKey, estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, agent: AGENT, now: Math.floor(Date.now() / 1000) });
    expect(v.ok && v.receipt.checkedAt).toBe(r.checkedAt);
    expect(held!.storage.m.size).toBe(0);
    expect(await w.entry.bind({ address: ADDRESS, confirmation: r.confirmation, agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'no_confirmation' });
    expect(await w.entry.bind({ address: 'nope', confirmation: r.confirmation, agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'invalid_address' });
    expect((await w.entry.useReceipt({ receipt: bound.receipt, agent: AGENT, address: ADDRESS, scope: 'urn:example:email' })).ok).toBe(true);
  });

  it('there is no default signer, and the key-service signer needs its evidence side', async () => {
    const w = await worker();
    await expect(mailboxSigner({ ...w.env, MAILBOX_RECEIPT_SIGNER: '' })).rejects.toThrow('worker-key or key-service');
    await expect(mailboxSigner({ ...w.env, MAILBOX_RECEIPT_SIGNER: 'key-service' })).rejects.toThrow('not configured');
    await expect(mailboxSigner({ ...w.env, MAILBOX_RECEIPT_PRIVATE_JWK: w.env.MAILBOX_RECEIPT_JWK })).rejects.toThrow('private JWK');
    const unset = await worker({ MAILBOX_RECEIPT_SIGNER: 'none' });
    await unset.entry.start({ address: ADDRESS, audience: AUDIENCE });
    expect(await unset.entry.check({ address: ADDRESS, code: unset.codeOf(), agent: AGENT, audience: AUDIENCE })).toEqual({ ok: false, reason: 'signer_unavailable' });
  });
});
