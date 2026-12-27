/**
 * Spec 460 §0b′ — the estate's payment gate. The session, the email index and the chain are injected; the gate's own
 * logic (config, custody, the badge NOW, the exact request, `left` on chain, the one signature) is real.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { keccak256, namehash, recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CLAIM_TICKET_TYPES, claimTicketDomain, namehash as pkgNamehash, type ClaimTicketV1 } from '@agenticprimitives/agent-naming';
import { makeEstatePay, makeEstateServicesGet, type EstateChain, type EstatePayDeps } from './estate-pay';
import { PAYMENT_TYPES, encodeDeskRequest, kindHash, paymentDomain, paymentFromWire, type EstateOnChain, type PaymentWire } from '../../src/lib/estate-services';

const A = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}` as Address;
const PERSON = A(0x1111); const OTHER = A(0x9999);
const COIN = A(1); const CREDITS = A(2); const SERVICES = A(3); const DESK = A(4); const BRIDGE = A(5); const COMMONS_ME = A(6);
const TREASURY = A(0x7777);
// Placeholder test keys (no value anywhere).
const GATE_KEY = `0x${'42'.repeat(32)}` as Hex;
const NAMING_KEY = `0x${'43'.repeat(32)}` as Hex;
const gate = privateKeyToAccount(GATE_KEY).address;
const naming = privateKeyToAccount(NAMING_KEY);
const ZERO32 = `0x${'0'.repeat(64)}` as Hex;
const CHAIN = 34348;

const CONFIG = JSON.stringify({
  federation: { coin: { chainId: CHAIN, commonsChainId: CHAIN, coin: COIN, credits: CREDITS, services: SERVICES, desk: DESK, bridge: BRIDGE, commonsSubregistries: { me: COMMONS_ME } } },
  credits: { estateId: 'front-range-faith', estateName: 'Front Range Faith', treasury: TREASURY, dailyCap: '1000', rules: [{ id: 'email-verified', badge: 'email-verified', limit: '100', kinds: ['naming', 'ai-tokens', 'kms'] }] },
});
const baseEnv = { AUTH_CODES: { async get() { return null; }, async put() {} }, ESTATE_SERVICES_JSON: CONFIG, ESTATE_PAYMENT_GATE_PRIVATE_KEY: GATE_KEY, NAMING_GATE_PRIVATE_KEY: NAMING_KEY };

let session: { person: Address; custodies: boolean } | null;
let emails: Map<string, string>;
let onChain: EstateOnChain;
let leftUnits: bigint;
let listed: boolean;
const leftAsked: unknown[][] = [];
let funds: { allowance: bigint; balance: bigint } | null;
const fundsAsked: unknown[][] = [];
const chain: EstateChain = {
  estate: async () => onChain,
  left: async (...a) => { leftAsked.push(a); return leftUnits; },
  listed: async () => listed,
  funds: async (...a) => { fundsAsked.push(a); if (!funds) throw new Error('rpc down'); return funds; },
};
const deps: EstatePayDeps = {
  session: async () => session,
  emailAgent: async (_e, email) => emails.get(email) ?? null,
  commonsClaim: async () => ({ state: 'unused' }),
  commonsPrice: async ({ label }) => (label.length >= 8 ? 10_000000n : 40_000000n),
  demoPerson: (env, person) => (env as { DEMO_PERSONAS_ENABLED?: string }).DEMO_PERSONAS_ENABLED === 'true' && person === PERSON,
  chain: () => chain,
  now: () => new Date('2026-12-20T12:00:00Z'),
  nonce: () => `0x${'55'.repeat(32)}` as Hex,
};
const pay = makeEstatePay(deps);
const ask = async (body: Record<string, unknown>, env: Record<string, unknown> = baseEnv) => {
  const r = await pay({ request: new Request('https://home.test/connect/estate-pay', { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify(body) }), env });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

beforeEach(() => {
  session = { person: PERSON, custodies: true };
  emails = new Map([['me@example.org', PERSON], ['them@example.org', OTHER]]);
  onChain = { treasury: TREASURY, gate, dailyCap: 1000_000000n, spentToday: 0n, onlyKind: ZERO32 };
  funds = { allowance: 1000_000000n, balance: 1000_000000n }; fundsAsked.length = 0;
  leftUnits = 100_000000n;
  listed = true;
  leftAsked.length = 0;
});

describe('without config the feature does not exist (spec 460 §0d)', () => {
  it('refuses to pay, and says so, with no document', async () => {
    const r = await ask({ kind: 'kms', amount: '5', email: 'me@example.org' }, { ...baseEnv, ESTATE_SERVICES_JSON: undefined });
    expect(r.status).toBe(503);
    expect(r.body.error).toBe('not_configured');
    const g = await makeEstateServicesGet()({ request: new Request('https://home.test/connect/estate-services'), env: { ...baseEnv, ESTATE_SERVICES_JSON: undefined } });
    // Disabled — but the gate's public address is published, so the build can configure EstateCredits with it.
    const pub = await g.json();
    expect(pub.enabled).toBe(false);
    expect(pub.gate).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });
  it('refuses with no gate key, and a malformed document is an error, not absence', async () => {
    expect((await ask({ kind: 'kms', amount: '5', email: 'me@example.org' }, { ...baseEnv, ESTATE_PAYMENT_GATE_PRIVATE_KEY: '' })).body.error).toBe('not_configured');
    const bad = await ask({ kind: 'kms', amount: '5' }, { ...baseEnv, ESTATE_SERVICES_JSON: '{"federation":{}}' });
    expect(bad.status).toBe(503);
    expect(bad.body.error).toBe('config_invalid');
  });
  it('a configured Home tells the browser its gate address and rules, never a key', async () => {
    const g = await (await makeEstateServicesGet()({ request: new Request('https://home.test/x'), env: baseEnv })).json() as Record<string, unknown>;
    expect(g).toMatchObject({ enabled: true, gate });
    expect(JSON.stringify(g)).not.toContain('42'.repeat(32));
  });
  it('publishes the estate\'s application to the federation: naming gate, payment gate, treasury, name — addresses only', async () => {
    const g = await (await makeEstateServicesGet()({ request: new Request('https://home.test/x'), env: baseEnv })).json() as Record<string, unknown>;
    expect(g).toMatchObject({ gate, namingGate: naming.address, treasury: TREASURY, estateName: 'Front Range Faith' });
    expect(JSON.stringify(g)).not.toContain('43'.repeat(32));
    const none = await (await makeEstateServicesGet()({ request: new Request('https://home.test/x'), env: { ...baseEnv, NAMING_GATE_PRIVATE_KEY: '' } })).json() as Record<string, unknown>;
    expect(none.namingGate).toBeNull();
  });
});

describe('who is paying', () => {
  it('needs a signed-in session whose credential custodies the person', async () => {
    session = null;
    expect((await ask({ kind: 'kms', amount: '5', email: 'me@example.org' })).status).toBe(401);
    session = { person: PERSON, custodies: false };
    expect((await ask({ kind: 'kms', amount: '5', email: 'me@example.org' })).status).toBe(403);
  });
});

describe('the badge is required, and checked now', () => {
  it('a local email facet never sponsors a protected name via the legacy gate', async () => {
    for (const mode of ['true', 'invalid']) {
      const r = await ask({ kind: 'naming', preview: true, label: 'longlabel', tld: 'me',
        email: 'me@example.org', rule: 'email-verified' }, { ...baseEnv, FEDERATED_PROTECTED_NAMING: mode });
      expect(r.status).toBe(403);
      expect(r.body.error).toBe('protected_naming');
      expect(r.body.signature).toBeUndefined();
      expect(leftAsked).toEqual([]);
    }
  });
  it('no email named → badge_required (need: email)', async () => {
    const r = await ask({ kind: 'kms', amount: '5' });
    expect(r.status).toBe(402);
    expect(r.body).toMatchObject({ error: 'badge_required', badge: 'email-verified', need: 'email' });
  });
  it('an email verified by someone else, or by nobody → badge_required (need: verify); nothing signed', async () => {
    for (const email of ['them@example.org', 'nobody@example.org']) {
      const r = await ask({ kind: 'kms', amount: '5', email });
      expect(r.status).toBe(402);
      expect(r.body).toMatchObject({ error: 'badge_required', need: 'verify' });
      expect(r.body.signature).toBeUndefined();
    }
  });
  it('an email removed since (the index no longer names the person) no longer counts', async () => {
    expect((await ask({ kind: 'kms', amount: '5', email: 'me@example.org' })).status).toBe(200);
    emails.delete('me@example.org');
    expect((await ask({ kind: 'kms', amount: '5', email: 'me@example.org' })).status).toBe(402);
  });
});

describe('the demo-person badge: a development Home’s demo people only', () => {
  const DEMO = JSON.stringify({ ...JSON.parse(CONFIG), credits: { ...JSON.parse(CONFIG).credits, rules: [{ id: 'demo', badge: 'demo-person', limit: '20', kinds: ['naming', 'kms'] }] } });
  it('pays for a demo person, with no email, only while the Home runs demo people', async () => {
    const on = await ask({ kind: 'kms', amount: '5' }, { ...baseEnv, ESTATE_SERVICES_JSON: DEMO, DEMO_PERSONAS_ENABLED: 'true' });
    expect(on.status).toBe(200);
    expect(on.body.badge).toBe('demo-person');
    const off = await ask({ kind: 'kms', amount: '5' }, { ...baseEnv, ESTATE_SERVICES_JSON: DEMO });
    expect(off.status).toBe(402);
    expect(off.body).toMatchObject({ error: 'badge_required', badge: 'demo-person', need: 'demo' });
  });
  it('refuses a person who is not one of its demo people', async () => {
    session = { person: OTHER, custodies: true };
    const r = await ask({ kind: 'kms', amount: '5' }, { ...baseEnv, ESTATE_SERVICES_JSON: DEMO, DEMO_PERSONAS_ENABLED: 'true' });
    expect(r.status).toBe(402);
    expect(r.body.need).toBe('demo');
  });
});

describe('the member badge: anyone signed in, however they connected', () => {
  const MEMBER = JSON.stringify({ ...JSON.parse(CONFIG), credits: { ...JSON.parse(CONFIG).credits, rules: [{ id: 'member', badge: 'member', limit: '20', kinds: ['naming', 'kms'] }] } });
  it('pays with no email and no demo roster, for a session that custodies the person', async () => {
    const r = await ask({ kind: 'kms', amount: '5' }, { ...baseEnv, ESTATE_SERVICES_JSON: MEMBER });
    expect(r.status).toBe(200);
    expect(r.body.badge).toBe('member');
    expect((r.body.badgeCredential as { name: string }).name).toBe('Member');
  });
  it('still refuses a session whose credential does not custody the person', async () => {
    session = { person: OTHER, custodies: false };
    const r = await ask({ kind: 'kms', amount: '5' }, { ...baseEnv, ESTATE_SERVICES_JSON: MEMBER });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('not_yours');
  });
});

describe('the limit is the chain’s `left`', () => {
  it('asks `left` for this estate, rule, person and the rule’s limit', async () => {
    await ask({ kind: 'ai-tokens', amount: '5', email: 'me@example.org', preview: true });
    const [credits, estate, rule, person, limit] = leftAsked[0]!;
    expect(credits).toBe(CREDITS);
    expect(estate).toBe(keccak256(new TextEncoder().encode('front-range-faith')));
    expect(rule).toBe(keccak256(new TextEncoder().encode('email-verified')));
    expect(person).toBe(PERSON);
    expect(limit).toBe(100_000000n);
  });
  it('more than is left → over_limit with what is left; a preview within it says what is left and signs nothing', async () => {
    leftUnits = 3_000000n;
    const over = await ask({ kind: 'kms', amount: '5', email: 'me@example.org' });
    expect(over.status).toBe(402);
    expect(over.body).toMatchObject({ error: 'over_limit', left: '3000000' });
    const p = await ask({ kind: 'kms', amount: '2', email: 'me@example.org', preview: true });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ ok: true, preview: true, left: '3000000', amount: '2000000' });
    expect(p.body.signature).toBeUndefined();
  });
  describe('the treasury can pay it now (its allowance to EstateCredits and its balance)', () => {
    const SENTENCE = 'Front Range Faith has used up what it set aside for names. Ask the estate’s operator to top it up, then try again.';
    const preview = () => ask({ kind: 'naming', preview: true, label: 'longenough', tld: 'me', email: 'me@example.org' });
    it('enough: covers, reads the treasury the chain names, and shows the smaller of the rule’s remainder and what it can pay', async () => {
      leftUnits = 100_000000n; funds = { allowance: 30_000000n, balance: 500_000000n };
      const p = await preview();
      expect(p.status).toBe(200);
      expect(p.body).toMatchObject({ ok: true, preview: true, left: '30000000', amount: '10000000' });
      expect(fundsAsked[0]).toEqual([COIN, TREASURY, CREDITS]);
      funds = { allowance: 500_000000n, balance: 500_000000n };
      expect((await preview()).body).toMatchObject({ ok: true, left: '100000000' });
    });
    it('allowance short: the preview does not cover, and the refusal is one fixed code and one plain sentence', async () => {
      funds = { allowance: 0n, balance: 910_000000n };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const p = await preview();
      expect(p.status).toBe(409);
      expect(p.body).toEqual({ error: 'estate_funds_spent', detail: SENTENCE });
      expect(warn).toHaveBeenCalledWith('estate_funds_short', '0', '910000000');
      warn.mockRestore();
      expect(JSON.stringify(p.body)).not.toMatch(/0x|910/);
    });
    it('balance short: the same refusal, and nothing is signed for a metered service either', async () => {
      funds = { allowance: 100_000000n, balance: 4_000000n };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const p = await preview();
      expect(p.status).toBe(409);
      expect(p.body).toEqual({ error: 'estate_funds_spent', detail: SENTENCE });
      const k = await ask({ kind: 'kms', amount: '5', email: 'me@example.org' });
      expect(k.status).toBe(409);
      expect(k.body).toEqual({ error: 'estate_funds_spent', detail: 'Front Range Faith has used up what it set aside for these services. Ask the estate’s operator to top it up, then try again.' });
      expect(k.body.signature).toBeUndefined();
      warn.mockRestore();
    });
    it('the read fails: refused plainly, cover is not assumed', async () => {
      funds = null;
      const p = await preview();
      expect(p.status).toBe(503);
      expect(p.body).toMatchObject({ error: 'chain_unreadable' });
      const k = await ask({ kind: 'kms', amount: '5', email: 'me@example.org' });
      expect(k.status).toBe(503);
      expect(k.body.signature).toBeUndefined();
    });
  });
  it('an estate not configured with THIS gate, or by another treasury, or an unlisted service, pays nothing', async () => {
    onChain = { ...onChain, gate: A(0xbad) };
    expect((await ask({ kind: 'kms', amount: '5', email: 'me@example.org' })).body.error).toBe('estate_not_configured');
    onChain = { ...onChain, gate, treasury: A(0xbad) };
    expect((await ask({ kind: 'kms', amount: '5', email: 'me@example.org' })).body.error).toBe('estate_not_configured');
    onChain = { ...onChain, treasury: TREASURY };
    listed = false;
    expect((await ask({ kind: 'kms', amount: '5', email: 'me@example.org' })).body.error).toBe('not_listed');
  });
});

describe('one payment, signed by the gate, bound to the exact request', () => {
  it('a metered service: the gate signs a Payment for this person, kind and amount, over the empty request', async () => {
    const r = await ask({ kind: 'ai-tokens', amount: '5', email: 'me@example.org' });
    expect(r.status).toBe(200);
    const p = paymentFromWire(r.body.payment as PaymentWire);
    expect(p).toMatchObject({ person: PERSON, service: SERVICES, kind: kindHash('ai-tokens'), amount: 5_000000n, limit: 100_000000n, chainId: BigInt(CHAIN), bind: ZERO32 });
    expect(r.body.data).toBe('0x');
    expect(p.dataHash).toBe(keccak256('0x'));
    const signer = await recoverTypedDataAddress({ domain: paymentDomain(CHAIN, CREDITS), types: PAYMENT_TYPES, primaryType: 'Payment', message: p, signature: r.body.signature as Hex });
    expect(signer).toBe(gate);
    // The badge as the gate states it: Open Badges 3.0-shaped, off chain, no address in it.
    expect(r.body.badgeCredential).toMatchObject({ type: ['VerifiableCredential', 'OpenBadgeCredential'], credentialSubject: { id: `did:pkh:eip155:${CHAIN}:${PERSON}` } });
    expect(JSON.stringify(r.body.badgeCredential)).not.toContain('me@example.org');
  });

  const ticketFor = async (over: Partial<ClaimTicketV1> = {}, key = naming): Promise<{ ticket: Record<string, string>; sig: Hex; t: ClaimTicketV1 }> => {
    const t: ClaimTicketV1 = { parentNode: pkgNamehash('me') as Hex, label: 'grace', owner: PERSON, payer: DESK, price: 25_000000n, domain: ZERO32, expiry: BigInt(Math.floor(new Date('2026-12-20T12:10:00Z').getTime() / 1000)), nonce: `0x${'66'.repeat(32)}` as Hex, ...over };
    const sig = await key.signTypedData({ domain: claimTicketDomain(CHAIN, COMMONS_ME), types: CLAIM_TICKET_TYPES, primaryType: 'ClaimTicket', message: t });
    return { t, sig, ticket: { ...t, price: t.price.toString(), expiry: t.expiry.toString() } as unknown as Record<string, string> };
  };

  it('checks the owner again after a preview, before signing an estate payment', async () => {
    const { ticket, sig } = await ticketFor();
    const request = { kind: 'naming', email: 'me@example.org', ticket, ticketSignature: sig };
    const handler = makeEstatePay({ ...deps, commonsClaim: async ({ owner }) => {
      expect(owner).toBe(PERSON);
      return { state: 'claimed', name: 'other.me' };
    } });
    for (const body of [request, { kind: 'naming', email: request.email, preview: true, label: 'grace', tld: 'me' }]) {
      const response = await handler({ request: new Request('https://home.test/connect/estate-pay', {
        method: 'POST', body: JSON.stringify(body) }), env: baseEnv });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'already_claimed', detail: expect.stringContaining('other.me') });
    }
  });

  it('a signed-in development member can claim one standard .me without a badge or a new spend counter', async () => {
    session = { person: OTHER, custodies: true }; // not on the demo roster
    const dev = { ...baseEnv, DEMO_PERSONAS_ENABLED: 'true', ESTATE_STAGE: 'development',
      ESTATE_SERVICES_JSON: JSON.stringify({ ...JSON.parse(CONFIG), credits: { ...JSON.parse(CONFIG).credits,
        rules: [{ id: 'demo-person', badge: 'demo-person', limit: '10', kinds: ['naming'] }] } }) };
    const preview = { kind: 'naming', preview: true, label: 'longlabel', tld: 'me' };
    leftUnits = 10_000000n;
    expect((await ask(preview, dev)).body).toMatchObject({ ok: true, eligibility: 'development-member' });
    const { ticket, sig } = await ticketFor({ owner: OTHER, price: leftUnits, label: 'longlabel' });
    const claim = { kind: 'naming', ticket, ticketSignature: sig };
    const r = await ask(claim, dev);
    expect(r.body).toMatchObject({ ok: true, rule: 'demo-person', eligibility: 'development-member' });
    expect(r.body).not.toHaveProperty('badgeCredential');
    expect(r.body).not.toHaveProperty('badge');
    expect((await ask({ ...claim, tld: 'me', ticket: { ...ticket, parentNode: ZERO32 } }, dev)).status).toBe(402);
    expect((await ask(preview, { ...dev, ESTATE_STAGE: 'production' })).status).toBe(402);
    expect((await ask(preview, { ...dev, DEMO_PERSONAS_ENABLED: 'false' })).status).toBe(402);
    expect((await ask({ ...preview, kind: 'kms' }, dev)).status).toBe(404);
    leftUnits = 0n;
    expect((await ask(claim, dev)).body.error).toBe('over_limit');
    session.custodies = false;
    expect((await ask(preview, dev)).status).toBe(403);
  });

  it('a name: dataHash is keccak256 of abi.encode(ticket, ticketSig, the estate treasury), bound to the name', async () => {
    const { t, sig, ticket } = await ticketFor();
    const r = await ask({ kind: 'naming', email: 'me@example.org', ticket, ticketSignature: sig });
    expect(r.status).toBe(200);
    const expected = encodeDeskRequest(t, sig, TREASURY);
    expect(r.body.data).toBe(expected);
    const p = paymentFromWire(r.body.payment as PaymentWire);
    expect(p.dataHash).toBe(keccak256(expected));
    expect(p.bind).toBe(namehash('grace.me'));
    expect(p).toMatchObject({ service: DESK, kind: kindHash('naming'), amount: 25_000000n });
  });
  it('a ticket the naming gate did not sign, for someone else, or naming another payer is refused', async () => {
    const forged = await ticketFor({}, privateKeyToAccount(`0x${'44'.repeat(32)}`));
    expect((await ask({ kind: 'naming', email: 'me@example.org', ticket: forged.ticket, ticketSignature: forged.sig })).body.error).toBe('bad_ticket');
    const theirs = await ticketFor({ owner: OTHER });
    expect((await ask({ kind: 'naming', email: 'me@example.org', ticket: theirs.ticket, ticketSignature: theirs.sig })).status).toBe(403);
    const payer = await ticketFor({ payer: TREASURY });
    expect((await ask({ kind: 'naming', email: 'me@example.org', ticket: payer.ticket, ticketSignature: payer.sig })).body.error).toBe('bad_ticket');
  });
  it('Commons on another chain: the payment names Commons’ chain id (EstateCredits bridges it to the desk)', async () => {
    const COMMONS = 3431798;
    const bridgedEnv = { ...baseEnv, ESTATE_SERVICES_JSON: CONFIG.replace(`"commonsChainId":${CHAIN}`, `"commonsChainId":${COMMONS}`) };
    const t: ClaimTicketV1 = { parentNode: pkgNamehash('me') as Hex, label: 'grace', owner: PERSON, payer: DESK, price: 25_000000n, domain: ZERO32, expiry: BigInt(Math.floor(new Date('2026-12-20T12:10:00Z').getTime() / 1000)), nonce: `0x${'67'.repeat(32)}` as Hex };
    const sig = await naming.signTypedData({ domain: claimTicketDomain(COMMONS, COMMONS_ME), types: CLAIM_TICKET_TYPES, primaryType: 'ClaimTicket', message: t });
    const r = await ask({ kind: 'naming', email: 'me@example.org', ticket: { ...t, price: t.price.toString(), expiry: t.expiry.toString() }, ticketSignature: sig }, bridgedEnv);
    expect(r.status).toBe(200);
    const p = paymentFromWire(r.body.payment as PaymentWire);
    expect(p.chainId).toBe(BigInt(COMMONS));
    expect(p.service).toBe(DESK);
    // A ticket signed under this chain's domain is not a Commons ticket.
    const wrong = await naming.signTypedData({ domain: claimTicketDomain(CHAIN, COMMONS_ME), types: CLAIM_TICKET_TYPES, primaryType: 'ClaimTicket', message: t });
    expect((await ask({ kind: 'naming', email: 'me@example.org', ticket: { ...t, price: t.price.toString(), expiry: t.expiry.toString() }, ticketSignature: wrong }, bridgedEnv)).body.error).toBe('bad_ticket');
  });
  it('a name preview prices it and reads `left`, without a ticket and without signing', async () => {
    const r = await ask({ kind: 'naming', preview: true, label: 'grace', tld: 'me', email: 'me@example.org' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, preview: true, left: '100000000' });
    expect(r.body.signature).toBeUndefined();
  });
});

describe('spec 461 accredited payment gate', () => {
  const policy = {
    badgeType: 'https://example.org/qualification', rootDigest: ('0x' + 'a'.repeat(64)) as Hex,
    definitionDigest: ('0x' + 'b'.repeat(64)) as Hex, policyDigest: ('0x' + 'c'.repeat(64)) as Hex,
  };
  const presentationRef = 'private-approved-reference';
  const at = Math.floor(deps.now().getTime() / 1000);
  const payment = { kind: 'kms', amount: '5' };
  const rule = { badge: 'accredited', id: 'qualification', limit: '50', accredited: policy, kinds: ['kms', 'naming'] };
  const host = (rules: unknown[] = [rule]) => ({ ...baseEnv,
    ESTATE_SERVICES_JSON: JSON.stringify({ ...JSON.parse(CONFIG), credits: { ...JSON.parse(CONFIG).credits, rules } }),
  });

  async function prepared(mode: 'match' | 'denied' | 'stale' | 'wrong-recipient' = 'match') {
    const { createOpenBadgeGateBinding } = await import('../_lib/open-badge-gate');
    const audience = 'eip155:' + CHAIN + ':' + gate.toLowerCase();
    const subject = 'eip155:' + CHAIN + ':' + PERSON;
    const recipient = 'urn:ap:recipient:local';
    let digest: Hex;
    let consumed = 0;
    const service = createOpenBadgeGateBinding({
      audience, policy, now: () => at, readers: {},
      async readAuthorizedPresentation(q) {
        if (q.presentationRef !== presentationRef) return null;
        return { presentationRef, requestDigest: digest, credential: 'private.jwt.credential',
          recipient: mode === 'wrong-recipient' ? 'urn:ap:recipient:someone-else' : recipient,
          audience, subject };
      },
      async evaluateOpenBadgeGate(q) {
        if (q.readers.recipient !== recipient || mode === 'denied' || consumed) return { decision: 'deny' as const };
        consumed++;
        return { decision: 'match' as const, subject, audience, requestDigest: q.requestDigest, ...policy,
          credentialDigest: ('0x' + 'd'.repeat(64)) as Hex, checkedAt: at, freshUntil: mode === 'stale' ? at : at + 30 };
      },
    });
    const env = { ...host(), ESTATE_BADGE_GATE: service };
    const r = await ask({ ...payment, prepare: true }, env);
    expect(r.status).toBe(200);
    expect(r.body.signature).toBeUndefined();
    const c = r.body.challenge as { requestDigest: Hex; nonce: Hex; expiry: number };
    digest = c.requestDigest;
    const approval = { nonce: c.nonce, expiry: c.expiry, presentationRef };
    return { env, approval, consumed: () => consumed };
  }

  it('signs only after the exact approved transaction, with no fabricated badge in the response', async () => {
    const { env, approval, consumed } = await prepared();
    const r = await ask({ ...payment, approval }, env);
    expect(r.status).toBe(200);
    expect(consumed()).toBe(1);
    const signed = paymentFromWire(r.body.payment as PaymentWire);
    expect(await recoverTypedDataAddress({ domain: paymentDomain(CHAIN, CREDITS), types: PAYMENT_TYPES,
      primaryType: 'Payment', message: signed, signature: r.body.signature as Hex })).toBe(gate);
    expect(signed.expiry).toBe(BigInt(approval.expiry));
    expect(r.body.badgeCredential).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toContain(presentationRef);
    expect((await ask({ ...payment, approval }, env)).status).toBe(403);
  });

  it('refuses alternate payments, subjects, fabricated facets and invalid standing', async () => {
    const { env, approval, consumed } = await prepared();
    expect((await ask({ ...payment, amount: '6', approval }, env)).status).toBe(403);
    expect((await ask({ ...payment, approval: { ...approval, expiry: at } }, env)).status).toBe(400);
    expect((await ask({ ...payment, email: 'me@example.org' }, env)).status).toBe(400);
    expect((await ask(payment, env)).status).toBe(403);
    session = { person: OTHER, custodies: true };
    expect((await ask({ ...payment, approval }, env)).status).toBe(403);
    expect(consumed()).toBe(0);
    session = { person: PERSON, custodies: true };
    for (const mode of ['denied', 'stale', 'wrong-recipient'] as const) {
      const f = await prepared(mode);
      expect((await ask({ ...payment, approval: f.approval }, f.env)).status).toBe(403);
    }
  });

  it('does not downgrade a missing reader, wrong policy or ambiguous rule to an email check', async () => {
    expect((await ask(payment, host())).body.error).toBe('badge_reader_unavailable');
    for (const rules of [[{ ...rule, accredited: undefined }], [{ ...rule, accredited: { ...policy, rootDigest: ZERO32 } }],
        [rule, JSON.parse(CONFIG).credits.rules[0]], [{ ...rule, badge: ['accredited'] }]]) {
      expect((await ask(payment, host(rules))).body.error).toBe('config_invalid');
    }
  });
});


describe('Commons owner lookup and payment status', () => {
  const config = JSON.parse(CONFIG);
  config.federation.coin.commonsChainId = CHAIN + 1;
  const env = { ...baseEnv, ESTATE_SERVICES_JSON: JSON.stringify(config) };
  const read = (query: string, options: EstatePayDeps = deps) =>
    makeEstateServicesGet(options, async () => ({ state: 'refunded' }))({
      request: new Request('https://home.test/connect/estate-services?' + query), env,
    });
  const q = 'owner=' + PERSON + '&tld=me';
  it('checks a configured root and never translates a read error to free', async () => {
    expect(await (await read(q)).json()).toEqual({ claim: { state: 'unused' } });
    expect((await read(q.replace('me', 'constructor'))).status).toBe(400);
    expect((await read(q, { ...deps, commonsClaim: async () => { throw Error('down'); } })).status).toBe(503);
  });
  it('scopes receipt lookups to a signed-in custodian', async () => {
    const query = q + '&label=grace&tx=' + ZERO32;
    expect((await read(query + 'bad')).status).toBe(400);
    expect(await (await read(query)).json()).toEqual({ payment: { state: 'refunded' } });
    session = { person: OTHER, custodies: true };
    expect((await read(query)).status).toBe(403);
    session = { person: PERSON, custodies: false };
    expect((await read(query)).status).toBe(403);
    session = null;
    expect((await read(query)).status).toBe(401);
  });
});
