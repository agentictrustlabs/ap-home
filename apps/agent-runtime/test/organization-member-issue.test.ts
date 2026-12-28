// Spec 470. The real harness invoker, PKH signing and verification. Simulated organization approvals,
// custody observations, private standing, reservation and grant-backed stores. No network access.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { recoverAddress, type Address, type Hex } from 'viem';
import { hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import {
  accountAnchorCommitment, accountCredentialBody, accountDigest, accountSubjectChallenge, encodeAccountObject,
  formatDidPkhEip155, newAccountAnchorSalt, secureAccountBody, verifyAccountCredential, verifyAccountSubjectControl,
  type AccountAgreementPins, type AccountExchangePorts,
} from '@agenticprimitives/verifiable-credentials/account';
import { harnessInvoker, type HarnessDeps, type HarnessEnv } from '../src/harness-run.js';
import { credentialRequestInvoker } from '../src/credential-request.js';
import { credentialIssueInvoker } from '../src/credential-issue.js';
import { membershipRecord, membershipRecordKey } from '../src/org-membership-record.js';
import type { OrganizationMemberIssuer } from '../src/organization-member-issue.js';

const address = (n: number): Address => `0x${String(n).repeat(40)}`;
const org = address(1), member = address(2), steward = address(3), estate = address(4), manager = address(5);
const chainId = 31337, now = 1800000000;
const issuer = formatDidPkhEip155({ chainId, address: org });
const subject = formatDidPkhEip155({ chainId, address: member });
const organization = `eip155:${chainId}:${org}`;
const definitionDigest = accountDigest({ type: 'OrganizationMember' });
const env = { CHAIN_ID: String(chainId), DELEGATION_MANAGER: manager } as HarnessEnv;
const wire: Delegation = { delegator: org, delegate: address(6), authority: ROOT_AUTHORITY, salt: 1n, caveats: [], signature: '0x' };
const ref = hashDelegation(wire, chainId, manager);
const ctx = { step: { id: 's1' }, index: 0, supplied: [], intent: {} } as never;

const published = { accountSubjectChallenge, secureAccountBody, verifyAccountSubjectControl, accountCredentialBody, verifyAccountCredential };
const core = process.env.AP_ISSUER_CORE;
async function world(suite = published, accountProfile = 'ap-account-v1') {
  const { accountSubjectChallenge, secureAccountBody, verifyAccountSubjectControl, accountCredentialBody, verifyAccountCredential } = suite;
  const method = accountProfile === 'ap-sa-v1' ? 'sa' : 'pkh';
  const issuer = `did:${method}:${organization}`, subject = `did:${method}:eip155:${chainId}:${member}`;
  const policyDigest = accountDigest({ issuer, organization, authority: 'direct' });
  const agreement: AccountAgreementPins = {
    chainId, digest: accountDigest({ definitionDigest, policyDigest }), termsContext: 'urn:ap:test:terms',
    clockSkewSeconds: 0, maxHeadAgeSeconds: 10, maxSubjectControlSeconds: 60, maxAnchorDelaySeconds: 60,
    definitions: [{ credentialType: 'OrganizationMember', claims: ['organization', 'member'], definitionDigest, policyDigest,
      acceptsClaims: (c) => c.organization === organization && c.member === true }],
  };

  const memberKey = privateKeyToAccount(generatePrivateKey()), orgKey = privateKeyToAccount(generatePrivateKey());
  const block = { number: 10n, hash: newAccountAnchorSalt(), timestamp: now };
  const challenge = accountSubjectChallenge({ issuer, subject, agreement, definitionDigest, now });
  const proof = await secureAccountBody('ApSubjectControlV1', challenge, agreement.digest, {
    did: subject, custodyEpoch: 0, signTypedData: t => memberKey.signTypedData(t),
  });
  const requestDigest = accountDigest(proof);
  const args = { org, member, requestDigest, accountProfile };
  const state = {
    time: now, approvals: 0, signatures: 0, receipts: true, delivery: true, pending: false, challengeUsed: false,
    evidence: {} as Record<string, unknown>, roster: membershipRecord({ org, member, now: () => new Date((now - 10) * 1000).toISOString() }),
    tamper: (value: string) => value,
  };
  const accounts: AccountExchangePorts['accounts'] = {
    async readAccountSignature(q) {
      const key = q.address === member ? memberKey : q.address === org ? orgKey : null;
      return { kind: 'smart-agent', custodyEpoch: 0, block,
        signatureValid: !!key && await recoverAddress({ hash: q.digest, signature: q.signature }) === key.address };
    },
  };
  const receipts = new Map<string, unknown>(), vault = new Map<string, string>();
  let commitment: Hex | undefined;
  const verification: AccountExchangePorts = {
    now: () => state.time, accounts,
    async consumeChallenge(q) {
      if (q.nonce !== challenge.nonce || state.challengeUsed) return { kind: 'refused' };
      state.challengeUsed = true;
      return { kind: 'consumed' };
    },
    async issuerTrust(q) { return q.issuer === issuer ? { kind: 'trusted' } : { kind: 'untrusted', reason: 'issuer' }; },
    async issuanceAnchor(q) { return q.commitment === commitment ? { kind: 'anchored', block } : { kind: 'absent' }; },
    async status() { return { kind: 'clear', block }; },
  };
  let delivery: Promise<{ reservation: string; bindingDigest: string; credential: string; opening: string }> | undefined;
  const provider: OrganizationMemberIssuer = {
    now: () => state.time,
    async authorize(scope) {
      if (scope.mandateDigest !== ref || scope.steward !== steward || scope.issuer !== issuer || scope.requestDigest !== requestDigest ||
          scope.profile !== accountProfile || scope.subject !== subject) return null;
      state.approvals++;
      return { scopeDigest: accountDigest(scope), agreementDigest: agreement.digest, definitionDigest, policyDigest,
        approvalDigest: accountDigest({ steward, ref }), consentDigest: accountDigest({ requestDigest, subject }),
        membershipEpoch: 1, admissionDigest: accountDigest({ approval: 1 }), acceptanceDigest: accountDigest({ consent: 1 }),
        controlDigest: requestDigest, observedAt: now, freshUntil: now + 60, membershipUntil: now + 3600,
        credentialValidFrom: now, credentialValidUntil: now + 1800, ...state.evidence };
    },
    async issueOrResume(order) {
      delivery ??= (async () => {
        const control = await verifyAccountSubjectControl({ statement: encodeAccountObject(proof), challenge, agreement, ports: verification });
        if (control.result !== 'valid') throw Error('control missing');
        const body = accountCredentialBody({ issuer, subject, agreement, definitionDigest,
          claims: { organization, member: true }, validFrom: order.credentialValidFrom, validUntil: order.credentialValidUntil });
        const credential = await secureAccountBody('ApCredentialV1', body, agreement.digest, {
          did: issuer, custodyEpoch: 0, signTypedData: t => orgKey.signTypedData(t),
        });
        const opening = newAccountAnchorSalt();
        commitment = accountAnchorCommitment({ agreementDigest: agreement.digest, salt: opening, issuer, securedDigest: accountDigest(credential) });
        state.signatures++;
        return { reservation: order.reservation, bindingDigest: order.bindingDigest, credential: encodeAccountObject(credential), opening };
      })();
      const got = await delivery;
      return state.pending ? 'pending' : { ...got, credential: state.tamper(got.credential) };
    },
    verifyForHolder(order, pack) {
      return verifyAccountCredential({ credential: JSON.parse(pack.credential), issuer: order.issuer, subject: order.subject, agreement,
        definitionDigest, anchorSalt: pack.opening as Hex, ports: verification });
    },
    async receiveOnce(recipient, key, order, pack) {
      if (recipient !== member || !state.delivery || state.time >= order.freshUntil) return false;
      const original = JSON.stringify(pack);
      if (vault.has(key)) return vault.get(key) === original;
      vault.set(key, original);
      return true;
    },
  };
  const deps = {
    organizationMemberIssuer: provider,
    readSubjectRecord: vi.fn(async (owner: string, key: string) =>
      owner === org && key === membershipRecordKey(member) ? state.roster : null),
    writeSubjectRecord: vi.fn(async (owner: string, key: string, value: unknown) => {
      if (!state.receipts || owner !== org || !key.startsWith('credential.issued:')) return { ok: false };
      receipts.set(key, value);
      return { ok: true };
    }),
  };
  const run = (changes: Record<string, unknown> = {}, options: { noMandate?: boolean; noSteward?: boolean; unattended?: boolean } = {}) =>
    harnessInvoker(deps as unknown as HarnessDeps, env, options.noMandate ? null : { wire, ref }, vi.fn(), options.noSteward ? undefined : steward,
      undefined, undefined, org, undefined, options.unattended)('credential.issue', { ...args, ...changes }, ctx);
  return { state, deps, run, receipts, vault, provider, verification, proof };
}

// New membership requests select one account agreement before either party acts.
// A provider supplies a real signed test proof behind a private reference.
function memberRequests(proof: object) {
  const writes = new Map<string, Record<string, unknown>>();
  const requestDigest = accountDigest(proof);
  const deps = {
    memberRoleAt: vi.fn(async () => ({ membership: { admittedAt: '2026-10-16' }, ended: false })),
    organizationMemberRequester: {
      prepareOrResume: vi.fn(async (scope: object) => ({ scopeDigest: accountDigest(scope), requestDigest })),
    },
    survey: vi.fn(async () => { throw Error('Device paths must not run'); }),
    writeSubjectRecord: vi.fn(async (address: string, key: string, record: Record<string, unknown>, operation: string) => {
      if (address !== org || operation !== requestDigest) return { ok: false };
      writes.set(key, record);
      return { ok: true };
    }),
  };
  const ask = (extra: Record<string, unknown> = {}) =>
    harnessInvoker(deps as unknown as HarnessDeps, env, null, vi.fn(), member, undefined, undefined, member)(
      'credential.request', { org, credentialType: 'OrganizationMember', ...extra }, ctx);
  return { ask, deps, writes, requestDigest };
}

describe('one PKH organization membership by default', () => {
  it('binds the request, issues once and resumes the same pending credential on explicit PKH retry', async () => {
    const w = await world();
    const r = memberRequests(w.proof);
    const reply = await r.ask();
    expect(reply).toMatchObject({ requested: true, accountProfile: 'ap-account-v1' });
    expect(JSON.stringify(reply)).not.toContain('0x');
    expect(await r.ask({ accountProfile: 'ap-account-v1' })).toMatchObject({ requested: true });
    const approvals = r.deps.organizationMemberRequester.prepareOrResume.mock.calls;
    expect(approvals[0]).toEqual([{ profile: 'ap-account-v1', issuer, subject, organization, credentialType: 'OrganizationMember' }]);
    expect(approvals[1]).toEqual(approvals[0]);
    expect(r.deps.survey).not.toHaveBeenCalled();
    expect(r.writes.size).toBe(1);
    const record = r.writes.get(`credential.request:organization:ap-account-v1:${member}`)!;
    expect(record).toEqual({ type: 'ap.organization-member-request.v1', org, member, accountProfile: 'ap-account-v1', requestDigest: r.requestDigest });
    expect(w.state.signatures).toBe(0);
    const resume = vi.spyOn(w.provider, 'issueOrResume');
    const issue = harnessInvoker(w.deps as unknown as HarnessDeps, env, { wire, ref }, vi.fn(), steward, undefined, undefined, org);
    const args = { org, member, requestDigest: record.requestDigest };
    w.state.pending = true;
    expect(await issue('credential.issue', args, ctx)).toMatchObject({ pending: true });
    w.state.pending = false;
    const completed = await Promise.all([
      issue('credential.issue', args, ctx),
      issue('credential.issue', { ...args, accountProfile: 'ap-account-v1' }, ctx),
    ]);
    for (const reply of completed) expect(reply).toMatchObject({ issued: true, delivered: true });
    expect(new Set(resume.mock.calls.map(([order]) => order.reservation)).size).toBe(1);
    expect(new Set(resume.mock.calls.map(([order]) => order.bindingDigest)).size).toBe(1);
    expect(w.state.signatures).toBe(1);
    expect(w.vault.size).toBe(1);
    expect(w.receipts.size).toBe(1);
    const [key, value] = [...w.vault.entries()][0]!;
    const vc = JSON.parse(JSON.parse(value).credential);
    expect(key).toBe(`credential.received:organization:ap-account-v1:${accountDigest(vc)}`);
    expect(vc).toMatchObject({ issuer, credentialSubject: { id: subject, organization, member: true },
      proof: { type: 'ApAccountProofV1' } });
  });
  it('keeps an incompatible request out of both issuance paths', async () => {
    const w = await world(published, 'ap-account-v1');
    const issue = harnessInvoker(w.deps as unknown as HarnessDeps, env, { wire, ref }, vi.fn(), steward);
    expect(await issue('credential.issue', { org, member, requestDigest: newAccountAnchorSalt() }, ctx))
      .toMatchObject({ code: 'account_approval_refused' });
    expect(w.state.signatures).toBe(0);
    expect(w.vault.size).toBe(0);
  });
  it('withholds the private request when standing or the consent binding fails', async () => {
    const w = await world();
    const r = memberRequests(w.proof);
    r.deps.memberRoleAt.mockResolvedValueOnce({ membership: { admittedAt: '2026-10-16' }, ended: true });
    expect(await r.ask()).toMatchObject({ code: 'not_a_member' });
    expect(r.deps.organizationMemberRequester.prepareOrResume).not.toHaveBeenCalled();
    r.deps.organizationMemberRequester.prepareOrResume.mockResolvedValueOnce({ scopeDigest: newAccountAnchorSalt(), requestDigest: r.requestDigest });
    expect(await r.ask()).toMatchObject({ code: 'account_request_refused' });
    r.deps.organizationMemberRequester.prepareOrResume.mockRejectedValueOnce(new Error('private control details'));
    expect(JSON.stringify(await r.ask())).not.toContain('private control details');
    expect(r.writes.size).toBe(0);
    expect(r.deps.survey).not.toHaveBeenCalled();
  });
  it('does not use OpenAC when account providers are missing', async () => {
    const survey = vi.fn(), readSubjectRecord = vi.fn(), writeSubjectRecord = vi.fn();
    const deps = { credentialIssuer: {}, memberRoleAt: vi.fn(), survey, readSubjectRecord, writeSubjectRecord } as unknown as HarnessDeps;
    const args = { org, credentialType: 'OrganizationMember' };
    const ask = harnessInvoker(deps, env, null, vi.fn(), member);
    const issue = harnessInvoker(deps, env, { wire, ref }, vi.fn(), steward);
    expect(await ask('credential.request', args, ctx)).toMatchObject({ code: 'account_request_unconfigured' });
    expect(await issue('credential.issue', { org, member, requestDigest: newAccountAnchorSalt() }, ctx)).toMatchObject({ code: 'account_issue_unconfigured' });
    expect(await credentialRequestInvoker({ survey } as never, member)('credential.request', args, ctx)).toHaveProperty('refused');
    for (const port of [survey, readSubjectRecord, writeSubjectRecord]) expect(port).not.toHaveBeenCalled();
  });
  it('rejects invalid explicit profiles and mixed arguments before any request', async () => {
    const w = await world();
    const r = memberRequests(w.proof);
    for (const args of [{ accountProfile: undefined }, { accountProfile: null }, { accountProfile: 'did:web' },
      { accountProfile: '' }, { credentialType: 'membership', accountProfile: 'ap-sa-v1' },
      { org: member }, { deviceKey: {} }, { requestDigest: newAccountAnchorSalt() }]) {
      expect(await r.ask(args)).toMatchObject({ code: 'account_request_invalid' });
    }
    expect(r.deps.memberRoleAt).not.toHaveBeenCalled();
    expect(r.deps.survey).not.toHaveBeenCalled();
    expect(r.writes.size).toBe(0);
  });
});

describe('organization agent issues a direct account membership', () => {
  if (core) it('uses the built Smart Agent suite to issue and independently verify an SA credential', async () => {
    const path = pathToFileURL(resolve(core, 'packages/verifiable-credentials/dist/account.js'));
    const { selectAccountExchange } = await import(/* @vite-ignore */ path.href);
    const sa = selectAccountExchange('sa');
    expect(sa.profile).toBe('ap-sa-v1');
    const w = await world(sa, sa.profile);
    const r = memberRequests(w.proof);
    expect(await r.ask({ accountProfile: sa.profile })).toMatchObject({ requested: true, accountProfile: sa.profile });
    expect(r.deps.organizationMemberRequester.prepareOrResume.mock.calls[0]![0]).toMatchObject({
      issuer: 'did:sa:' + organization, subject: `did:sa:eip155:${chainId}:${member}`,
    });
    const issue = harnessInvoker(w.deps as unknown as HarnessDeps, env, { wire, ref }, vi.fn(), steward);
    expect(await issue('credential.issue', { org, member, requestDigest: r.requestDigest }, ctx))
      .toMatchObject({ code: 'account_approval_refused' });
    expect(w.state.signatures).toBe(0);
    expect(await w.run()).toMatchObject({ delivered: true });
    const [key, data] = [...w.vault.entries()][0]!;
    expect(key).toContain(':ap-sa-v1:');
    expect(JSON.parse(JSON.parse(data).credential)).toMatchObject({
      issuer: 'did:sa:' + organization,
      credentialSubject: { organization, member: true, id: `did:sa:eip155:${chainId}:${member}` },
      proof: { type: 'ApSmartAgentProofV1', verificationMethod: 'did:sa:' + organization + '#account' },
    });
    w.verification.issuerTrust = async () => ({ kind: 'untrusted', reason: 'withdrawn' });
    expect(await w.run()).toMatchObject({ code: 'account_verification_failed' });
  });

  it('refuses unbound account variants at the OpenAC entry point before a roster read', async () => {
    const readRecord = vi.fn();
    const issue = credentialIssueInvoker({ readRecord } as never, org, steward);
    for (const arg of [{ accountProfile: '' }, { profile: 'ap-account-v1' }, { requestDigest: undefined }, { credentialType: 'OrganizationMember' }]) {
      expect(await issue('credential.issue', { org, member, ...arg }, ctx)).toMatchObject({ code: 'credential_issue_arguments' });
    }
    expect(readRecord).not.toHaveBeenCalled();
  });

  it.each(['approvalDigest', 'consentDigest', 'agreementDigest', 'admissionDigest', 'acceptanceDigest', 'controlDigest', 'policyDigest'])(
    'refuses changed %s on the original private reservation', async field => {
      const w = await world();
      w.state.pending = true;
      expect(await w.run()).toMatchObject({ pending: true });
      w.state.evidence[field] = newAccountAnchorSalt();
      w.state.pending = false;
      expect(await w.run()).toMatchObject({ code: 'account_issue_refused' });
      expect(w.state.signatures).toBe(1);
      expect(w.vault.size).toBe(0);
    });

  it.each([
    { credentialValidFrom: now - 11 }, { credentialValidFrom: now + 1 }, { credentialValidFrom: undefined },
    { credentialValidUntil: now + 3601 }, { credentialValidUntil: now }, { credentialValidUntil: now - 1 },
    { credentialValidUntil: now + 10.5 }, { credentialValidUntil: undefined },
  ])('refuses an unauthorized lifetime before signing %j', async change => {
    const w = await world();
    w.state.evidence = change;
    expect(await w.run()).toHaveProperty('refused');
    expect(w.state.signatures).toBe(0);
    expect(w.vault.size).toBe(0);
  });

  it.each([{ credentialValidFrom: now - 1 }, { credentialValidUntil: now + 1799 }])(
    'preserves the original approved times on a pending reservation %j', async change => {
      const w = await world();
      w.state.pending = true;
      expect(await w.run()).toMatchObject({ pending: true });
      w.state.evidence = change;
      w.state.pending = false;
      expect(await w.run()).toMatchObject({ code: 'account_issue_refused' });
      expect(w.state.signatures).toBe(1);
      expect(w.vault.size).toBe(0);
    });

  it.each([
    ['validFrom', now - 1], ['validUntil', now + 1799], ['validUntil', now + 1801], ['validUntil', now + 3601],
  ] as const)('rejects substituted %s at %d before forwarding signed bytes', async (field, at) => {
    const w = await world();
    const verify = vi.spyOn(w.provider, 'verifyForHolder');
    const replacement = new Date(at * 1000).toISOString().replace('.000Z', 'Z');
    w.state.tamper = original => encodeAccountObject({ ...JSON.parse(original), [field]: replacement });
    expect(await w.run()).toMatchObject({ code: 'account_credential_mismatch' });
    expect(verify).not.toHaveBeenCalled();
    expect(w.vault.size).toBe(0);
  });

  it('refreshes the observation after publication without extending or replacing the approved credential', async () => {
    const w = await world();
    w.state.pending = true;
    expect(await w.run()).toMatchObject({ pending: true });
    w.state.pending = false;
    w.state.time = now + 65;
    expect(await w.run()).toMatchObject({ code: 'account_approval_stale' });
    w.state.evidence = { observedAt: now + 65, freshUntil: now + 125 };
    expect(await w.run()).toMatchObject({ delivered: true });
    expect(w.state.signatures).toBe(1);
    const stored = JSON.parse([...w.vault.values()][0]!);
    expect(JSON.parse(stored.credential)).toMatchObject({
      validFrom: new Date(now * 1000).toISOString().replace('.000Z', 'Z'),
      validUntil: new Date((now + 1800) * 1000).toISOString().replace('.000Z', 'Z'),
    });
  });

  it('ends delivery at the credential expiry while the issuer observation remains fresh', async () => {
    const w = await world();
    w.state.evidence = { credentialValidUntil: now + 10 };
    const verify = w.provider.verifyForHolder;
    w.provider.verifyForHolder = async (...args) => {
      const result = await verify(...args);
      w.state.time += 10;
      return result;
    };
    expect(await w.run()).toMatchObject({ code: 'account_approval_stale' });
    expect(w.vault.size).toBe(0);
  });

  it('keeps the signed bytes and opening private across concurrent requests and retries', async () => {
    const w = await world();
    const verify = vi.spyOn(w.provider, 'verifyForHolder');
    const replicas = vi.spyOn(w.provider, 'receiveOnce');
    const replies = await Promise.all([w.run(), w.run(), w.run()]);
    for (const reply of replies) expect(reply).toMatchObject({ delivered: true, issued: true });
    expect(w.state.signatures).toBe(1);
    expect(w.state.challengeUsed).toBe(true);
    for (const calls of [verify.mock.calls, replicas.mock.calls]) {
      expect(JSON.stringify(calls)).not.toMatch(/reservation|admittedAt|admissionDigest|membershipEpoch|acceptanceDigest|steward/);
    }
    expect(w.vault.size).toBe(1);
    expect(w.receipts.size).toBe(1);
    const [key, value] = [...w.vault.entries()][0]!;
    const { credential, opening } = JSON.parse(value);
    const vc = JSON.parse(credential);
    expect(key).toBe(`credential.received:organization:ap-account-v1:${accountDigest(vc)}`);
    expect(vc.issuer).toBe(issuer);
    expect(vc.credentialSubject).toEqual({ id: subject, organization, member: true });
    expect(JSON.stringify(replies)).not.toContain('0x');
    expect(JSON.stringify([...w.receipts])).not.toContain(opening);
    expect(JSON.stringify([...w.receipts])).not.toContain('credentialSubject');
  });
  it('recovers pending publication, failed receipt and failed holder grant without a second signature', async () => {
    const w = await world();
    w.state.pending = true;
    expect(await w.run()).toMatchObject({ pending: true });
    w.state.pending = false;
    w.state.receipts = false;
    expect(await w.run()).toMatchObject({ code: 'account_receipt_refused' });
    w.state.receipts = true;
    w.state.delivery = false;
    expect(await w.run()).toMatchObject({ code: 'account_delivery_refused' });
    expect(w.vault.size).toBe(0);
    w.state.delivery = true;
    expect(await w.run()).toMatchObject({ delivered: true });
    expect(w.state.signatures).toBe(1);
  });
  it('requires a steward and the matching organization wire, with explicit account-only input', async () => {
    const w = await world();
    await expect(w.run({}, { noMandate: true })).rejects.toThrow(/requires a mandate/);
    await expect(w.run({}, { unattended: true })).rejects.toThrow(/steward/);
    for (const c of [{ org: estate }, { member: org }, { accountProfile: 'did:web' }, { requestDigest: undefined },
      { accountProfile: undefined }, { claims: { member: true } }, { deviceKey: {} }]) expect(await w.run(c)).toHaveProperty('refused');
    expect(await w.run({}, { noSteward: true })).toHaveProperty('refused');
    expect(w.deps.readSubjectRecord).not.toHaveBeenCalled();
    delete (w.deps as Partial<typeof w.deps>).organizationMemberIssuer;
    expect(await w.run()).toMatchObject({ code: 'account_issue_unconfigured' });
  });
  it('selects the SA profile explicitly and refuses a PKH delivery under it', async () => {
    const w = await world();
    expect(await w.run()).toMatchObject({ delivered: true });
    const original = w.provider.authorize;
    w.provider.authorize = async scope => {
      expect(scope.issuer).toBe('did:sa:' + organization);
      const approved = await original({ ...scope, profile: 'ap-account-v1', issuer, subject });
      return { ...approved!, scopeDigest: accountDigest(scope) };
    };
    const receive = vi.spyOn(w.provider, 'receiveOnce');
    const resume = w.provider.issueOrResume;
    w.provider.issueOrResume = async order => {
      const received = await resume(order);
      if (!received || received === 'pending') throw Error('missing delivery');
      return { ...received, reservation: order.reservation, bindingDigest: order.bindingDigest };
    };
    expect(await w.run({ accountProfile: 'ap-sa-v1' })).toMatchObject({ code: 'account_credential_mismatch' });
    expect(receive).not.toHaveBeenCalled();
  });
  it.each([{ organizationAgent: estate }, { memberAgent: steward }, { endedAt: '' }, { status: 'suspended' },
    { admittedAt: new Date((now + 1) * 1000).toISOString() }])('withholds issue on an inactive or mismatched roster %j', async change => {
    const w = await world();
    Object.assign(w.state.roster, change);
    expect(await w.run()).toHaveProperty('refused');
    expect(w.state.signatures).toBe(0);
  });
  it.each([{ scopeDigest: newAccountAnchorSalt() }, { acceptanceDigest: undefined }, { controlDigest: '' },
    { observedAt: now + 1 }, { freshUntil: now }, { membershipUntil: now }])('withholds issue on bad approval %j', async change => {
    const w = await world();
    w.state.evidence = change;
    expect(await w.run()).toHaveProperty('refused');
    expect(w.state.signatures).toBe(0);
  });
  it('rejects a substituted request, reused control or expired approval', async () => {
    const w = await world();
    expect(await w.run({ requestDigest: newAccountAnchorSalt() })).toHaveProperty('refused');
    w.state.challengeUsed = true;
    expect(await w.run()).toHaveProperty('refused');
    expect(w.state.signatures).toBe(0);
    const slow = await world();
    const verify = slow.provider.verifyForHolder;
    slow.provider.verifyForHolder = async (...a) => { const d = await verify(...a); slow.state.time += 60; return d; };
    expect(await slow.run()).toMatchObject({ code: 'account_approval_stale' });
    expect(slow.vault.size).toBe(0);
  });
  it('withholds delivery for a wrong issuer, extra disclosure, unread standing or revocation', async () => {
    const w = await world();
    w.state.tamper = original => encodeAccountObject({ ...JSON.parse(original), issuer: formatDidPkhEip155({ chainId, address: estate }) });
    expect(await w.run()).toMatchObject({ code: 'account_credential_mismatch' });
    w.state.tamper = original => {
      const vc = JSON.parse(original);
      vc.credentialSubject.email = 'private';
      return encodeAccountObject(vc);
    };
    expect(await w.run()).toMatchObject({ code: 'account_credential_mismatch' });
    w.state.tamper = original => original;
    w.verification.status = async () => ({ kind: 'unread', reason: 'offline' });
    expect(await w.run()).toMatchObject({ code: 'account_verification_failed' });
    w.verification.status = async () => ({ kind: 'set' });
    expect(await w.run()).toMatchObject({ code: 'account_verification_failed' });
    expect(w.vault.size).toBe(0);
    expect(w.receipts.size).toBe(0);
  });
  it('redacts a private service failure', async () => {
    const w = await world();
    w.provider.issueOrResume = async () => { throw Error('private opening'); };
    const out = await w.run();
    expect(out).toHaveProperty('refused');
    expect(JSON.stringify(out)).not.toContain('private opening');
  });
});
