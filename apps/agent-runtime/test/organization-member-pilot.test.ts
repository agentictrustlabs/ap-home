// Spec 470 T17, T19, T21, T23. Exercise a single credential through both Home acts and an independent workshop.
// Real local PKH accounts, P-256 holder, ERC-1271, private services and fixed-cadence batches.
// The in-process decision sources, protected key device, alarm clock and session grants are test fixtures.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { buildVaultRecordScopeCaveat, hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import {
  accountDigest, accountSubjectChallenge, encodeAccountObject,
  newAccountAnchorSalt, secureAccountBody, verifyAccountCredential,
} from '@agenticprimitives/verifiable-credentials/account';
import { harnessInvoker, type HarnessDeps, type HarnessEnv } from '../src/harness-run.js';
import { sqliteVault, vaultTools } from '../../vault/test/support/sqlite-vault.js';
import { realChainEnv } from './helpers/audit-store.js';
import { InteractionsDO, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { organizationMemberVault, MEMBER_VAULT_OP } from '../src/organization-member-vault.js';
import { membershipRecord, membershipRecordKey } from '../src/org-membership-record.js';
import { membershipScope } from '../src/organization-member-profile.js';
import { organizationMemberProviders, type OrganizationMemberEnv } from '../src/organization-member-providers.js';
import { runMembershipDelivery } from '../src/organization-member-delivery.js';
import { createMembershipDeliveryQueue, type MembershipDeliveryJob } from '../src/organization-member-outbox.js';
import { organizationMemberHolder, type OrganizationMemberConsent } from '../src/organization-member-holder.js';
import { testMembershipSql } from './organization-member-sql.js';
import { createOrganizationMemberAuthority, type MembershipOrder } from '../src/organization-member-authority.js';
import { organizationMemberConsentService } from '../src/organization-member-consent.js';
import { createOrganizationMemberSigner, type MembershipSigningReceipt } from '../src/organization-member-signing.js';
import { setupMembershipBatches } from './organization-member-batches.js';
import { organizationMemberAction } from '../src/organization-member-session.js';
import { pilotEnrollment } from './organization-member-pilot-enrollment.js';
import { prepareUndeployedMember } from './organization-member-predeployment.js';
import { exercisePrivateWorkshop } from './organization-member-private-workshop.js';
import { exerciseIndependentWorkshop } from './organization-member-independent.js';
import { exerciseMembershipWorkshop } from './organization-member-workshop.js';

const core = process.env.AP_ISSUER_CORE;
const fromCore = (file: string) => import(/* @vite-ignore */ pathToFileURL(resolve(core!, 'packages', file)).href);
const context = { step: { id: 'membership' }, index: 0, supplied: [], intent: {} } as never;

const samples: Array<Record<string, number>> = [];
const runs = process.env.AP_MEMBERSHIP_TIMINGS === '20' ? 20 : 1;
it.runIf(core).each(Array.from({ length: runs }, (_, n) => n + 1))(
  'delivers one church VC, then checks a fresh workshop presentation from the private vault (trial %i)',
  () => exercisePilot(false), 180000);
it.runIf(core)('delivers a published church VC after the original challenge expires without another steward action',
  () => exercisePilot(true), 180000);

it.runIf(core)('saves and presents before deployment, keeping the same church VC through passkey rotation',
  () => exercisePilot(false, true), 180000);

async function exercisePilot(automaticDelivery: boolean, beforeDeployment = false) {
  const { startLocalChain } = await fromCore('chain-state-viem/test/integration/local-chain.ts');
  const { guardNetwork } = await fromCore('chain-state-viem/test/integration/network-guard.ts');
  const { buildOrganizationMembership, directMembershipClaims } = await fromCore('organization/dist/index.js');
  const chain = await startLocalChain();
  const guard = guardNetwork(chain.pins.rpcUrl);
  const temp = mkdtempSync(join(tmpdir(), 'ap-membership-'));
  const ledger = (name: string) => testMembershipSql(() => new DatabaseSync(join(temp, name + '.sqlite')), true);
  try {
    const church = await chain.createAgent();
    const initial = beforeDeployment ? await prepareUndeployedMember(chain) : undefined;
    const maya = initial?.person ?? await chain.createAgent('passkey');
    const workshop = await chain.createAgent(), administrator = await chain.createAgent();
    const batch = await setupMembershipBatches({ chain, org: church, person: maya, partner: workshop,
      ...(initial ? { boundHolder: initial } : {}),
      workshopDatabase: join(temp, 'independent-workshop.sqlite'), sql: ledger('clock'), automaticDelivery });
    const { agreement, definitionDigest, policyDigest, accounts, issuerTrust, portsForOpening } = batch;
    const { chainId, termsContext, maxHeadAgeSeconds, maxAnchorDelaySeconds } = agreement;
    const now = batch.now;
    const t = now(), org = church.address.toLowerCase(), member = maya.address.toLowerCase();
    const steward = administrator.address.toLowerCase();
    const wire: Delegation = { delegator: org, delegate: steward, authority: ROOT_AUTHORITY, salt: 1n, caveats: [], signature: '0x' };
    const env = { CHAIN_ID: String(chainId), DELEGATION_MANAGER: chain.entryPoint } as HarnessEnv;
    const ref = hashDelegation(wire, chainId, chain.entryPoint);
    const profile = 'ap-account-v1', credentialType = 'OrganizationMember';
    const scope = membershipScope(chainId, org, member, profile);
    const { subject, issuer, organization } = scope, agreementDigest = agreement.digest;
    const pins = { definitionDigest, policyDigest, agreementDigest };
    const deployedPilot = { type: 'ap.organization-member-pilot.v1', profile, chainId, org, ...pins,
      termsContext, maxHeadAgeSeconds, maxAnchorDelaySeconds, validFrom: t, validUntil: t + 3600, participants: [accountDigest(scope)] };
    const pilot = batch.boundHolder ? { ...deployedPilot, boundHolder: batch.boundHolder } : deployedPilot;
    const plan = batch.boundHolder && initial ? { ...initial.descriptor, baseAgreementDigest: batch.boundHolder.baseAgreementDigest,
      policyDigest: batch.boundHolder.policyDigest } : undefined;
    const reader = initial && plan ? {
      ...initial.reader,
      async enrollment(q: { member: string; chainId: number; agreementDigest: string }) {
        return q.member === member && q.chainId === chainId && q.agreementDigest === agreementDigest ? plan : null;
      },
    } : undefined;
    const admittedAt = new Date((t - 30) * 1000).toISOString();
    const note = membershipRecord({ org, member, now: () => admittedAt });
    const { vault, sqlite } = sqliteVault();
    const churchStore = vaultTools(vault, org), holderStore = vaultTools(vault, member);
    const count = (owner: string) => sqlite.prepare('SELECT resource FROM vault_objects WHERE owner_address=?').all(owner).length;
    const readRecord = async (owner: string, recordType: string) => {
      if (owner !== org) return null;
      const answer = await churchStore('get_vault_record', { recordType });
      if (answer.body.ok !== true) throw Error('Missing church vault');
      return answer.body.data as object | null;
    };
    expect((await churchStore('set_vault_record', { recordType: membershipRecordKey(member), data: note })).body.ok).toBe(true);
    const challenge = accountSubjectChallenge({ issuer, subject, agreement, definitionDigest, now: t });
    const holder = initial ? { did: subject, custodyEpoch: 0, signTypedData: maya.custodian.sign } : await chain.signer(maya);
    const workshopSigner = await chain.signer(workshop);
    const requestDigest = newAccountAnchorSalt();
    const choice = automaticDelivery ? { delivery: 'after-publication' as const } : {};
    const consent: OrganizationMemberConsent = { ...choice, ...pins, member, org, chainId, profile, requestDigest,
      termsContext, maxHeadAgeSeconds, maxAnchorDelaySeconds, status: 'active', validFrom: t, validUntil: t + 1800, revision: 1 };
    const enrolled = plan && reader ? await pilotEnrollment({
      ports: { pilot: JSON.stringify(pilot), accounts, boundHolder: reader, now, readRecord },
      church: await chain.signer(church), administrator: await chain.signer(administrator), steward,
      sign: maya.custodian.signDigest, workshopDid: workshop.did, plan, mandateDigest: ref,
      admittedAt, challenge, consent,
    }) : undefined;
    const situation = enrolled?.situation ?? { admittedAt, membershipEpoch: 1, membershipUntil: t + 3600, status: 'active' as const,
      admissionDigest: newAccountAnchorSalt(), acceptanceDigest: newAccountAnchorSalt() };
    const admission = { membershipEpoch: situation.membershipEpoch, memberAcceptanceRef: situation.acceptanceDigest,
      organizationDecisionRef: situation.admissionDigest };
    const memberId = subject.slice('did:pkh:'.length);
    const membership = buildOrganizationMembership({
      id: 'sit_local_admission', memberAgent: memberId, organizationAgent: organization,
      body: { status: 'active', ...admission, enrollmentSource: { kind: 'application', applicationId: 'local' } },
      validity: { validFrom: admittedAt, validUntil: new Date(situation.membershipUntil * 1000).toISOString() },
    });
    const proof = enrolled ? undefined : await secureAccountBody('ApSubjectControlV1', challenge, agreementDigest, holder);
    const scopeDigest = accountDigest({ ...scope, requestDigest, steward, mandateDigest: ref, admittedAt });
    const approval = proof ? { ...choice, ...situation, ...pins, scopeDigest, controlDigest: accountDigest(proof),
      credentialValidFrom: t, credentialValidUntil: t + 1800, validFrom: t, validUntil: t + 600 } : null;
    let approved = false, consented = false, deliveryAllowed = false;
    let signatures = 0, controls = 0, writeAttempts = 0;
    let interrupted = !automaticDelivery, lostReceipt = true, lostSignature = !automaticDelivery;
    let sealedOrder: MembershipOrder | undefined;
    const receipts = new Map<string, MembershipSigningReceipt>();
    const service = organizationMemberConsentService({
      sql: ledger('holder'), now, pilot,
      evidence: {
        readAccountSignature: q => accounts.readAccountSignature(q), issuerTrust,
        async standing(o) { return { anchorSalt: portsForOpening(o).anchorSalt }; },
        issuanceAnchor: (o, q) => portsForOpening(o).ports.issuanceAnchor(q),
        status: (o, q) => portsForOpening(o).ports.status(q),
      },
      async readAuthorization(id) {
        if (enrolled) return enrolled.holder.readAuthorization(id);
        return consented && id === accountDigest(scope)
          ? { owner: member, scopeDigest: id, consent, situationDigest: accountDigest(situation) } : null;
      },
      async readSituation(target) {
        if (enrolled) return enrolled.holder.readSituation(target);
        return accountDigest(target) === accountDigest(scope)
          ? { scopeDigest: accountDigest(target), situation, observedAt: now(), freshUntil: now() + 60 } : null;
      },
    });
    const reopenChecks = () => createOrganizationMemberAuthority({
      ...(reader ? { boundHolder: reader } : {}),
      pilot: JSON.stringify(pilot), now, ledger: ledger('authority'), readRecord,
      async readSituation(target) {
        if (enrolled) return enrolled.church.readSituation(target);
        return { organization, subject, situation, observedAt: now(), freshUntil: now() + 60 };
      },
      async readApproval(target) {
        if (enrolled) return enrolled.church.readApproval(target);
        return approved && accountDigest(target) === scopeDigest ? approval : null;
      },
      async readMandate() {
        return approved ? { capability: 'credential.issue', organization, scopeDigest, mandateDigest: ref, steward,
          observedAt: now(), freshUntil: now() + 60 } : null;
      },
      consent: service.consentForSituation,
      async readControl(target) {
        if (enrolled) return enrolled.church.readControl(target);
        return proof ? { challenge, statement: encodeAccountObject(proof) } : null;
      },
      ...(enrolled && { confirmControl: enrolled.holder.confirmControl }),
      readAccountSignature: q => accounts.readAccountSignature(q), publication: batch.publication,
      deliveryOrder: batch.deliveryOrder,
    });
    const { authority, revalidate } = reopenChecks();
    batch.checkRelease(async (reservation, bindingDigest) => {
      if (!sealedOrder || sealedOrder.reservation !== reservation || sealedOrder.bindingDigest !== bindingDigest) return false;
      // This private publication check refreshes observations only. The signing
      // service must still reject the original, expired observation.
      if (now() >= sealedOrder.freshUntil && await revalidate(sealedOrder)) throw Error('Expired observation was accepted');
      return reopenChecks().currentPublication(sealedOrder);
    });
    const installed: Required<Omit<OrganizationMemberEnv, 'ORGANIZATION_MEMBER_BOUND_HOLDER'>> & OrganizationMemberEnv = {
      ...(reader ? { ORGANIZATION_MEMBER_BOUND_HOLDER: reader } : {}),
      ORGANIZATION_MEMBER_PILOT: JSON.stringify(pilot),
      ORGANIZATION_MEMBER_HOLDER: service,
      ORGANIZATION_MEMBER_AUTHORITY: {
        ...authority,
        async control(order) { controls++; return authority.control(order); },
        async reserve(order, nonce) {
          const result = await authority.reserve(order, nonce);
          if (result === 'reserved' && interrupted) { interrupted = false; throw Error('simulated restart after atomic consume'); }
          return result;
        },
      },
      ORGANIZATION_MEMBER_SIGNER: createOrganizationMemberSigner({
        sql: ledger('signer'), now, agreement, issuer, definitionDigest, accounts, revalidate,
        allocation: batch.allocation, save: batch.save, enqueue: batch.enqueue,
        async claims(order) {
          const direct = { organization, issuer: organization, issuerRole: 'organization', member: memberId };
          return directMembershipClaims({ ...admission, scope: direct, profile, membership, agreementDigest,
            credentialValidFrom: order.credentialValidFrom, credentialValidUntil: order.credentialValidUntil,
            observedAt: now(), now: now(), maxAgeSeconds: 60,
            approval: approved ? { ...direct, ...admission, ...(enrolled
              ? await enrolled.church.readApproval({ ...scope, requestDigest, steward, mandateDigest: ref, admittedAt })
              : approval), profile, credentialType } : null });
        },
        custody: {
          async epoch(did) { return did === issuer ? (await chain.signer(church)).custodyEpoch : null; },
          async lookup(operation) { return receipts.get(operation) ?? { state: 'absent' }; },
          async submit({ operation, order, digest, typed }) {
            if (receipts.has(operation) || !approved || !consented || !await revalidate(order)) return { state: 'refused' };
            sealedOrder = order;
            const signature = await (await chain.signer(church)).signTypedData(typed);
            signatures++;
            const receipt = { state: 'signed', digest, signature } as const;
            receipts.set(operation, receipt);
            if (lostSignature) { lostSignature = false; throw Error('simulated lost custody reply'); }
            return receipt;
          },
        },
      }),
    };
    // The actual in-Worker grant, single-writer and vault response checks. Only the storage transport
    // and session grant fixture are simulated. Advance this object's clock with the local chain.
    const audit = await realChainEnv();
    const marker = audit.env.A2A_INTERNAL_MARKER;
    const grant = (enabled: boolean) => {
      const groups = [{ server: 'demo-mcp', resources: Array.from<string>(REQUIRED_SCOPES), ops: ['read', 'write'] }];
      if (enabled) groups.push({ server: 'demo-mcp', resources: ['vault:credential.received:*'], ops: ['read', 'write'] });
      const cav = buildVaultRecordScopeCaveat(groups as never);
      return { delegator: member, delegate: steward, authority: ROOT_AUTHORITY,
        caveats: [{ enforcer: cav.enforcer, terms: cav.terms, args: '0x' }], salt: '0', signature: '0x' };
    };
    const state = new Map<string, unknown>();
    const owner = new InteractionsDO({
      id: { name: member },
      storage: { get: async (key: string) => key === 'state' ? { grant: grant(deliveryAllowed) } : state.get(key),
        put: async (k: string, v: unknown) => state.set(k, v) },
    } as never, { ...installed, ...env, ...audit.env } as never, {
      async erc1271() { return true; },
      async vaultTool(_grant, tool, args) {
        if (tool === 'set_vault_record' && ++writeAttempts === 1)
          return Response.json({ ok: false, code: 'rate-limited', error: 'auth failed' }, { status: 429 });
        const response = await holderStore(tool, args as Record<string, unknown>);
        if (tool === 'set_vault_record' && lostReceipt && response.body.ok === true) {
          lostReceipt = false;
          throw Error('simulated lost write acknowledgment');
        }
        return Response.json(response.body, { status: response.status });
      },
    });
    const local = async (who: string, op: string, body: unknown, internal = true) => {
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() * 1000);
      try {
        const response = await owner.fetch(new Request('https://do/interactions/' + who + '/' + op, {
          method: 'POST', headers: internal ? { 'x-ap-internal': marker } : {}, body: JSON.stringify(body),
        }));
        return await response.json() as Record<string, unknown>;
      } finally { clock.mockRestore(); }
    };
    const store = organizationMemberVault(local);
    async function writeSubjectRecord(owner: string, key: string, value: unknown, op: string) {
      if (owner !== org || !op || !/^credential\.(request:organization:|issued:)/.test(key) ||
          !value || typeof value !== 'object') return { ok: false };
      const prior = await readRecord(org, key);
      if (prior) return { ok: accountDigest(prior) === accountDigest(value) };
      return { ok: (await churchStore('set_vault_record', { recordType: key, data: value })).body.ok === true };
    }
    // Rebuild both runtime adapters for every call, including after each interrupted operation.
    function invoke(asSteward: boolean) {
      const providers = organizationMemberProviders(installed, chainId, readRecord, store, now);
      const deps = { ...providers, readSubjectRecord: readRecord,
        async memberRoleAt() { return { membership: note, ended: false }; },
        writeSubjectRecord,
      };
      return harnessInvoker(deps as unknown as HarnessDeps, env, asSteward ? { wire, ref } : null, vi.fn(),
        asSteward ? steward : member, undefined, undefined, asSteward ? org : member);
    }
    let command = { toolId: 'credential.request', args: { org, credentialType } };
    const ask = () => invoke(false)(command.toolId, command.args, context);
    const issue = (explicit = false) => invoke(true)('credential.issue', {
      org, member, credentialType, ...(explicit ? { accountProfile: profile } : {}),
    }, context);
    expect(await ask()).toHaveProperty('refused');
    if (enrolled) command = await enrolled.request();
    consented = true;
    const began = performance.now();
    const request = await ask();
    const requested = performance.now();
    expect(request).toMatchObject({ requested: true, accountProfile: profile });
    expect(JSON.stringify(request)).not.toContain(requestDigest);
    expect(await issue()).toHaveProperty('refused');
    expect(controls).toBe(0);
    if (enrolled) await enrolled.approve();
    approved = true;
    const signing = performance.now();
    if (automaticDelivery) {
      deliveryAllowed = true;
      expect(await issue()).toHaveProperty('pending', true);
      const premature = vi.fn(async () => true);
      expect(await batch.drain(premature)).toBe(0);
      expect(premature).not.toHaveBeenCalled();
    } else {
      expect(await issue()).toHaveProperty('refused');
      expect(signatures).toBe(0);
      // Move beyond the approval second without changing the exact credential start.
      await chain.later(1);
      expect(now()).toBeGreaterThan(t);
      expect(await issue()).toHaveProperty('refused');
      expect([lostSignature, signatures]).toEqual([false, 1]);
      // Two concurrent resumes race the same reserved order with implicit and explicit PKH.
      for (const answer of await Promise.all([issue(true), issue()])) expect(answer).toHaveProperty('pending', true);
      expect(await issue()).toHaveProperty('pending', true);
    }
    const signed = performance.now();
    expect(count(member)).toBe(0);
    const { credential, opening } = await batch.publish();
    const published = performance.now();

    let retrieving: number, delivered: number;
    if (automaticDelivery) {
      // Drop the signer's in-memory state and outlive its observation and subject challenge.
      // The queue has only the three digests. Reopen its SQL writer on every alarm.
      sealedOrder = undefined;
      await batch.publishEmpty();
      await chain.later(2);
      expect(now()).toBeGreaterThan(challenge.expires);
      let due = 0;
      const results: string[] = [];
      const reopenQueue = () => createMembershipDeliveryQueue({
        sql: ledger('delivery'), agreementDigest, now,
        async setAlarm(at) { due = at / 1000; },
        async deliver(job) {
          const result = await runMembershipDelivery(job, {
            now, chainId, pilot: JSON.stringify(pilot), readSubjectRecord: readRecord, writeSubjectRecord,
            source: {
              release: reopenChecks().refreshDelivery,
              current: reopenChecks().currentDelivery,
            },
            holder: organizationMemberHolder({
              now, consent: service.consent, readAccountSignature: service.readAccountSignature,
              issuerTrust: service.issuerTrust, standing: service.standing,
              issuanceAnchor: service.issuanceAnchor, status: service.status, ...store,
            }),
          });
          results.push(result);
          return result;
        },
      });
      const transfers: MembershipDeliveryJob[] = [];
      // Lose the first reply after durable enqueue. A second handoff must find the same job.
      expect(await batch.drain(async job => {
        transfers.push(job);
        await reopenQueue().enqueue(job);
        throw Error('simulated interrupted handoff');
      })).toBe(0);
      expect(transfers).toHaveLength(1);
      expect(reopenQueue().state(transfers[0]!)).toBe('pending');
      expect(await batch.drain(async job => {
        transfers.push(job);
        return reopenQueue().enqueue(job);
      })).toBe(1);
      expect(transfers).toEqual([transfers[0], transfers[0]]);
      const job = transfers[0]!;
      expect(Object.keys(job).sort()).toEqual(['agreementDigest', 'bindingDigest', 'reservation']);
      expect((await batch.deliveryOrder(job))!.freshUntil).toBeLessThanOrEqual(now());
      expect(due).toBe(now());
      expect(reopenQueue().state(job)).toBe('pending');
      await reopenQueue().alarm(); // Temporary failure at the member's vault.
      expect(results).toEqual(['retry']);
      expect([writeAttempts, count(member)]).toEqual([1, 0]);
      await chain.later(due - now());
      await reopenQueue().alarm(); // Committed, but the reply was lost.
      expect(results).toEqual(['retry', 'retry']);
      expect([writeAttempts, count(member)]).toEqual([2, 1]);
      await chain.later(due - now());
      retrieving = performance.now();
      await reopenQueue().alarm();
      delivered = performance.now();
      expect(results).toEqual(['retry', 'retry', 'delivered']);
      expect(reopenQueue().state(job)).toBe('delivered');
      expect(await reopenQueue().enqueue(job)).toBe(true);
      await reopenQueue().alarm();
      expect(results).toHaveLength(3);
      const index = JSON.stringify(ledger('delivery').exec('SELECT * FROM membership_deliveries'));
      for (const secret of [credential, opening, member, steward, requestDigest]) expect(index).not.toContain(secret);
    } else {
      expect(await issue()).toHaveProperty('code', 'account_delivery_refused');
      expect(writeAttempts).toBe(0);
      deliveryAllowed = true;
      expect(await issue()).toHaveProperty('code', 'account_delivery_refused');
      expect(writeAttempts).toBe(1);
      expect(count(member)).toBe(0);
      expect(await issue()).toHaveProperty('code', 'account_delivery_refused');
      expect(writeAttempts).toBe(2);
      expect(count(member)).toBe(1);
      retrieving = performance.now();
      const result = await issue();
      delivered = performance.now();
      expect(result).toMatchObject({ issued: true, delivered: true });
      expect(JSON.stringify(result)).not.toContain(opening);
    }
    expect([controls, signatures, count(member), count(org)]).toEqual([1, 1, 1, 3]);
    const key = 'credential.received:organization:' + profile + ':' + accountDigest(JSON.parse(credential));
    const saved = (await store.read(member, key))?.record;
    if (!saved) throw Error('Expected a grant-authorized vault receipt');
    const stored = sqlite.prepare('SELECT ciphertext_b64,wrapped_dek_b64,crypto_meta FROM vault_objects').all();
    expect(stored).toHaveLength(4);
    for (const secret of [credential, opening, requestDigest]) expect(JSON.stringify(stored).includes(secret)).toBe(false);
    for (const [op, payload] of [
      ['record.get', { recordType: key }], ['internal.coordination.vaultRead', { recordType: key }],
      ['internal.coordination.vaultQuery', { recordTypes: [key] }], ['internal.coordination.vaultWrite', { recordType: key, record: {} }],
    ] as const) expect((await local(member, op, payload)).ok).toBe(false);
    expect((await local(member, MEMBER_VAULT_OP, { action: 'read', key }, false)).ok).toBe(false);
    expect(saved.credential === credential && saved.opening === opening).toBe(true);

    const share = () => exerciseMembershipWorkshop({
      holder, workshopSigner, issuer, definitionDigest, agreement, delivery: saved, portsForOpening,
    });
    const timings = initial ? undefined : await share();
    let current = installed;
    const action = (command: object) => organizationMemberAction({
      ...current, CHAIN_ID: String(chainId), ORGANIZATION_MEMBER_WORKSHOP: workshop.did,
    }, member, command, local, now);
    const independent = () => exerciseIndependentWorkshop({
      action, key, issuer, holder: subject, workshopDid: workshop.did, chainId, agreementDigest,
      now, openWorkshop: () => batch.openWorkshop('deployed'), signTypedData: workshopSigner.signTypedData,
      sign: maya.custodian.signDigest, custodyEpoch: holder.custodyEpoch,
    });
    if (initial && plan) {
      expect(JSON.stringify(saved).includes(plan.factoryCalldata)).toBe(false);
      expect(JSON.stringify(audit.rows()).includes(plan.factoryCalldata)).toBe(false);
      await initial.unchanged();
      await exercisePrivateWorkshop({
        plan, action, key, issuer, holder: subject, workshopDid: workshop.did, agreementDigest, now,
        openWorkshop: batch.openWorkshop, signTypedData: workshopSigner.signTypedData,
        sign: maya.custodian.signDigest, unchanged: initial.unchanged, deploy: initial.deploy,
        async rotate() { Object.assign(maya, await chain.rotateCustodian(maya, 'passkey')); },
      });
      // Explicit local reconfiguration after observing the deployment and
      // replacement passkey. Never retry refused private messages as direct.
      const { ORGANIZATION_MEMBER_BOUND_HOLDER: _reader, ...direct } = installed;
      current = { ...direct, ORGANIZATION_MEMBER_PILOT: JSON.stringify(deployedPilot) };
      Object.assign(holder, await chain.signer(maya));
      expect(holder.custodyEpoch).toBeGreaterThan(0);
    }
    const initialWorkshop = await independent();
    const check = async () => {
      const evidence = portsForOpening(saved.opening, 'workshop');
      return verifyAccountCredential({ issuer, subject, definitionDigest, agreement,
        credential: JSON.parse(saved.credential), ...evidence });
    };
    const elapsed = now() - t;
    Object.assign(church, await chain.rotateCustodian(church));
    expect((await check()).result).toBe('valid');
    // Outlive the 15-second head limit before the next publication. Bulk reads alone restore freshness.
    await chain.later(16);
    expect((await check()).result).not.toBe('valid');
    await batch.refresh();
    expect((await check()).result).toBe('valid');
    await batch.change('suspend');
    expect((await check()).checks.suspension.outcome).toBe('failed');
    expect((await action({ action: 'check', key }))?.result).toBe('suspended');
    if (enrolled) expect(await issue()).toHaveProperty('refused');
    else if (!automaticDelivery) expect(await issue()).toHaveProperty('code', 'account_verification_failed');
    await batch.change('reinstate');
    expect((await check()).result).toBe('valid');
    // Original control has expired. Only the exact durable reservation may resume.
    expect(now()).toBeGreaterThanOrEqual(challenge.expires);
    // The original holder and church signatures no longer approve new deliveries after rotation.
    if (enrolled) expect(await issue(true)).toHaveProperty('refused');
    else if (!automaticDelivery) expect(await issue(true)).toMatchObject({ issued: true, delivered: true });
    const warm = await share();
    // Fresh release after issuer rotation and reinstatement, same vault object.
    const laterWorkshop = await independent();
    await batch.change('revoke');
    expect((await action({ action: 'check', key }))?.result).toBe('revoked');
    expect((await check()).checks.revocation.outcome).toBe('failed');
    await batch.change('reinstate');
    expect((await check()).checks.revocation.outcome).toBe('failed');
    if (enrolled) expect(await issue()).toHaveProperty('refused');
    else if (!automaticDelivery) expect(await issue()).toHaveProperty('code', 'account_verification_failed');
    expect([controls, signatures, count(member), count(org)]).toEqual([1, 1, 1, 3]);
    expect((await store.read(member, key))?.record?.credential === credential).toBe(true);
    batch.close();
    sqlite.close();
    expect(writeAttempts).toBe(2);
    expect(audit.rows().length).toBeGreaterThan(0);
    for (const secret of [opening, credential, requestDigest]) expect(JSON.stringify(audit.rows()).includes(secret)).toBe(false);
    audit.d.sqlite.close();
    expect(guard.allowed).toBeGreaterThan(0);
    if (!timings || automaticDelivery) return;
    samples.push({
      request: requested - began, approvalToQueue: signed - signing, publicationWork: published - signed,
      confirmedToVerifiedSaveWithRetries: delivered - published, approvalToVerifiedSaveWithRetries: delivered - signing,
      presentation: timings.presentMs, verification: timings.verifyMs,
      repeatPresentation: warm.presentMs, repeatVerification: warm.verifyMs,
      workshopChallenge: initialWorkshop.challengeMs, workshopRelease: initialWorkshop.releaseMs,
      workshopVerify: initialWorkshop.verifyMs, repeatWorkshopVerify: laterWorkshop.verifyMs,
    });
    if (runs > 1 && samples.length === runs) {
      const report = Object.fromEntries(Object.keys(samples[0]!).map(key => {
        const values = samples.map(v => v[key]!).sort((a, b) => a - b);
        const quantile = (q: number) => Number(values[Math.ceil(q * values.length) - 1]!.toFixed(1));
        return [key, { p50: quantile(0.50), p95: quantile(0.95) }];
      }));
      console.info('Membership trial percentiles', JSON.stringify({ trials: runs, unit: 'ms', simulatedIntervalSeconds: elapsed, report }));
    }
    if (runs === 1) console.info('Synthetic Home membership pilot, milliseconds except simulated chain time', {
      request: requested - began, signIncludingRestart: signed - signing, publication: published - signed,
      simulatedPublicationSeconds: elapsed, deliveryRetry: delivered - retrieving, first: timings, repeat: warm,
    });
  } finally {
    guard.restore();
    await chain.stop();
    rmSync(temp, { recursive: true, force: true });
    expect(guard.refused).toEqual([]);
  }
}
