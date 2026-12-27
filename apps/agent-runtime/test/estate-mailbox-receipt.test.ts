// The mailbox receipt verifier bound to one layer's pins, as the email row's evidence check takes it (spec 465 §6.3).
import { describe, expect, it } from 'vitest';
import {
  b64urlEncode, mailboxReceiptSigningInput, MAILBOX_RECEIPT_TYPE, MAILBOX_RULE_ID,
  type MailboxChallengeReceiptV1, type MailboxReceiptKey,
} from '@ap-home/shared/mailbox-receipt';
import { ESTATE_CREDENTIAL_TYPES, type MailboxReceiptLedger } from '../src/estate-credential-types.js';
import {
  createMailboxReceiptVerifier, mailboxEvidencePorts, mailboxReceiptPins, relayableMailboxReceipt,
} from '../src/estate-mailbox-receipt.js';

const ESTATE = 'test-estate', ORIGIN = 'https://home.example.test', AUDIENCE = 'urn:example:estate-issuer';
const MEMBER = '0x' + 'ab'.repeat(20), AGENT = 'eip155:41:' + MEMBER, OTHER = 'eip155:41:0x' + 'cd'.repeat(20);
const NOW = 1_800_000_000;

async function keys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { pair, publicKey: { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y! } as MailboxReceiptKey };
}
async function receiptFor(privateKey: CryptoKey, over: Partial<MailboxChallengeReceiptV1> = {}) {
  const checkedAt = over.checkedAt ?? NOW - 10;
  const receipt: MailboxChallengeReceiptV1 = {
    type: MAILBOX_RECEIPT_TYPE, estate: ESTATE, origin: ORIGIN, audience: AUDIENCE,
    addressCommitment: b64urlEncode(new Uint8Array(32).fill(7)), agent: AGENT, ruleId: MAILBOX_RULE_ID,
    checkedAt, exp: checkedAt + 300, jti: b64urlEncode(new Uint8Array(16).fill(9)), ...over,
  };
  const input = mailboxReceiptSigningInput(receipt);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(input)));
  return { jws: `${input}.${b64urlEncode(sig)}`, receipt };
}
const env = (key: MailboxReceiptKey) => ({
  MAILBOX_RECEIPT_JWK: JSON.stringify(key), MAILBOX_RECEIPT_ESTATE: ESTATE, MAILBOX_RECEIPT_ORIGIN: ORIGIN, MAILBOX_RECEIPT_AUDIENCE: AUDIENCE,
});
const asked = { estate: ESTATE, origin: ORIGIN, audience: AUDIENCE, agent: AGENT, now: NOW };
function ledger(): MailboxReceiptLedger & { spent: Map<string, string> } {
  const spent = new Map<string, string>();
  return { spent, claim: async (jti, operation) => { const by = spent.get(jti); if (by === undefined) spent.set(jti, operation); return by === undefined || by === operation; } };
}

describe('a layer’s mailbox pins', () => {
  it('are all four or nothing: no pin has a default, and a private key is refused', async () => {
    const { pair, publicKey } = await keys();
    expect(mailboxReceiptPins(env(publicKey))).toEqual({ key: publicKey, estate: ESTATE, origin: ORIGIN, audience: AUDIENCE });
    for (const missing of ['MAILBOX_RECEIPT_JWK', 'MAILBOX_RECEIPT_ESTATE', 'MAILBOX_RECEIPT_ORIGIN', 'MAILBOX_RECEIPT_AUDIENCE'] as const) {
      expect(mailboxReceiptPins({ ...env(publicKey), [missing]: undefined })).toBeNull();
      expect(mailboxEvidencePorts({ ...env(publicKey), [missing]: ' ' })).toBeUndefined();
    }
    const secret = await crypto.subtle.exportKey('jwk', pair.privateKey);
    expect(mailboxReceiptPins({ ...env(publicKey), MAILBOX_RECEIPT_JWK: JSON.stringify(secret) })).toBeNull();
  });
});

describe('the row’s verifier port over the shared verifier', () => {
  it('answers what the receipt attests, in the port’s shape', async () => {
    const { pair, publicKey } = await keys();
    const { jws, receipt } = await receiptFor(pair.privateKey);
    const verify = createMailboxReceiptVerifier(mailboxReceiptPins(env(publicKey))!);
    expect(await verify(jws, asked)).toEqual({ ok: true, addressCommitment: receipt.addressCommitment, jti: receipt.jti, checkedAt: receipt.checkedAt });
  });

  it('refuses another agent, an expired receipt, another key and a tampered receipt', async () => {
    const { pair, publicKey } = await keys();
    const { jws } = await receiptFor(pair.privateKey);
    const verify = createMailboxReceiptVerifier(mailboxReceiptPins(env(publicKey))!);
    expect(await verify(jws, { ...asked, agent: OTHER })).toEqual({ ok: false, reason: 'agent' });
    expect(await verify(jws, { ...asked, agent: '' })).toEqual({ ok: false, reason: 'agent' });
    expect(await verify(jws, { ...asked, now: NOW + 290 })).toEqual({ ok: false, reason: 'expired' });
    expect(await verify(jws, { ...asked, now: NaN })).toEqual({ ok: false, reason: 'unavailable' });
    const other = await keys();
    expect(await createMailboxReceiptVerifier(mailboxReceiptPins(env(other.publicKey))!)(jws, asked)).toEqual({ ok: false, reason: 'signature' });
    const [h, , s] = jws.split('.');
    const forged = (await receiptFor(other.pair.privateKey, { agent: OTHER })).jws.split('.')[1];
    expect(await verify(`${h}.${forged}.${s}`, { ...asked, agent: OTHER })).toEqual({ ok: false, reason: 'signature' });
  });

  it('lets the layer’s pins decide: a caller that expects another estate, origin or audience is refused', async () => {
    const { pair, publicKey } = await keys();
    const verify = createMailboxReceiptVerifier(mailboxReceiptPins(env(publicKey))!);
    // A receipt that really is for the other estate, origin or audience, signed by the pinned key.
    for (const [field, value] of [['estate', 'other-estate'], ['origin', 'https://other.example.test'], ['audience', 'urn:example:other']] as const) {
      const { jws } = await receiptFor(pair.privateKey, { [field]: value });
      expect(await verify(jws, { ...asked, [field]: value })).toEqual({ ok: false, reason: field });
      expect(await verify(jws, asked)).toEqual({ ok: false, reason: field });
    }
  });
});

describe('the email row’s evidence check with these ports', () => {
  const order = (operation: string, receipt: string) => ({ estate: ESTATE, chainId: 41, member: MEMBER, operation: '0x' + operation.repeat(64), observedAt: NOW - 5,
    evidence: { kind: 'mailbox-challenge', receipt } });
  it('accepts the estate’s receipt once per issuance, and refuses it without a ledger or without pins', async () => {
    const { pair, publicKey } = await keys();
    const { jws } = await receiptFor(pair.privateKey);
    const receipts = ledger();
    const mailbox = mailboxEvidencePorts(env(publicKey), receipts)!;
    expect(mailbox).toMatchObject({ origin: ORIGIN, audience: AUDIENCE });
    const check = ESTATE_CREDENTIAL_TYPES.email.evidence;
    expect(await check(order('1', jws), { now: () => NOW, mailbox })).toBe(true);
    expect(await check(order('1', jws), { now: () => NOW, mailbox })).toBe(true);
    expect(await check(order('2', jws), { now: () => NOW, mailbox })).toEqual({ refused: 'mailbox_receipt_reused' });
    expect(await check(order('1', jws), { now: () => NOW + 300, mailbox })).toEqual({ refused: 'mailbox_receipt_expired' });
    expect(await check(order('3', jws), { now: () => NOW, mailbox: mailboxEvidencePorts(env(publicKey))! })).toEqual({ refused: 'mailbox_ledger_absent' });
    expect(await check(order('3', jws), { now: () => NOW, mailbox: { origin: ORIGIN, audience: AUDIENCE, receipts } })).toEqual({ refused: 'mailbox_verifier_absent' });
    expect(await check(order('3', jws), { now: () => NOW, mailbox: { ...mailbox, audience: 'urn:example:other' } })).toEqual({ refused: 'mailbox_receipt_audience' });
  });
});

describe('what the runtime relays to the estate’s issuer', () => {
  const expected = { estate: ESTATE, origin: ORIGIN, agent: AGENT, now: NOW };
  it('relays a receipt its own verifier accepts for the signed-in agent, and nothing without pins', async () => {
    const { pair, publicKey } = await keys();
    const { jws } = await receiptFor(pair.privateKey);
    const mailbox = mailboxEvidencePorts(env(publicKey));
    expect(await relayableMailboxReceipt(mailbox, jws, expected)).toBe(jws);
    expect(await relayableMailboxReceipt(undefined, jws, expected)).toBeUndefined();
    expect(await relayableMailboxReceipt(mailbox, undefined, expected)).toBeUndefined();
    expect(await relayableMailboxReceipt(mailbox, 'not a receipt', expected)).toBeUndefined();
  });

  it('does not relay a receipt for another agent, estate, Home or key', async () => {
    const { pair, publicKey } = await keys();
    const { jws } = await receiptFor(pair.privateKey);
    const mailbox = mailboxEvidencePorts(env(publicKey));
    expect(await relayableMailboxReceipt(mailbox, jws, { ...expected, agent: OTHER })).toBeUndefined();
    expect(await relayableMailboxReceipt(mailbox, jws, { ...expected, estate: 'other-estate' })).toBeUndefined();
    expect(await relayableMailboxReceipt(mailbox, jws, { ...expected, origin: 'https://other.example.test' })).toBeUndefined();
    expect(await relayableMailboxReceipt(mailboxEvidencePorts(env((await keys()).publicKey)), jws, expected)).toBeUndefined();
    expect(await relayableMailboxReceipt({ ...mailbox!, verifyMailboxReceipt: async () => { throw Error('down'); } }, jws, expected)).toBeUndefined();
  });

  it('relays a receipt whose only fault is its age: it can collect a credential already signed, and opens nothing', async () => {
    const { pair, publicKey } = await keys();
    const { jws } = await receiptFor(pair.privateKey);
    const receipts = ledger();
    const mailbox = mailboxEvidencePorts(env(publicKey), receipts)!;
    const late = { ...expected, now: NOW + 3600 };
    expect(await relayableMailboxReceipt(mailbox, jws, late)).toBe(jws);
    // An expired receipt for another agent is still not relayed: age is checked last.
    expect(await relayableMailboxReceipt(mailbox, jws, { ...late, agent: OTHER })).toBeUndefined();
    // And no checking layer opens an issuance on it.
    expect(await ESTATE_CREDENTIAL_TYPES.email.evidence({ estate: ESTATE, chainId: 41, member: MEMBER, operation: '0x' + '4'.repeat(64),
      observedAt: NOW + 3600, evidence: { kind: 'mailbox-challenge', receipt: jws } }, { now: () => NOW + 3600, mailbox })).toEqual({ refused: 'mailbox_receipt_expired' });
    expect(receipts.spent.size).toBe(0);
  });
});
