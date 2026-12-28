import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import {
  APPROVED_DIGEST_SENTINEL, CAPABILITY_RAR_TYPE, ROOT_AUTHORITY,
  buildDigestBindingCaveat, buildStandingWire, capabilityHandler, hashDelegation, signedStandingWire,
  type IssuanceStepV1, type Delegation,
} from '@agenticprimitives/delegation';
import {
  accountCredentialBody, accountDigest, accountProofDigest, accountProofTypedData, newAccountAnchorSalt as random,
} from '@agenticprimitives/verifiable-credentials/account';
import { boundMembershipAgreement } from '@ap-home/shared/membership-exchange';
import { jsonRpc, pinnedChainPort } from '@ap-home/shared/verified-chain';
import { deriveIssuanceChild } from '../src/evidence/issuance-standing.js';
import { verifiedBlockClient } from '../src/evidence/operator-chain.js';
import { membershipScope } from '../src/organization-member-profile.js';
import { membershipInstallationPlan } from '../src/organization-member-plan.js';
import { membershipAskMandates, membershipAskSettings } from '../src/organization-member-mandate.js';
import { agreement, pilot } from '../src/organization-member-providers.js';
import {
  createMembershipCustody, membershipCustodySettings, membershipGrantLedger, type MembershipCustodyPorts,
} from '../src/organization-member-custody.js';
import { fakeAccountChain, CHAIN_URL } from './helpers/account-email-chain.js';
import { testMembershipSql } from './organization-member-sql.js';
import type { MembershipSigningReceipt, MembershipSigningRequest } from '../src/organization-member-signing.js';

const addr = (x: string) => ('0x' + x.repeat(40)) as Address;
async function fixture() {
  const start = Math.floor(Date.now() / 1000);
  const chain = fakeAccountChain(start), db = new DatabaseSync(':memory:');
  onTestFinished(() => db.close());
  const { chainId, issuer: org, approvedHashRegistry, genesisHash, validator, custodyEpoch, delegationManager } = chain;
  const member = addr('7'), steward = addr('8'), actor = addr('6');
  const key = privateKeyToAccount(generatePrivateKey()), approver = key.address.toLowerCase() as Address;
  const enforcers = { delegationManager, digestBinding: addr('b'), timestamp: addr('c'), allowedMethods: addr('d'),
    allowedTargets: addr('e'), value: addr('f') };
  const identity = membershipScope(chainId, org, member, 'ap-account-v1');
  const { organization, issuer, subject, credentialType } = identity;
  const definitionDigest = random(), policyDigest = random(), agreementDigest = random();
  const profile = pilot.parse({ type: 'ap.organization-member-pilot.v1', profile: identity.profile, org, chainId,
    definitionDigest, policyDigest, agreementDigest, maxHeadAgeSeconds: 15, maxAnchorDelaySeconds: 40,
    participants: [accountDigest(identity)], validFrom: start, validUntil: start + 1800, termsContext: 'urn:example:membership' });
  const scope = { ...identity, steward, requestDigest: random(), mandateDigest: random(), admittedAt: new Date((start - 60) * 1000).toISOString() };
  const evidence = { definitionDigest, policyDigest, agreementDigest, scopeDigest: accountDigest(scope),
    approvalDigest: random(), consentDigest: random(), admissionDigest: random(), acceptanceDigest: random(), controlDigest: random(),
    membershipEpoch: 2, membershipUntil: start + 3600, credentialValidFrom: start, credentialValidUntil: start + 1800 };
  const reservation = accountDigest({ organization, member, membershipEpoch: 2, profile: identity.profile, type: credentialType });
  const bindingDigest = accountDigest({ reservation, evidence });
  const order = { ...scope, ...evidence, reservation, bindingDigest, observedAt: start, freshUntil: start + 60 };
  const body = accountCredentialBody({ issuer, subject, definitionDigest, agreement: agreement(profile, organization),
    claims: { member: true, organization }, validFrom: start, validUntil: start + 1800 });
  const typed = accountProofTypedData('ApCredentialV1', body, { signer: issuer, agreementDigest }, custodyEpoch);
  const operation = accountDigest({ purpose: 'ap.organization-member-signing.v1', reservation });
  const request: MembershipSigningRequest = { order, body, typed, operation, digest: accountProofDigest(typed), deadline: order.freshUntil };
  const allocation = { salt: random(), handles: {
    revocation: body.credentialStatus[0].handle, suspension: body.credentialStatus[1].handle,
  } };
  const issuerKeyId = 'issuer-key:account:organization:test-church', audience = 'test-membership';
  const install = (ruleIds = ['organization-membership-v1']) => signedStandingWire(buildStandingWire({
    chainId, delegationManager, enforcers, template: 'organization-membership', capability: 'credential.issue',
    issuance: { types: [{ credentialTypeDigest: definitionDigest, policyDigest }], issuerKeyIds: [issuerKeyId], audiences: [audience], ruleIds },
    delegator: org, delegate: approver, validForSeconds: 3600,
  }).standing, APPROVED_DIGEST_SENTINEL);
  const standing = install();
  const config = { type: 'ap.organization-member-custody.v1', pilotDigest: accountDigest(profile), issuerKeyId, audience,
    custodyEpoch, actor, approver, enforcers, tenantId: 'church', approvedHashRegistry, validator, genesisHash, townEpoch: 'ep_test', standing };
  const parse = (extra: object = {}) => membershipCustodySettings(JSON.stringify(profile), JSON.stringify({ ...config, ...extra }));
  const settings = parse();
  await chain.approve(settings.standingHash, true);
  const child = (step: IssuanceStepV1) => deriveIssuanceChild(standing, { actor, step, now: chain.now() },
    hash => key.sign({ hash }));
  let granted: Awaited<ReturnType<typeof child>> | null = null;
  const sql = testMembershipSql(() => db);
  const live = { yes: true }, receipts = new Map<string, MembershipSigningReceipt>();
  const device = {
    async lookup(_key: string, id: Hex) { return receipts.get(id) ?? { state: 'absent' as const }; },
    submit: vi.fn(async (_key: string, q: MembershipSigningRequest) => {
      const receipt = { state: 'signed' as const, digest: q.digest, signature: await chain.custodian.sign({ hash: q.digest }) };
      receipts.set(q.operation, receipt);
      return receipt;
    }),
  };
  const ports: MembershipCustodyPorts = {
    uses: membershipGrantLedger(sql), now: chain.now, device,
    async head() {
      const rpc = jsonRpc(CHAIN_URL, async (_, o) => Response.json(await chain.rpc(JSON.parse(String(o?.body)))));
      return verifiedBlockClient(pinnedChainPort({ rpc, chainId, epoch: 'ep_test', finality: chain.finality }));
    },
    async revalidate() { return live.yes ? { reservation, bindingDigest, freshUntil: order.freshUntil, slots: { revocation: 1, suspension: 2 } } : null; },
    async allocation() { return allocation; },
    async claims() { return { organization, member: true }; },
    async grant(_, step) {
      granted ??= await child(step);
      return granted.ok ? granted.wire : null;
    },
  };
  return { parse, config, settings, profile, install, request, operation, allocation, issuer, chain, ports, device, sql, child, live,
    custody: createMembershipCustody(settings, ports) };
}

it('checks the church issuance wire and a signed one-use child for the exact body on each device release', async () => {
  const { custody, chain, issuer, operation, request, device, settings, sql, live } = await fixture();
  expect(await custody.epoch(issuer)).toBe(1);
  expect(await custody.lookup(operation, request)).toEqual({ state: 'absent' });
  const receipt = await custody.submit(request);
  expect(receipt).toMatchObject({ state: 'signed', digest: request.digest });
  expect(await custody.lookup(operation, request)).toEqual(receipt);
  expect(device.submit).toHaveBeenCalledTimes(1);
  expect(sql.exec('SELECT operation FROM membership_grant_uses')).toEqual([{ operation }]);
  live.yes = false;
  expect(await custody.lookup(operation, request)).toEqual({ state: 'refused' });
  live.yes = true;
  chain.state.revoked.add(settings.standingHash);
  expect(await custody.lookup(operation, request)).toEqual({ state: 'refused' });
  expect(await custody.submit(request)).toEqual({ state: 'refused' });
  chain.state.revoked.clear();
  chain.state.epoch++;
  expect(await custody.epoch(issuer)).toBeNull();
  expect(await custody.submit(request)).toEqual({ state: 'refused' });
  expect(device.submit).toHaveBeenCalledTimes(1);
});

it('rejects another rule, actor, credential digest, status allocation, deadline and grant substitution', async () => {
  const { parse, install, custody, device, request, ports, child, allocation } = await fixture();
  for (const bad of [
    { standing: install(['mailbox-challenge-v1']) }, { standing: install(['organization-membership-v1', 'mailbox-challenge-v1']) },
    { pilotDigest: random() }, { audience: 'other' }, { approver: addr('6') }, { actor: addr('1') },
  ]) expect(() => parse(bad)).toThrow('membership_custody_unconfigured');
  for (const change of [
    { operation: random() }, { digest: random() }, { deadline: request.order.observedAt },
    { body: { ...request.body, extra: true } }, { typed: { ...request.typed, extra: true } },
  ]) expect(await custody.submit({ ...request, ...change })).toEqual({ state: 'refused' });
  const real = ports.grant;
  ports.grant = async (_, step) => {
    const wrong = await child({ ...step, credentialDigest: random() });
    return wrong.ok ? wrong.wire : null;
  };
  expect(await custody.submit(request)).toEqual({ state: 'refused' });
  ports.grant = real;
  allocation.handles.suspension = random();
  expect(await custody.submit(request)).toEqual({ state: 'refused' });
  expect(device.submit).not.toHaveBeenCalled();
});

it('withholds the response if the church withdraws approval inside the signing call', async () => {
  const { live, custody, device, request } = await fixture();
  const real = device.submit.getMockImplementation()!;
  device.submit.mockImplementationOnce(async (key, q) => { live.yes = false; return real(key, q); });
  expect(await custody.submit(request)).toEqual({ state: 'refused' });
  expect(device.submit).toHaveBeenCalledOnce();
});

it('plans seven private workers and rejects cross-role bindings, mismatched pins and unserviceable clocks', async () => {
  const { config, profile, chain } = await fixture();
  const roles = ['church', 'holder', 'signer', 'decisions'] as const;
  const sources = Object.fromEntries(roles.map(role => [role, {
    type: 'ap.organization-member-source.v1', role, chainId: chain.chainId, townEpoch: config.townEpoch,
    genesisHash: chain.genesisHash, approvedAccounts: chain.approvedAccounts, pilotDigest: accountDigest(profile),
  }]));
  const schedule = { agreementDigest: profile.agreementDigest, firstSlot: chain.now() + 20, intervalSeconds: 30,
    maxAnchorDelaySeconds: 10, maxCredentialDelaySeconds: 40, treeDepth: 3 };
  const services = { home: 'test-home', finality: 'test-finality', evidence: 'test-evidence', approver: 'test-approver',
    device: 'test-device', station: 'test-station', allocation: 'test-allocation', observer: 'test-observer',
    batches: 'test-batches', records: Object.fromEntries(roles.map(role => [role, 'test-records-' + role])) };
  const ask = { type: 'ap.organization-member-ask.v1', pilotDigest: config.pilotDigest,
    chainId: profile.chainId, genesisHash: config.genesisHash, townEpoch: config.townEpoch,
    actor: addr('5'), enforcers: config.enforcers, validator: config.validator, tenantId: config.tenantId };
  const check = (override: object = {}) => membershipInstallationPlan({ pilot: profile, grant: config, ask, sources,
    schedule, prefix: 'test-membership', services, automaticDelivery: false, ...override }, chain.now());
  const plan = check();
  expect(plan.workers).toHaveLength(7);
  expect(plan.stationBindings).toMatchObject([{ binding: 'PUBLICATION_CHECK', entrypoint: 'MembershipPublicationCheck' }]);
  expect(JSON.stringify(plan.homeBindings)).not.toContain('MembershipPublicationCheck');
  expect(JSON.stringify(plan)).not.toContain('ORGANIZATION_MEMBER_BOUND_HOLDER');
  const boundHolder = { profile: 'ap-bound-holder-v1', baseAgreementDigest: profile.agreementDigest, policyDigest: random() };
  const agreementDigest = boundMembershipAgreement(boundHolder);
  const next = { ...profile, boundHolder, agreementDigest }, pilotDigest = accountDigest(next);
  const revision = {
    pilot: next, grant: { ...config, pilotDigest }, ask: { ...ask, pilotDigest }, schedule: { ...schedule, agreementDigest },
    sources: Object.fromEntries(roles.map(role => [role, { ...sources[role], pilotDigest }])),
  };
  const boundHolders = Object.fromEntries([...roles, 'home', 'issuer'].map(role => [role, 'test-reader-' + role]));
  const installed = JSON.stringify(check({ ...revision, services: { ...services, boundHolders } }));
  expect(installed.match(/ORGANIZATION_MEMBER_BOUND_HOLDER/g)).toHaveLength(6);
  for (const secret of [agreementDigest, boundHolder.policyDigest, profile.org, profile.agreementDigest])
    expect(installed).not.toContain(secret);
  for (const bad of [
    revision, { services: { ...services, boundHolders } },
    { ...revision, services: { ...services, boundHolders: { ...boundHolders, issuer: services.device } } },
    { ...revision, services: { ...services, boundHolders: { ...boundHolders, home: undefined } } },
  ]) expect(() => check(bad)).toThrow('membership_plan_refused');
  expect(plan.workers.every(w => !w.workers_dev && !w.preview_urls && !w.routes.length)).toBe(true);
  const text = JSON.stringify(plan);
  for (const secret of [profile.org, config.approver, config.standing.ref, ...profile.participants, 'MembershipDeliveryRelease',
    'MembershipMaintenance']) expect(text).not.toContain(secret);
  expect(JSON.stringify(check({ automaticDelivery: true }))).toContain('MembershipDeliveryRelease');
  for (const bad of [
    { schedule: { ...schedule, intervalSeconds: 31 } }, { schedule: { ...schedule, agreementDigest: random() } },
    { services: { ...services, device: services.approver } }, { sources: { ...sources, church: sources.holder } },
    { sources: { ...sources, church: { ...sources.church, genesisHash: random() } } },
    { grant: { ...config, approver: profile.org } }, { automaticDelivery: 'yes' }, { extra: 'secret' },
  ]) expect(() => check(bad)).toThrow('membership_plan_refused');
});

it('binds the signed Ask wire to the actual review and rechecks its current plan and revocation', async () => {
  const { chain, profile, config, ports, request } = await fixture();
  const { enforcers, pilotDigest, validator, townEpoch, tenantId, genesisHash } = config;
  const { chainId, issuer: org, now, delegationManager } = chain;
  const actor = addr('5'), member = addr('7'), { steward, admittedAt, requestDigest } = request.order;
  const settings = membershipAskSettings.parse({ type: 'ap.organization-member-ask.v1', actor, tenantId,
    chainId, enforcers, pilotDigest, validator, townEpoch, genesisHash });
  const intentDigest = random(), planDigest = random();
  function mint(capability = 'credential.issue', plan = true) {
    const caveats = capabilityHandler.toCaveats({ type: CAPABILITY_RAR_TYPE, actions: [capability], intentDigest,
      validAfter: now() - 2, validUntil: now() + 600, locations: [org] }, enforcers);
    const grant: Delegation = { delegator: org, delegate: actor, authority: ROOT_AUTHORITY,
      salt: 55n, signature: APPROVED_DIGEST_SENTINEL,
      caveats: [...caveats, buildDigestBindingCaveat(enforcers.digestBinding, 'intent', intentDigest),
        ...(plan ? [buildDigestBindingCaveat(enforcers.digestBinding, 'plan', planDigest)] : [])] };
    return { mandateDigest: hashDelegation(grant, chainId, delegationManager), wire: { ...grant, salt: '55' } };
  }
  const { wire, mandateDigest } = mint();
  const scope = { ...membershipScope(chainId, org, member, profile.profile), steward, admittedAt, requestDigest, mandateDigest };
  const scopeDigest = accountDigest(scope), input = { org, member, steward, wire };
  const step = { wire, scopeDigest, mandateDigest, intentDigest, planDigest, capability: 'credential.issue',
    observedAt: now(), freshUntil: now() + 30 };
  const evidence = {
    bind: vi.fn(async () => ({ mandateDigest })), current: vi.fn(async () => step),
  };
  const service = membershipAskMandates(profile, settings, evidence, ports.head, chain.now);
  expect(await service.bindMandate(input)).toBeNull();
  expect(evidence.bind).not.toHaveBeenCalled();
  await chain.approve(mandateDigest, true);
  expect(await service.bindMandate(input)).toEqual({ mandateDigest });
  expect(evidence.bind).toHaveBeenCalledWith(expect.objectContaining({ member, steward, mandateDigest, planDigest, intentDigest }));
  expect(await service.readMandate(scope)).toMatchObject({ scopeDigest, mandateDigest, steward });
  evidence.current.mockResolvedValueOnce({ ...step, planDigest: random() });
  expect(await service.readMandate(scope)).toBeNull();
  expect(await service.readMandate({ ...scope, requestDigest: random() })).toBeNull();
  for (const other of [mint('credential.request'), mint('credential.issue', false)]) {
    await chain.approve(other.mandateDigest, true);
    expect(await service.bindMandate({ ...input, wire: other.wire })).toBeNull();
  }
  expect(evidence.bind).toHaveBeenCalledTimes(1);
  chain.state.revoked.add(mandateDigest);
  expect(await service.bindMandate(input)).toBeNull();
  expect(await service.readMandate(scope)).toBeNull();
});

it('checks the reservation again if approval is withdrawn while obtaining the child', async () => {
  const { ports, live, custody, device, request } = await fixture();
  const grant = ports.grant;
  ports.grant = async (q, step) => {
    const child = await grant(q, step);
    live.yes = false;
    return child;
  };
  expect(await custody.submit(request)).toEqual({ state: 'refused' });
  expect(device.submit).not.toHaveBeenCalled();
});
