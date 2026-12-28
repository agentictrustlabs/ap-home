// Spec 470 T17, T19, T21. Exercise a single credential through both Home acts and an independent workshop.
// Real local PKH accounts, P-256 holder, ERC-1271, signed batches and chain readers. The in-process approvals,
// vault grants and signing service are test fixtures. SQLite stands in for the durable reservation transaction.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { buildVaultRecordScopeCaveat, hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import {
  accountCredentialBody, accountDigest, accountSubjectChallenge, encodeAccountObject,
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
import type { OrganizationMemberConsent } from '../src/organization-member-holder.js';
import { setupMembershipBatches } from './organization-member-batches.js';
import { exerciseMembershipWorkshop } from './organization-member-workshop.js';

const core = process.env.AP_ISSUER_CORE;
const fromCore = (file: string) => import(/* @vite-ignore */ pathToFileURL(resolve(core!, 'packages', file)).href);
const context = { step: { id: 'membership' }, index: 0, supplied: [], intent: {} } as never;

it.runIf(core)('delivers one church VC, then checks a fresh workshop presentation from the private vault', async () => {
  const { startLocalChain } = await fromCore('chain-state-viem/test/integration/local-chain.ts');
  const { guardNetwork } = await fromCore('chain-state-viem/test/integration/network-guard.ts');
  const { buildOrganizationMembership, directMembershipClaims } = await fromCore('organization/dist/index.js');
  const chain = await startLocalChain();
  const guard = guardNetwork(chain.pins.rpcUrl);
  const temp = mkdtempSync(join(tmpdir(), 'ap-membership-'));
  // Each call reopens the file. The reservation never contains a credential, opening, address or roster.
  const durable = <T>(f: (db: DatabaseSync) => T) => {
    const db = new DatabaseSync(join(temp, 'reserved.sqlite'));
    try { return f(db); } finally { db.close(); }
  };
  try {
    durable(db => db.exec('CREATE TABLE orders (id TEXT PRIMARY KEY, binding TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE, state TEXT NOT NULL) STRICT'));
    const church = await chain.createAgent(), maya = await chain.createAgent('passkey');
    const workshop = await chain.createAgent(), administrator = await chain.createAgent();
    const batch = await setupMembershipBatches({ chain, org: church, person: maya, partner: workshop });
    const { agreement, definitionDigest, policyDigest, accounts, issuerTrust, portsForOpening } = batch;
    const { chainId, termsContext, maxHeadAgeSeconds, maxAnchorDelaySeconds } = agreement;
    const now = () => Number(chain.clock.now);
    const t = now(), org = church.address.toLowerCase(), member = maya.address.toLowerCase();
    const steward = administrator.address.toLowerCase();
    const wire: Delegation = { delegator: org, delegate: steward, authority: ROOT_AUTHORITY, salt: 1n, caveats: [], signature: '0x' };
    const env = { CHAIN_ID: String(chainId), DELEGATION_MANAGER: chain.entryPoint } as HarnessEnv;
    const ref = hashDelegation(wire, chainId, chain.entryPoint);
    const profile = 'ap-account-v1', credentialType = 'OrganizationMember';
    const scope = membershipScope(chainId, org, member, profile);
    const { subject, issuer, organization } = scope, agreementDigest = agreement.digest;
    const pins = { definitionDigest, policyDigest, agreementDigest };
    const pilot = { type: 'ap.organization-member-pilot.v1', profile, chainId, org, ...pins,
      termsContext, maxHeadAgeSeconds, maxAnchorDelaySeconds, validFrom: t, validUntil: t + 3600, participants: [accountDigest(scope)] };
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
    const situation = { admittedAt, membershipEpoch: 1, membershipUntil: t + 3600, status: 'active' as const,
      admissionDigest: newAccountAnchorSalt(), acceptanceDigest: newAccountAnchorSalt() };
    const admission = { membershipEpoch: situation.membershipEpoch, memberAcceptanceRef: situation.acceptanceDigest,
      organizationDecisionRef: situation.admissionDigest };
    const memberId = subject.slice('did:pkh:'.length);
    const membership = buildOrganizationMembership({
      id: 'sit_local_admission', memberAgent: memberId, organizationAgent: organization,
      body: { status: 'active', ...admission, enrollmentSource: { kind: 'application', applicationId: 'local' } },
      validity: { validFrom: admittedAt, validUntil: new Date(situation.membershipUntil * 1000).toISOString() },
    });
    const challenge = accountSubjectChallenge({ issuer, subject, agreement, definitionDigest, now: t });
    const holder = await chain.signer(maya), workshopSigner = await chain.signer(workshop);
    const proof = await secureAccountBody('ApSubjectControlV1', challenge, agreementDigest, holder);
    const controlDigest = accountDigest(proof), requestDigest = newAccountAnchorSalt();
    const scopeDigest = accountDigest({ ...scope, requestDigest, steward, mandateDigest: ref, admittedAt });
    const approval = { ...situation, ...pins, scopeDigest, controlDigest, credentialValidFrom: t,
      credentialValidUntil: t + 1800, validFrom: t, validUntil: t + 600 };
    const consent: OrganizationMemberConsent = { ...pins, member, org, chainId, profile, requestDigest,
      termsContext, maxHeadAgeSeconds, maxAnchorDelaySeconds, status: 'active', validFrom: t, validUntil: t + 1800, revision: 1 };
    let approved = false, consented = false, deliveryAllowed = false;
    let signatures = 0, controls = 0, writeAttempts = 0, credential = '', opening = '';
    let interrupted = true, lostReceipt = true, deposit: string | undefined;
    const installed: Required<OrganizationMemberEnv> = {
      ORGANIZATION_MEMBER_PILOT: JSON.stringify(pilot),
      ORGANIZATION_MEMBER_HOLDER: {
        async prepare(target, digest) {
          return consented && accountDigest(target) === accountDigest(scope) && digest === agreementDigest ? { requestDigest } : null;
        },
        async consent(id) { return consented && id === requestDigest ? consent : null; },
        readAccountSignature: q => accounts.readAccountSignature(q), issuerTrust,
        async standing(o) { return { anchorSalt: portsForOpening(o).anchorSalt }; },
        issuanceAnchor: (o, q) => portsForOpening(o).ports.issuanceAnchor(q),
        status: (o, q) => portsForOpening(o).ports.status(q),
        async claimDeposit(i) {
          if (i.member !== member || i.chainId !== chainId || !consented || i.consentRevision !== consent.revision ||
              i.requestDigest !== requestDigest || i.deadline <= now()) return false;
          deposit ??= i.recordDigest;
          return deposit === i.recordDigest;
        },
      },
      ORGANIZATION_MEMBER_AUTHORITY: {
        async observe(input) {
          return approved && accountDigest(input) === scopeDigest
            ? { scopeDigest, situation, approval, observedAt: now(), freshUntil: now() + 60 } : null;
        },
        async control() { controls++; return { challenge, statement: encodeAccountObject(proof) }; },
        readAccountSignature: q => accounts.readAccountSignature(q),
        async lookup(order) {
          const { reservation, bindingDigest } = order;
          const row = durable(db => db.prepare('SELECT binding,state FROM orders WHERE id=?').get(reservation));
          if (!row) return { reservation, bindingDigest, state: 'absent' };
          if (row.binding !== bindingDigest) return null;
          if (row.state === 'published') return { reservation, bindingDigest, state: 'published', credential, opening };
          if (row.state === 'signed') return { reservation, bindingDigest, state: 'signed' };
          return row.state === 'reserved' || row.state === 'signing' ? { reservation, bindingDigest, state: 'reserved' } : null;
        },
        async reserve(order, nonce) {
          if (!approved || !consented || nonce !== challenge.nonce || order.scopeDigest !== scopeDigest ||
              order.controlDigest !== controlDigest || now() >= Math.min(order.freshUntil, challenge.expires)) return 'refused';
          const changed = durable(db => db.prepare("INSERT OR IGNORE INTO orders VALUES(?,?,?,'reserved')")
            .run(order.reservation, order.bindingDigest, nonce).changes);
          if (changed && interrupted) { interrupted = false; throw Error('simulated restart after atomic consume'); }
          return changed ? 'reserved' : 'conflict';
        },
      },
      ORGANIZATION_MEMBER_SIGNER: {
        async signOnce(order) {
          if (!approved || !consented || now() >= order.freshUntil || order.scopeDigest !== scopeDigest) return 'refused';
          const direct = { organization, issuer: organization, issuerRole: 'organization', member: memberId };
          const claims = directMembershipClaims({ ...admission, scope: direct, profile, membership, agreementDigest,
            credentialValidUntil: order.credentialValidUntil, observedAt: now(), now: now(), maxAgeSeconds: 60,
            approval: { ...direct, ...admission, ...approval, profile, credentialType } });
          if (!claims) return 'refused';
          const taken = durable(db => db.prepare("UPDATE orders SET state='signing' WHERE id=? AND binding=? AND state='reserved'")
            .run(order.reservation, order.bindingDigest).changes);
          if (!taken) return 'pending';
          const body = accountCredentialBody({ issuer, subject, definitionDigest, agreement, claims,
            validFrom: order.credentialValidFrom, validUntil: order.credentialValidUntil });
          const handles = batch.allocate();
          for (const entry of body.credentialStatus) entry.handle = handles[entry.statusPurpose];
          credential = encodeAccountObject(await secureAccountBody('ApCredentialV1', body, agreementDigest, await chain.signer(church)));
          signatures++;
          batch.stage(credential);
          durable(db => db.prepare("UPDATE orders SET state='signed' WHERE id=?").run(order.reservation));
          return 'signed';
        },
      },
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
    // Rebuild both runtime adapters for every call, including after each interrupted operation.
    function invoke(asSteward: boolean) {
      const providers = organizationMemberProviders(installed, chainId, readRecord, store, now);
      const deps = { ...providers, readSubjectRecord: readRecord,
        async memberRoleAt() { return { membership: note, ended: false }; },
        async writeSubjectRecord(owner: string, key: string, value: object, op: string) {
          if (owner !== org || !op || !/^credential\.(request:organization:|issued:)/.test(key)) return { ok: false };
          const prior = await readRecord(org, key);
          if (prior) return { ok: accountDigest(prior) === accountDigest(value) };
          return { ok: (await churchStore('set_vault_record', { recordType: key, data: value })).body.ok === true };
        },
      };
      return harnessInvoker(deps as unknown as HarnessDeps, env, asSteward ? { wire, ref } : null, vi.fn(),
        asSteward ? steward : member, undefined, undefined, asSteward ? org : member);
    }
    const ask = () => invoke(false)('credential.request', { org, credentialType }, context);
    const issue = (explicit = false) => invoke(true)('credential.issue', {
      org, member, credentialType, ...(explicit ? { accountProfile: profile } : {}),
    }, context);
    expect(await ask()).toHaveProperty('refused');
    consented = true;
    const began = performance.now();
    const request = await ask();
    const requested = performance.now();
    expect(request).toMatchObject({ requested: true, accountProfile: profile });
    expect(JSON.stringify(request)).not.toContain(requestDigest);
    expect(await issue()).toHaveProperty('refused');
    expect(controls).toBe(0);
    approved = true;
    const signing = performance.now();
    expect(await issue()).toHaveProperty('refused');
    expect(signatures).toBe(0);
    // Two concurrent resumes race the same reserved order with implicit and explicit PKH.
    for (const answer of await Promise.all([issue(true), issue()])) expect(answer).toHaveProperty('pending', true);
    expect(await issue()).toHaveProperty('pending', true);
    const signed = performance.now();
    expect(count(member)).toBe(0);
    opening = await batch.publish();
    const published = performance.now();
    durable(db => db.exec("UPDATE orders SET state='published' WHERE state='signed'"));
    expect(await issue()).toHaveProperty('code', 'account_delivery_refused');
    expect(writeAttempts).toBe(0);
    deliveryAllowed = true;
    expect(await issue()).toHaveProperty('code', 'account_delivery_refused');
    expect(writeAttempts).toBe(1);
    expect(count(member)).toBe(0);
    expect(await issue()).toHaveProperty('code', 'account_delivery_refused');
    expect(writeAttempts).toBe(2);
    expect(count(member)).toBe(1);
    const retrieving = performance.now();
    const result = await issue();
    const delivered = performance.now();
    expect(result).toMatchObject({ issued: true, delivered: true });
    expect(JSON.stringify(result)).not.toContain(opening);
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
    const timings = await share();
    const check = async () => {
      const evidence = portsForOpening(saved.opening, 'workshop');
      return verifyAccountCredential({ issuer, subject, definitionDigest, agreement,
        credential: JSON.parse(saved.credential), ...evidence });
    };
    const elapsed = now() - t;
    Object.assign(church, await chain.rotateCustodian(church));
    expect((await check()).result).toBe('valid');
    await batch.change('suspend');
    expect((await check()).checks.suspension.outcome).toBe('failed');
    expect(await issue()).toHaveProperty('code', 'account_verification_failed');
    await batch.change('reinstate');
    expect((await check()).result).toBe('valid');
    // Original control has expired. Only the exact durable reservation may resume.
    expect(now()).toBeGreaterThanOrEqual(challenge.expires);
    expect(await issue(true)).toMatchObject({ issued: true, delivered: true });
    const warm = await share();
    await batch.change('revoke');
    expect((await check()).checks.revocation.outcome).toBe('failed');
    await batch.change('reinstate');
    expect((await check()).checks.revocation.outcome).toBe('failed');
    expect(await issue()).toHaveProperty('code', 'account_verification_failed');
    expect([controls, signatures, count(member), count(org)]).toEqual([1, 1, 1, 3]);
    expect((await store.read(member, key))?.record?.credential === credential).toBe(true);
    sqlite.close();
    expect(writeAttempts).toBe(2);
    expect(audit.rows().length).toBeGreaterThan(0);
    for (const secret of [opening, credential, requestDigest]) expect(JSON.stringify(audit.rows()).includes(secret)).toBe(false);
    audit.d.sqlite.close();
    console.info('Synthetic Home membership pilot, milliseconds except simulated chain time', {
      request: requested - began, signIncludingRestart: signed - signing, publication: published - signed,
      simulatedPublicationSeconds: elapsed, deliveryRetry: delivered - retrieving, first: timings, repeat: warm,
    });
  } finally {
    guard.restore();
    await chain.stop();
    rmSync(temp, { recursive: true, force: true });
    expect(guard.refused).toEqual([]);
    expect(guard.allowed).toBeGreaterThan(0);
  }
}, 180000);
