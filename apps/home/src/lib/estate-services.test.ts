// Spec 460 §0b′ — the estate-services document (absent = no feature; malformed = said), the Payment's EIP-712 shape,
// the desk request a payment is bound to, and what the screens say.
import { describe, expect, it } from 'vitest';
import { decodeAbiParameters, decodeFunctionData, keccak256, namehash, toBytes, type Address, type Hex } from 'viem';
import { namehash as pkgNamehash } from '@agenticprimitives/agent-naming';
import {
  PAYMENT_TYPES, aprim, buildConfigureCall, estateCreditsAbi, estateIdOfTreasury, isTreasuryEstateId, coverageFrom, coverageLine, estateSpentLine, plainPaymentError, PAYMENT_NOT_PREPARED, encodeDeskRequest, estateIdOf, kindHash, nameBind, operatorStep,
  parseEstateServicesConfig, ruleFor, toAprimUnits, toPublic,
} from './estate-services';

const A = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}` as Address;
const doc = (over: Record<string, unknown> = {}, credits: unknown = {
  estateId: 'front-range-faith', estateName: 'Front Range Faith', treasury: A(9), dailyCap: '1000',
  rules: [{ id: 'email-verified', badge: 'email-verified', limit: '100', kinds: ['naming', 'ai-tokens', 'kms'] }],
}) => JSON.stringify({
  federation: { coin: { chainId: 34348, commonsChainId: 34348, coin: A(1), credits: A(2), services: A(3), desk: A(4), bridge: A(5), commonsSubregistries: { me: A(6) }, ...over } },
  ...(credits === null ? {} : { credits }),
});

describe('the document', () => {
  it('absent is no feature at all (spec 460 §0d)', () => {
    expect(parseEstateServicesConfig(undefined)).toBeNull();
    expect(parseEstateServicesConfig('')).toBeNull();
    expect(parseEstateServicesConfig('   ')).toBeNull();
  });
  it('present but malformed is an error, never "absent"', () => {
    expect(() => parseEstateServicesConfig('{')).toThrow(/not valid JSON/);
    expect(() => parseEstateServicesConfig('{}')).toThrow(/federation.coin/);
    expect(() => parseEstateServicesConfig(doc({ credits: '0x12' }))).toThrow(/credits is not an address/);
    expect(() => parseEstateServicesConfig(doc({}, { estateId: 'x', dailyCap: '1', rules: [{ id: 'a', badge: 'gold-star', limit: '1', kinds: ['naming'] }] }))).toThrow(/not a badge/);
    expect(() => parseEstateServicesConfig(doc({}, { estateId: 'x', dailyCap: '1', rules: [{ id: 'a', badge: 'email-verified', limit: '1', kinds: ['storage'] }] }))).toThrow(/not a service/);
    expect(() => parseEstateServicesConfig(doc({}, { estateId: 'x', dailyCap: '1', rules: [{ id: 'a', badge: 'email-verified', limit: '0', kinds: ['kms'] }] }))).toThrow(/more than 0/);
    expect(() => parseEstateServicesConfig(doc({}, { estateId: 'x', rules: [] }))).toThrow(/dailyCap/);
  });
  it('a document for another chain is refused (a payment is signed over its chain id)', () => {
    expect(() => parseEstateServicesConfig(doc(), 1)).toThrow(/this Home is on chain 1/);
    expect(parseEstateServicesConfig(doc(), 34348)).not.toBeNull();
  });
  it('reads rules as data: limits in APrim units, ids hashed, the estate id hashed unless already bytes32', () => {
    const c = parseEstateServicesConfig(doc())!;
    expect(c.credits!.estateId).toBe(keccak256(toBytes('front-range-faith')));
    expect(c.credits!.dailyCap).toBe(1000_000000n);
    const r = c.credits!.rules[0]!;
    expect(r).toMatchObject({ id: 'email-verified', badge: 'email-verified', limit: 100_000000n, ruleHash: keccak256(toBytes('email-verified')) });
    const raw = `0x${'ab'.repeat(32)}`;
    expect(estateIdOf(raw)).toBe(raw);
    expect(ruleFor(c.credits, 'kms')?.id).toBe('email-verified');
    expect(ruleFor(c.credits, 'kms', 'nope')).toBeNull();
    expect(ruleFor(null, 'kms')).toBeNull();
  });
  it('no estate id written: the treasury\'s own address, padded to 32 bytes, is the id (configure accepts no other)', () => {
    const treasury = '0x00000000000000000000000000000000000000AB' as Address;
    expect(estateIdOfTreasury(treasury)).toBe(`0x${'0'.repeat(62)}ab`);
    const c = parseEstateServicesConfig(doc({}, { treasury, dailyCap: '1000', rules: [] }))!;
    expect(c.credits!.estateId).toBe(estateIdOfTreasury(treasury));
    expect(c.credits!.estateIdText).toBe(estateIdOfTreasury(treasury));
    expect(isTreasuryEstateId(c.credits!.estateId, treasury)).toBe(true);
    // the public projection (what the operator panel reads) carries it, and the panel's configure call sends it
    const pub = toPublic(c, A(8));
    expect(pub.credits!.estateId).toBe(estateIdOfTreasury(treasury));
    const call = buildConfigureCall(pub.coin.credits, pub.credits!.estateId, A(8), 1000_000000n);
    const { functionName, args } = decodeFunctionData({ abi: estateCreditsAbi, data: call.data });
    expect(functionName).toBe('configure');
    expect(args[0]).toBe(estateIdOfTreasury(treasury));
    expect(BigInt(args[0] as Hex)).toBe(BigInt(treasury));
  });
  it('an estate id written out still wins; with neither id nor treasury there is nothing to name it by', () => {
    const c = parseEstateServicesConfig(doc())!;
    expect(isTreasuryEstateId(c.credits!.estateId, A(9))).toBe(false);
    expect(() => parseEstateServicesConfig(doc({}, { dailyCap: '1', rules: [] }))).toThrow(/credits.treasury \(or credits.estateId\) is required/);
    expect(() => parseEstateServicesConfig(doc({}, { estateId: 7, treasury: A(9), dailyCap: '1', rules: [] }))).toThrow(/estateId must be/);
  });
  it('credits are optional: the coin alone lets a person pay directly, and the estate pays nothing', () => {
    const c = parseEstateServicesConfig(doc({}, null))!;
    expect(c.credits).toBeNull();
    expect(ruleFor(c.credits, 'naming')).toBeNull();
    expect(toPublic(c, null)).toMatchObject({ enabled: true, credits: null, gate: null });
  });
  it('APrim amounts are 6-decimal and exact', () => {
    expect(toAprimUnits('100')).toBe(100_000000n);
    expect(toAprimUnits('2.5')).toBe(2_500000n);
    expect(() => toAprimUnits('1.0000001')).toThrow();
    expect(() => toAprimUnits('-1')).toThrow();
    expect(aprim(2_500000n)).toBe('2.5');
    expect(aprim(100_000000n)).toBe('100');
  });
});

describe('the payment and the request it is bound to', () => {
  it('the Payment type is the contract’s, field for field (EstateCredits.PAYMENT_TYPEHASH)', () => {
    const sig = `Payment(${PAYMENT_TYPES.Payment.map((f) => `${f.type} ${f.name}`).join(',')})`;
    expect(sig).toBe('Payment(bytes32 estate,bytes32 rule,address person,uint256 limit,uint64 chainId,address service,bytes32 kind,uint256 amount,bytes32 dataHash,bytes32 bind,uint256 expiry,bytes32 nonce)');
    expect(kindHash('ai-tokens')).toBe(keccak256(toBytes('ai-tokens')));
  });
  it('the desk request is abi.encode(ClaimTicket, gateSig, refundTo)', () => {
    const ticket = { parentNode: pkgNamehash('me') as Hex, label: 'grace', owner: A(7), payer: A(4), price: 25_000000n, domain: `0x${'0'.repeat(64)}` as Hex, expiry: 123n, nonce: `0x${'11'.repeat(32)}` as Hex };
    const data = encodeDeskRequest(ticket, '0xdeadbeef', A(9));
    const [t, s, refund] = decodeAbiParameters([
      { type: 'tuple', components: [{ name: 'parentNode', type: 'bytes32' }, { name: 'label', type: 'string' }, { name: 'owner', type: 'address' }, { name: 'payer', type: 'address' }, { name: 'price', type: 'uint256' }, { name: 'domain', type: 'bytes32' }, { name: 'expiry', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
      { type: 'bytes' }, { type: 'address' },
    ], data);
    expect(t.label).toBe('grace');
    expect(t.price).toBe(25_000000n);
    expect(s).toBe('0xdeadbeef');
    expect(refund.toLowerCase()).toBe(A(9));
    expect(decodeAbiParameters([{ type: 'tuple', components: [{ name: 'a', type: 'bytes32' }] }, { type: 'bytes' }, { type: 'address' }], encodeDeskRequest(ticket, '0x', null))[2]).toBe('0x0000000000000000000000000000000000000000');
  });
  it('a payment bound to a name binds its node (the contract’s keccak(parentNode, keccak(label)))', () => {
    expect(nameBind(pkgNamehash('me') as Hex, 'grace')).toBe(namehash('grace.me'));
  });
});

describe('what the screens say', () => {
  it('"covers this" with what is left; short; the badge; nothing', () => {
    expect(coverageLine('Front Range Faith', coverageFrom({ ok: true, left: '75000000' }, 25_000000n), 25_000000n))
      .toBe('Front Range Faith covers this. It covers 75 more APrim of services for you.');
    expect(coverageFrom({ ok: true, left: '10000000' }, 25_000000n)).toEqual({ state: 'short', left: 10_000000n });
    expect(coverageFrom({ ok: false, error: 'over_limit', left: '0' }, 25_000000n)).toEqual({ state: 'short', left: 0n });
    expect(coverageLine('FRF', coverageFrom({ ok: false, error: 'badge_required', badge: 'email-verified', need: 'email' }, 1n), 1n)).toMatch(/verified email on this Home — name yours/);
    expect(coverageLine('FRF', coverageFrom({ ok: false, error: 'badge_required', badge: 'email-verified', need: 'verify' }, 1n), 1n)).toMatch(/Add it under Security/);
    expect(coverageFrom({ ok: false, error: 'not_configured' }, 1n)).toEqual({ state: 'none' });
    expect(coverageLine('FRF', { state: 'none' }, null)).toBe('');
    // The treasury cannot pay now: the gate's own sentence, never "covers".
    const spent = coverageFrom({ ok: false, error: 'estate_funds_spent', detail: estateSpentLine('FRF', 'naming') }, 1n);
    expect(spent.state).toBe('spent');
    expect(coverageLine('FRF', spent, 1n)).toBe('FRF has used up what it set aside for names. Ask the estate’s operator to top it up, then try again.');
    // A person's operation that could not be prepared reads as one sentence; other refusals pass through.
    expect(plainPaymentError('buildCallUserOp failed — [agent-account] buildCallUserOp: the call could not be estimated (Execution reverted 0x34fcd5be…)')).toBe(PAYMENT_NOT_PREPARED);
    expect(PAYMENT_NOT_PREPARED).not.toMatch(/0x|revert/i);
    expect(plainPaymentError('user declined')).toBe('user declined');
  });
  it('the operator panel’s next step', () => {
    const gate = A(8); const mine = A(9);
    const on = { treasury: mine, gate, dailyCap: 1n, spentToday: 0n, onlyKind: `0x${'0'.repeat(64)}` as Hex };
    expect(operatorStep({ treasury: mine, homeGate: gate, onChain: null, allowance: null })).toBe('configure');
    expect(operatorStep({ treasury: mine, homeGate: gate, onChain: { ...on, treasury: '0x0000000000000000000000000000000000000000' }, allowance: 0n })).toBe('configure');
    expect(operatorStep({ treasury: mine, homeGate: gate, onChain: { ...on, treasury: A(10) }, allowance: 0n })).toBe('not-yours');
    expect(operatorStep({ treasury: mine, homeGate: gate, onChain: { ...on, gate: A(11) }, allowance: 5n })).toBe('gate-differs');
    expect(operatorStep({ treasury: mine, homeGate: gate, onChain: { ...on, dailyCap: 0n }, allowance: 5n })).toBe('gate-differs');
    expect(operatorStep({ treasury: mine, homeGate: gate, onChain: on, allowance: 0n })).toBe('allowance');
    expect(operatorStep({ treasury: mine, homeGate: gate, onChain: on, allowance: 5n })).toBe('ready');
  });
});
