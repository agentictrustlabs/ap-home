// ACCOUNT-ONLY EMAIL VERIFIED: what each layer refuses, and what the ordinary path does (helpers/account-email-world.ts).
// The same path over the real contracts is account-email-chain.test.ts.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import { hashDelegation, type Delegation } from '@agenticprimitives/delegation';
import { accountCredentialBody, attachAccountProof, formatDidPkhEip155 } from '@agenticprimitives/verifiable-credentials/account';
import { ACCOUNT_EMAIL_CLAIMS, ACCOUNT_EMAIL_LIFETIME_SECONDS, accountEmailAgreement, accountEmailProfile } from '../src/account-email/profile';
import { accountEmailOperation, checkAccountEmailOrder, type AccountEmailCredential, type AccountEmailOrder } from '../src/account-email/order';
import { parseAccountEmailSettings, residentDigest } from '../src/account-email/settings';
import { accountEmailRequest } from '../src/account-email/workers';
import { accountEmailStatusRequest } from '../src/account-email/relay';
import { ESTATE_CREDENTIAL_TYPES } from '../src/estate-credential-types';
import { buildIssuanceStanding, parseIssuanceStanding } from '../src/evidence/issuance-standing';
import { fakeAccountChain } from './helpers/account-email-chain';
import { accountEmailWorld, actor, ESTATE, member, ORIGIN, stranger, tokens, type AccountEmailWorld } from './helpers/account-email-world';

const estateCredentialProfile = (type: 'email' | 'member', origin: string) => ESTATE_CREDENTIAL_TYPES[type].profile(origin).pins as { definitionDigest: Hex; policyDigest: Hex };
let chain: ReturnType<typeof fakeAccountChain>, w: AccountEmailWorld;
beforeEach(async () => {
  chain = fakeAccountChain();
  vi.useFakeTimers({ toFake: ['Date'], now: chain.now() * 1000 });
  vi.spyOn(console, 'warn').mockImplementation((x) => { if (process.env.SHOW) process.stdout.write(String(x) + '\n'); });
  w = await accountEmailWorld(chain);
  vi.stubGlobal('fetch', w.send);
});
afterEach(async () => { await w.stop(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });
const at = (seconds: number) => { chain.state.now += seconds; chain.state.height++; vi.setSystemTime(chain.state.now * 1000); };

/** An order as the runtime sends it, with anything a test changes. */
function order(change: { who?: string; from?: number; receipt?: string; body?: Record<string, unknown>; life?: number } = {}): AccountEmailOrder {
  const s = w.settings(), who = change.who ?? member, receipt = change.receipt ?? w.code(who), from = change.from ?? chain.now();
  const body = { ...accountCredentialBody({ agreement: s.agreement, definitionDigest: s.definitionDigest, issuer: s.issuerDid, subject: formatDidPkhEip155({ chainId: s.chainId, address: who as Hex }), claims: ACCOUNT_EMAIL_CLAIMS,
    validFrom: from, validUntil: from + (change.life ?? ACCOUNT_EMAIL_LIFETIME_SECONDS) }), ...change.body } as AccountEmailOrder['body'];
  return { type: 'AccountEmailOrderV1', operation: accountEmailOperation(s, who, receipt), body, receipt };
}
const everyLayer = async (o: AccountEmailOrder) => {
  // The signer and the key are asked with a child the real approver key signed, so only their own check can refuse.
  const good = await w.ask('approver', order());
  const cmd = { order: o, mandate: good.body.wire, standing: good.body.standing };
  return { approver: (await w.ask('approver', o)).status, authority: (await w.ask('authority', o)).status, signer: (await w.ask('signer', cmd)).status,
    key: await w.key().sign(cmd, tokens.key).then(() => 200, () => 403) };
};
const NO = { approver: 403, authority: 403, signer: 403, key: 403 };

describe('the profile and the standing approvals', () => {
  it('is the profile the design pinned for AP1: definition unchanged, policy 0x6459b78d…5aef', () => {
    const p = accountEmailProfile('https://ap1.agenticprimitives.net');
    expect(p.policyDigest).toBe('0x6459b78da9a07c6573dda734caf4c87a812ba4f22d9e79fd5af66870cb625aef');
    expect(p.definitionDigest).toBe('0xf900cf87da71767baa2aeef1679030939148cf1a735a8adb7783be676a5f3fbd');
    const { document, pins } = accountEmailAgreement({ chainId: 41, genesisHash: chain.genesisHash, registry: chain.registry, approvedAccounts: chain.approvedAccounts }, ORIGIN);
    expect(accountEmailAgreement({ chainId: 41, genesisHash: chain.genesisHash, registry: chain.registry, approvedAccounts: chain.approvedAccounts }, ORIGIN).pins.digest).toBe(pins.digest);
    expect(JSON.stringify(document)).not.toContain(member);
  });
  it('leaves S as it is on chain: same bytes, same digest', () => {
    const file = JSON.parse(readFileSync(new URL('../../../estates/ap1-estate.issuance.json', import.meta.url), 'utf8')) as { standing: { wire: { ref: Hex; chainId: number; delegationManager: Hex; wire: Record<string, unknown> } } };
    const s = parseIssuanceStanding(file.standing.wire);
    expect(s.ref).toBe('0xa7e8557d50decba5f95abbd35eb573117bb2275b56f6b5968977fdc150a21260');
    // Rebuilt by today's builder with S's own inputs and salt: the default rules are still both of the estate's.
    const wire = { ...s.wire, salt: BigInt(String(s.wire.salt)) } as unknown as Delegation;
    vi.setSystemTime(1798224454 * 1000);
    const built = buildIssuanceStanding({ issuer: wire.delegator, approver: wire.delegate, homeOrigin: 'https://ap1.agenticprimitives.net', issuerKeyId: 'issuer-key:vc-jose:ap1-estate-connect-1', audience: 'akcs-pilot-evidence',
      chainId: s.chainId, delegationManager: s.delegationManager, enforcers: s.enforcers, validForSeconds: 1800816454 - 1798224454 });
    const again = built.standing.wire as unknown as Delegation;
    const terms = (d: Delegation) => d.caveats.map((c) => [c.enforcer.toLowerCase(), c.terms, c.args]).filter(([e]) => e !== s.enforcers.timestamp.toLowerCase());
    expect(terms(again)).toEqual(terms(wire));
    expect(hashDelegation({ ...again, caveats: wire.caveats, salt: wire.salt }, s.chainId, s.delegationManager)).toBe(s.ref);
  });
  it('takes a subset of the estate’s rules and nothing else', () => {
    for (const ruleIds of [[], ['mailbox-challenge-v1', 'mailbox-challenge-v1'], ['another-rule-v1']]) expect(() => w.ceremony({ ruleIds })).toThrow('issuance_standing_invalid');
    expect(w.ceremony({ ruleIds: ['mailbox-challenge-v1'] }).standingHash).not.toBe(w.s2.standingHash);   // its own salt
  });
});

describe('the settings', () => {
  const bad = (change: Record<string, unknown>) => expect(() => parseAccountEmailSettings(w.file(change))).toThrow('account_email_not_configured');
  const standing = (change: Record<string, unknown>) => JSON.parse(JSON.stringify(w.ceremony(change).standing));
  it('refuses every S2 that is not exactly this one', () => {
    const { definitionDigest, policyDigest } = accountEmailProfile(ORIGIN), web = estateCredentialProfile('email', ORIGIN), member_ = estateCredentialProfile('member', ORIGIN);
    const type = (p: { definitionDigest: Hex; policyDigest: Hex }) => ({ credentialTypeDigest: p.definitionDigest, policyDigest: p.policyDigest });
    expect(web.definitionDigest).toBe(definitionDigest);
    bad({ standing: standing({ types: [type(web as never)] }) });                                              // the web policy
    bad({ standing: standing({ types: [type({ definitionDigest, policyDigest } as never), type(member_ as never)] }) });   // one more type
    bad({ standing: standing({ types: undefined, ruleIds: undefined }) });                                      // S's own shape
    bad({ standing: standing({ ruleIds: ['custody-now-v1', 'mailbox-challenge-v1'] }) });
    bad({ standing: standing({ issuerKeyId: 'issuer-key:vc-jose:pilot-connect-1' }) });
    bad({ standing: standing({ audience: 'another' }) });
    bad({ standing: standing({ validForSeconds: 7 * 86_400 }) });   // a minute over, with its early start
    bad({ standing: undefined });
    const envelope = standing({});   // its envelope says one thing, its caveats another
    bad({ standing: { ...envelope, wire: { ...envelope.wire, delegate: w.chain.custodian.address } } });
  });
  it('refuses a missing, empty or malformed list, and a layer that would approve for itself', () => {
    const until = chain.now() + 100;
    for (const residents of [undefined, { until, digests: [] }, { digests: [residentDigest(ESTATE, member)] }, { until, digests: ['0x12'] }, { until, digests: [residentDigest(ESTATE, member), residentDigest(ESTATE, member)] },
      { until, digests: [residentDigest(ESTATE, chain.issuer)] }]) bad({ residents });
    bad({ custodian: w.approver.address.toLowerCase() });
    bad({ callers: { signerSha256: 'a'.repeat(64), statusSha256: 'a'.repeat(64) } });
    bad({ extra: true });
    for (const text of [undefined, '', '{}', 'null']) expect(() => parseAccountEmailSettings(text)).toThrow('account_email_not_configured');
  });
});

describe('what may be issued', () => {
  it('one code gives one credential, kept beside the web-issued one, and a stranger accepts it', async () => {
    const receipt = w.code();
    expect(await w.home('status')).toEqual({ held: false });
    expect(await w.home('connect')).toEqual({ held: false, codeNeeded: true });
    expect(await w.home('connect', receipt)).toMatchObject({ held: true, standing: 'valid' });
    expect(w.state.keySigned).toBe(1);
    expect(w.chain.sent).toHaveLength(1);
    const kept = structuredClone(w.held.record!);
    expect(kept).toMatchObject({ type: 'ap.home-account-email.v1', revision: 1 });
    expect(await w.home('connect', w.code())).toMatchObject({ held: true, standing: 'valid' });   // nothing is made twice
    expect(w.held.record).toEqual(kept);
    expect(w.state.keySigned).toBe(1);
    expect(w.outside).toEqual([]);
  });
  it('a resident who is not on the list is refused by every layer', async () => {
    expect(await everyLayer(order({ who: stranger }))).toEqual(NO);
    await expect(w.home('connect', w.code(stranger), stranger)).rejects.toThrow('account_email_not_listed');
    expect(w.state.keySigned).toBe(0);
    // The approver's list is its own: a wider list anywhere else opens nothing.
    const wide = w.file({ residents: { until: chain.now() + 1000, digests: [residentDigest(ESTATE, member), residentDigest(ESTATE, stranger)] } });
    Object.assign(w.copies, { authority: wide, signer: wide, runtime: wide, vault: wide });
    expect((await w.ask('authority', order({ who: stranger }))).status).toBe(403);
    Object.assign(w.copies, { approver: wide, signer: w.file() });   // and so is the signer's
    expect((await w.ask('authority', order({ who: stranger }))).status).toBe(403);
    expect(w.state.keySigned).toBe(0);
  });
  it('another type, policy, definition, lifetime, issuer or claim is refused by every layer', async () => {
    const web = estateCredentialProfile('email', ORIGIN), m = estateCredentialProfile('member', ORIGIN);
    for (const body of [{ policyDigest: web.policyDigest }, { definitionDigest: m.definitionDigest }, { type: ['VerifiableCredential', 'EstateMember'] }, { issuer: formatDidPkhEip155({ chainId: 41, address: stranger }) },
      { credentialSubject: { id: formatDidPkhEip155({ chainId: 41, address: member }), ...ACCOUNT_EMAIL_CLAIMS, more: true } }, { agreementDigest: '0x' + '1'.repeat(64) }, { extra: 1 }])
      expect(await everyLayer(order({ body })), JSON.stringify(body)).toEqual(NO);
    expect(await everyLayer(order({ life: ACCOUNT_EMAIL_LIFETIME_SECONDS + 1 }))).toEqual(NO);
    expect(w.state.keySigned).toBe(0);
  });
  it('an ended S2 or an ended list issues nothing', async () => {
    at(86_400);   // the list has ended, S2 has not
    expect(await everyLayer(order())).toEqual(NO);
    const long = w.file({ residents: { until: chain.now() + 30 * 86_400, digests: [residentDigest(ESTATE, member)] } });
    for (const k of Object.keys(w.copies) as (keyof typeof w.copies)[]) w.copies[k] = long;
    expect((await w.ask('authority', order())).status).toBe(200);
    at(6 * 86_400);
    expect(await everyLayer(order())).toEqual(NO);
  });
  it('each layer that has no settings, or malformed ones, refuses by itself', async () => {
    for (const layer of ['approver', 'authority', 'signer', 'runtime'] as const) for (const text of [undefined, '{}']) {
      const kept = w.copies[layer], o = order();
      w.copies[layer] = text;
      expect((await w.ask('authority', o)).status, layer).toBe(403);
      w.copies[layer] = kept;
    }
    expect(w.state.keySigned).toBe(0);
  });
  it('S2 is asked of the chain: not approved, revoked, or another custody epoch issues nothing', async () => {
    await chain.approve(w.s2.standingHash, false);
    expect((await w.ask('authority', order())).status).toBe(403);
    // The signer and the key ask too, whatever the authority said.
    const o = order(), g = await w.ask('approver', o), cmd = { order: o, mandate: g.body.wire, standing: g.body.standing };
    expect((await w.ask('signer', cmd)).status).toBe(403);
    await expect(w.key().sign(cmd, tokens.key)).rejects.toThrow('account_email_standing_not_approved');
    await chain.approve(w.s2.standingHash, true);
    chain.state.revoked.add(w.s2.standingHash);
    await expect(w.key().sign(cmd, tokens.key)).rejects.toThrow('account_email_standing_not_approved');
    chain.state.revoked.clear(); chain.state.epoch = 2;
    expect((await w.ask('authority', order())).status).toBe(403);
    chain.state.epoch = 1; chain.state.down = true;
    expect((await w.ask('authority', order())).status).toBe(403);
    expect(w.state.keySigned).toBe(0);
  });
  it('S cannot approve the account policy, and S2 cannot approve the web policy', async () => {
    const o = order(), c = checkAccountEmailOrder(w.settings(), o, chain.now());
    const s = w.ceremony({ types: undefined, ruleIds: undefined, issuerKeyId: 'issuer-key:vc-jose:pilot-connect-1', validForSeconds: 30 * 86_400 });
    await chain.approve(s.standingHash, true);   // approved on chain, exactly as S is
    const { deriveIssuanceChild } = await import('../src/evidence/issuance-standing');
    const sign = (hash: Hex) => w.approver.sign({ hash });
    // From S: the account step is outside it.
    expect((await deriveIssuanceChild(s.standing, { actor, step: c.step, now: chain.now() }, sign)).ok).toBe(false);
    // From S2: the web step is outside it, by policy and by key.
    const web = estateCredentialProfile('email', ORIGIN);
    expect((await deriveIssuanceChild(w.s2.standing, { actor, step: { ...c.step, policyDigest: web.policyDigest as Hex }, now: chain.now() }, sign)).ok).toBe(false);
    expect((await deriveIssuanceChild(w.s2.standing, { actor, step: { ...c.step, issuerKeyId: 'issuer-key:vc-jose:pilot-connect-1' }, now: chain.now() }, sign)).ok).toBe(false);
    // And S presented in S2's place is another standing approval to the signer and the key.
    const g = await w.ask('approver', o), other = { ...s.standing.wire, salt: String(s.standing.wire.salt) };
    const cmd = { order: o, mandate: g.body.wire, standing: JSON.parse(JSON.stringify(other)) };
    expect((await w.ask('signer', cmd)).status).toBe(403);
    await expect(w.key().sign(cmd, tokens.key)).rejects.toThrow('account_email_release_refused');
  });
  it('a used code, another person’s code, an old code and a forged one open nothing', async () => {
    const receipt = w.code(), first = order({ receipt });
    expect((await w.ask('authority', first)).status).toBe(200);
    expect((await w.ask('authority', first)).status).toBe(403);                    // the same order again
    expect((await w.ask('authority', order({ receipt }))).status).toBe(403);       // the same code for another body
    expect((await w.ask('authority', order({ receipt: w.code(stranger) }))).status).toBe(403);
    expect((await w.ask('authority', order({ receipt: w.code(member, chain.now() - 300) }))).status).toBe(403);
    expect((await w.ask('authority', order({ receipt: w.code().slice(0, -4) + 'AAAA' }))).status).toBe(403);
    expect(w.state.keySigned).toBe(1);
    // A code the web-issued path has spent at a ledger is spent here too: one ledger per party, not one per path.
    const shared = w.code(), jti = (JSON.parse(Buffer.from(shared.split('.')[1]!, 'base64url').toString()) as { jti: string }).jti;
    expect(w.ledger.bind('estate-receipt:' + jti, '0x' + '9'.repeat(64))).toBe(true);
    expect((await w.ask('authority', order({ receipt: shared }))).status).toBe(403);
    expect(w.state.keySigned).toBe(1);
  });
  it('a child for one credential signs no other', async () => {
    const o = order(), g = await w.ask('approver', o), other = order();
    const cmd = (x: AccountEmailOrder) => ({ order: x, mandate: g.body.wire, standing: g.body.standing });
    expect((await w.ask('signer', cmd(other))).status).toBe(403);
    await expect(w.key().sign(cmd(other), tokens.key)).rejects.toThrow('account_email_release_refused');
    await expect(w.key().sign(cmd(o), tokens.status)).rejects.toThrow('account_email_refused');   // the operator's token does not sign
    at(301);
    await expect(w.key().sign(cmd(o), tokens.key)).rejects.toThrow();
    expect(w.state.keySigned).toBe(0);
  });
  it('needs the town’s accreditation, and drops a signature when the approval ended while the key was signing', async () => {
    w.state.accredited = false;
    expect((await w.ask('authority', order())).status).toBe(403);
    w.state.accredited = true;
    w.state.duringKey = async () => { await chain.approve(w.s2.standingHash, false); };
    expect((await w.ask('authority', order())).status).toBe(403);
    expect(w.state.keySigned).toBe(1);
    expect(w.chain.sent).toEqual([]);
  });
  it('answers only its own caller, at its own address, and never a browser', async () => {
    for (const layer of ['approver', 'authority', 'signer'] as const) {
      expect((await w.ask(layer, order(), 'X'.repeat(48))).status).toBe(403);
      expect((await w.ask(layer, order(), undefined, { 'sec-fetch-site': 'same-origin' })).status).toBe(403);
    }
    const url = 'https://a.internal/x', run = async () => ({ ok: true });
    const callers = () => [{ tokenHash: 'a'.repeat(64), validFrom: 0, expiresAt: 9e9 }];
    expect((await accountEmailRequest(new Request(url, { method: 'POST', body: '{}' }), { url, header: 'authorization', callers, run })).status).toBe(403);
  });
});

describe('the credential afterwards', () => {
  const issue = async () => { await w.home('connect', w.code()); return w.held.record!; };
  const credentialOf = (r: { credential: object }) => r.credential as AccountEmailCredential;
  it('a changed credential, salt or subject does not verify', async () => {
    const r = await issue(), c = credentialOf(r), verify = w.verify(), salt = r.anchorSalt as Hex;
    expect((await verify(c, salt, member)).result).toBe('valid');
    expect((await verify({ ...c, validUntil: '2099-01-01T00:00:00Z' }, salt, member)).result).toBe('invalid');
    expect((await verify({ ...c, credentialSubject: { ...c.credentialSubject, id: formatDidPkhEip155({ chainId: 41, address: stranger }) } }, salt, stranger)).result).toBe('invalid');
    expect((await verify(c, ('0x' + '1'.repeat(64)) as Hex, member)).result).toBe('invalid');
    expect((await verify(c, salt, stranger)).result).toBe('invalid');
  });
  it('is suspended, reinstated and revoked by the operator’s token only, also after S2 has ended', async () => {
    const c = credentialOf(await issue()), key = w.key();
    await expect(key.status(c, 'revoke', tokens.key)).rejects.toThrow('account_email_refused');
    expect(await key.status(c, 'suspend', tokens.status)).toBe('final');
    expect(await w.home('status')).toMatchObject({ held: true, standing: 'suspended' });
    expect(await w.home('export')).not.toHaveProperty('file');   // a paused one is never handed out
    expect(await w.home('connect', w.code())).toMatchObject({ standing: 'suspended' });   // a pause is not a reason for another
    expect(await key.status(c, 'reinstate', tokens.status)).toBe('final');
    expect(await w.home('status')).toMatchObject({ standing: 'valid' });
    // The download is all a stranger needs, and nothing of the record's own.
    const { file } = await w.home('export') as { file: Record<string, unknown> };
    expect(Object.keys(file).sort()).toEqual(['agreement', 'anchorSalt', 'credential']);
    at(8 * 86_400);
    await chain.approve(w.s2.standingHash, false);
    expect(await key.status(c, 'revoke', tokens.status)).toBe('final');
    expect(await key.status(c, 'revoke', tokens.status)).toBe('final');                    // nothing is sent twice
    expect(w.chain.sent).toHaveLength(4);
    expect(await w.home('status')).toMatchObject({ standing: 'revoked' });
  });
  it('after a revocation a new code gives a new credential, with new handles', async () => {
    const first = credentialOf(await issue());
    await w.key().status(first, 'revoke', tokens.status);
    await w.store().revoked({ operation: (await w.store().current({ member }))!.operation });
    expect(await w.home('connect')).toMatchObject({ standing: 'revoked', codeNeeded: true });
    expect(await w.home('connect', w.code())).toMatchObject({ standing: 'valid' });
    expect(credentialOf(w.held.record!).credentialStatus[0].handle).not.toBe(first.credentialStatus[0].handle);
    expect(w.held.record!.revision).toBe(2);
  });
  it('the key anchors and changes only credentials this path signed', async () => {
    const r = await issue(), c = credentialOf(r), { proof: _p, ...body } = c, key = w.key(), s = w.settings();
    const forged = attachAccountProof('ApCredentialV1', body, { signer: s.issuerDid, agreementDigest: s.agreement.digest }, 1, await w.approver.sign({ hash: ('0x' + '1'.repeat(64)) as Hex }));
    for (const x of [forged, body, { ...c, validUntil: '2099-01-01T00:00:00Z' }, null, {}]) {
      await expect(key.anchor(x, r.anchorSalt as Hex)).rejects.toThrow();
      await expect(key.status(x, 'revoke', tokens.status)).rejects.toThrow();
    }
    expect(w.chain.sent).toHaveLength(1);
    at(700);
    await expect(key.anchor(c, r.anchorSalt as Hex)).rejects.toThrow('account_email_anchor_late');
  });
});

describe('what a failure in the middle leaves', () => {
  it('a lost anchoring receipt is finished later without a new code or a second signature', async () => {
    chain.state.loseNext = true;
    expect(await w.home('connect', w.code())).toMatchObject({ held: false, pending: true });
    expect(w.held.record).toBeNull();
    expect(await w.home('connect')).toMatchObject({ held: true, standing: 'valid' });
    expect(w.state.keySigned).toBe(1);
    expect(w.chain.sent).toHaveLength(1);
  });
  it('a vault that would not keep it is asked again with the same credential', async () => {
    await expect(w.home('connect', w.code(), member, { write: async () => { throw Error('credential_vault_unavailable'); } })).rejects.toThrow('credential_vault_unavailable');
    expect(await w.home('connect')).toMatchObject({ held: true, standing: 'valid' });
    expect(w.state.keySigned).toBe(1);
  });
  it('a reverted anchor keeps nothing and says so', async () => {
    chain.state.revertNext = true;
    await expect(w.home('connect', w.code())).rejects.toThrow('account_email_reverted');
    expect(w.held.record).toBeNull();
  });
  it('the issuer’s record takes only the body it opened, signed by the custodian', async () => {
    const a = await w.store().open({ member, receipt: w.code() }), s = w.settings();
    const o = order(), signed = attachAccountProof('ApCredentialV1', o.body, { signer: s.issuerDid, agreementDigest: s.agreement.digest }, 1, await chain.custodian.sign({ hash: checkAccountEmailOrder(s, o, chain.now()).signingDigest }));
    await expect(w.store().signed({ operation: a.operation, credential: signed })).rejects.toThrow('account_email_credential_refused');
    await expect(w.store().anchored({ operation: a.operation })).rejects.toThrow('account_email_not_signed');
    await expect(w.store().open({ member: stranger, receipt: w.code(stranger) })).rejects.toThrow('account_email_not_listed');
    const rows = w.sqlite.prepare('SELECT resource FROM vault_objects').all().map((r) => String(r.resource));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.startsWith('vault:credential.publication:account-email:'))).toBe(true);
  });
});

describe('the operator’s status act', () => {
  const act = (body: unknown, token = tokens.status, headers: Record<string, string> = {}, env: object = {}) => accountEmailStatusRequest({ ACCOUNT_EMAIL: w.copies.runtime, ESTATE_MEMBERSHIP_ISSUER_TOKEN: 'c'.repeat(43),
    ESTATE_MEMBERSHIP_ISSUER: { fetch: async (r: Request) => Response.json({ answer: await w.store()[r.url.split('/').pop() as 'current'](await r.json() as never) }) }, ...env } as never,
  new Request('https://runtime.example/ops/account-email/status', { method: 'POST', headers: { authorization: 'Bearer ' + token, ...headers }, body: JSON.stringify(body) }), () => w.key());
  it('revokes one listed resident’s credential, notes it, and answers nobody else', async () => {
    expect((await act({ member, act: 'revoke' })).status).toBe(404);   // nothing was issued yet
    await w.home('connect', w.code());
    for (const r of [act({ member, act: 'revoke' }, tokens.key), act({ member, act: 'revoke' }, tokens.status, { origin: ORIGIN }), act({ member, act: 'revoke' }, tokens.status, {}, { ACCOUNT_EMAIL: undefined })]) expect((await r).status).toBe(403);
    for (const body of [{ member, act: 'issue' }, { member }, { member, act: 'revoke', data: '0x' }]) expect((await act(body)).status).toBe(400);
    expect(w.chain.sent).toHaveLength(1);
    expect(await (await act({ member, act: 'revoke' })).json()).toEqual({ state: 'final' });
    expect((await w.store().current({ member }))!.revoked).toBe(true);
    expect(await w.home('status')).toMatchObject({ standing: 'revoked' });
  });
});

describe('the runtime’s two routes, through its own router', () => {
  const post = async (path: string, env: object, headers: Record<string, string> = {}) => {
    const { default: app } = await import('../src/index');
    const r = await app.fetch!(new Request('https://runtime.example' + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ member, act: 'revoke' }) }) as never, env as never, { waitUntil: () => undefined, passThroughOnException: () => undefined } as never);
    return { status: r.status, body: await r.json() as { error?: string } };
  };
  it('do not exist until installed; the operator’s needs its token and no browser token', async () => {
    expect(await post('/ops/account-email/status', {})).toEqual({ status: 403, body: { error: 'account_email_refused' } });
    const env = { ACCOUNT_EMAIL: w.copies.runtime, ESTATE_MEMBERSHIP_ISSUER_TOKEN: 'c'.repeat(43), ESTATE_MEMBERSHIP_ISSUER: { fetch: async () => Response.json({ answer: null }) } };
    expect(await post('/ops/account-email/status', env)).toEqual({ status: 403, body: { error: 'account_email_refused' } });
    expect(await post('/ops/account-email/status', env, { authorization: 'Bearer ' + tokens.status })).toEqual({ status: 404, body: { error: 'account_email_not_held' } });
    // The person's route is behind the browser token like every other session route.
    expect(await post('/session/estate-account-email', env)).toEqual({ status: 403, body: { error: 'csrf required' } });
  });
});
