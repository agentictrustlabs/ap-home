// Spec 470 §7. Disposable PKH pilot. One private record, one empty batch before
// issuance, independent holder and workshop observers of the same public clock.
// Only this test imports the built Spec 470 packages from another checkout.
import type { MembershipSql } from '../src/organization-member-sql.js';
import { createMembershipPublisher, type MembershipPublisherPorts } from '../src/organization-member-publication.js';
import type { MembershipSigningPorts } from '../src/organization-member-signing.js';
import { organizationMemberStation } from '../../vault/src/organization-member-station.js';
import { organizationMemberStore } from '../../vault/src/organization-member-store.js';
import { sqliteVault } from '../../vault/test/support/sqlite-vault.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { encodeFunctionData, type Address, type Hex } from 'viem';
import {
  accountDigest, decodeAccountObject, encodeAccountObject,
  parseDidPkhEip155, pinnedIssuerTrust,
  type AccountAgreementPins, type AccountBlock, type AccountExchangePorts, type AccountSigner,
} from '@agenticprimitives/verifiable-credentials/account';

type Agent = { did: string; address: Address };
type Registry = { address: Address; codeHash: Hex };
interface Chain {
  pins: { rpcUrl: string; chainId: number; genesisHash: Hex; head: 'finalized'; approvedAccounts: unknown };
  clock: { now: number };
  client: unknown;
  test: { setNextBlockTimestamp(params: { timestamp: bigint }): Promise<unknown> };
  later(seconds: number): Promise<void>;
  deployPrivateStanding(): Promise<Registry>;
  signer(agent: Agent): Promise<AccountSigner>;
  actAs(agent: Agent, call: { to: Address; data: Hex }): Promise<bigint>;
}
type Observation = { digest: Hex; block: AccountBlock };
type Party = 'holder' | 'workshop';

export async function setupMembershipBatches(input: { chain: Chain; org: Agent; person: Agent; partner: Agent; sql: MembershipSql; workshopDatabase: string;
  automaticDelivery?: boolean; boundHolder?: { reader: { policyDigest: Hex }; workshop: object } }) {
  const root = process.env.AP_ISSUER_CORE;
  if (!root) throw Error('Set AP_ISSUER_CORE to the built Spec 470 checkout');
  const built = (name: string) => import(/* @vite-ignore */ pathToFileURL(resolve(root, 'packages', name, 'dist/index.js')).href);
  const [vc, readers] = await Promise.all([built('verifiable-credentials'), built('chain-state-viem')]);
  const { chain, org, person, partner } = input;
  const { chainId, genesisHash, approvedAccounts, head } = chain.pins;
  const now = () => chain.clock.now;
  if (new Set([org.did, person.did, partner.did]).size !== 3 || ![org, person, partner].every(agent => {
    const id = parseDidPkhEip155(agent.did);
    return id?.chainId === chainId && id.address === agent.address.toLowerCase();
  })) throw Error('Expected distinct PKH accounts on the pilot network');
  const issuer = org.did, organization = issuer.slice('did:pkh:'.length);
  const registry = await chain.deployPrivateStanding();
  const definition = { credentialType: 'OrganizationMember', claims: ['member', 'organization'], version: 1 };
  const definitionDigest = accountDigest(definition);
  const policyDigest = accountDigest({ definitionDigest, issuer, organization, purpose: 'workshop-admission',
    evidence: 'approved-organization-membership', retentionSeconds: 0, onwardSharing: false, issuerRole: 'organization', trust: 'direct' });
  const clock = { type: 'ap-private-standing-v1', method: 'pkh', issuer, chainId, treeDepth: 3, firstSlot: now() + 10,
    intervalSeconds: 30, maxAnchorDelaySeconds: 10, maxHeadAgeSeconds: 15, maxWithdrawalDelaySeconds: 55,
    statusEntries: vc.MIN_STATUS_LIST_ENTRIES };
  const limits = { maxAnchorDelaySeconds: clock.intervalSeconds + clock.maxAnchorDelaySeconds,
    maxHeadAgeSeconds: clock.maxHeadAgeSeconds, maxSubjectControlSeconds: 60, clockSkewSeconds: 0 };
  const termsContext = 'urn:example:organization:membership:1';
  const { profile, proof, domain } = vc.ACCOUNT_SUITES.pkh;
  const baseAgreementDigest = accountDigest({ clock, profile, proof, domain, definitionDigest, policyDigest,
    registry, genesisHash, head, approvedAccounts, termsContext, limits });
  const boundHolder = input.boundHolder ? { profile: 'ap-bound-holder-v1' as const, baseAgreementDigest,
    policyDigest: input.boundHolder.reader.policyDigest } : undefined;
  const agreementDigest = boundHolder ? accountDigest({ ...boundHolder, method: 'pkh' }) : baseAgreementDigest;
  const agreement: AccountAgreementPins = {
    digest: agreementDigest, chainId, termsContext, ...limits, definitions: [{ ...definition, definitionDigest, policyDigest,
      acceptsClaims: c => c.organization === organization && c.member === true }],
  };
  // A second verifier, written without AP packages, receives only public
  // deployment pins and the same padded publications on the issuer clock.
  const independent = await import(/* @vite-ignore */ pathToFileURL(resolve(root,
    'specs/fixtures/470-workshop/workshop.mjs')).href);
  const settings = {
    organization, 'verifier': partner.did, clock, agreementDigest, genesisHash, registry, approvedAccounts,
    termsContext, recognizedFrom: now(), recognizedUntil: now() + 3600, route: { kind: 'direct' },
  };
  const openWorkshop = (mode: 'wrapped' | 'deployed' = 'wrapped') => independent.openWorkshop({
    ...(input.boundHolder ? { boundHolder: { ...input.boundHolder.workshop, mode } } : {}),
    settings, database: input.workshopDatabase, rpcUrl: chain.pins.rpcUrl, now,
  });
  const policy = { ...clock, agreementDigest };
  const issuerTrust = pinnedIssuerTrust([{ issuer, credentialType: definition.credentialType, definitionDigest, policyDigest, validFrom: now() }]);
  const network = { client: chain.client, chainId, genesisHash, head };
  const observer = () => {
    const accounts: AccountExchangePorts['accounts'] = readers.createAccountSignatureReader({ ...network, approvedAccounts });
    const reader = readers.createPrivateStandingReader({ ...network, registry, issuer: org.address, agreementDigest,
      now, maxHeadAgeSeconds: clock.maxHeadAgeSeconds });
    const history = new Map<number, Observation>();
    let current: Observation | undefined;
    const view = vc.createPrivateStandingObserver({
      policy, now, accounts, readHead: () => current, readInclusion: (slot: number) => history.get(slot),
    });
    return {
      accounts,
      async observe(slot: number, digest: Hex, publication: object) {
        const [included, latest] = await Promise.all([reader(slot), reader('head')]);
        if (included.kind !== 'observed' || latest.kind !== 'observed' ||
            included.digest !== digest || latest.digest !== digest || included.slot !== slot ||
            included.inclusion.hash !== latest.inclusion.hash) throw Error('Missing finalized publication');
        history.set(slot, { digest, block: included.inclusion });
        current = { digest, block: latest.observedAt };
        const decision = await view.append(publication);
        if (decision.result !== 'valid') throw Error('Unverified standing publication');
      },
      async refresh() {
        const latest = await reader('head');
        if (!current || latest.kind !== 'observed' || latest.digest !== current.digest ||
            history.get(latest.slot)?.block.hash !== latest.inclusion.hash) throw Error('Bulk refresh requires history');
        current = { digest: latest.digest, block: latest.observedAt };
      },
      open(opening: string) {
        const data = decodeAccountObject(opening);
        if (!data || Object.keys(data).sort().join() !== 'salt,slots,witness' ||
            typeof data.salt !== 'string' || !/^0x[0-9a-f]{64}$/.test(data.salt)) throw Error('Invalid private opening');
        const ports: Omit<AccountExchangePorts, 'consumeChallenge'> = { accounts, now, issuerTrust, ...view.privateStandingPorts(data) };
        return { anchorSalt: data.salt as Hex, ports };
      },
    };
  };
  const views = { holder: observer(), workshop: observer() };
  const pages = { revocation: vc.createStatusBitstring(), suspension: vc.createStatusBitstring() };
  const monitor = readers.createPrivateStandingReader({ ...network, registry, issuer: org.address, agreementDigest,
    now, maxHeadAgeSeconds: clock.maxHeadAgeSeconds });
  // A separate encrypted test vault models the issuer station's privileged, serialized store.
  // The runtime and stewards have no API for retrieving these artifacts.
  const store = sqliteVault();
  const artifacts = organizationMemberStore({ owner: org.address.toLowerCase(), agreementDigest,
    vault: store.vault, allow: async owner => owner === org.address.toLowerCase() });
  const read = <T>(key: string) => artifacts.read(key) as Promise<T | null>;
  type PrivateMaterial = { salt: Hex; slots: { revocation: number; suspension: number }; bindingDigest: string };
  type Saved = Parameters<MembershipSigningPorts['save']>[0];
  type Prepared = { publication: object; anchorDigest: Hex };
  const allocationKey = (id: string) => 'allocation:' + id;
  const batchKey = (slot: number) => 'batch:' + slot;
  let reference: Pick<Saved, 'reservation' | 'bindingDigest'> | undefined;
  let triggerAt = 0, due = 0, posts = 0, lostAnchor = false;
  const sizes: number[] = [];
  let release: ((reservation: string, bindingDigest: string) => Promise<boolean>) | undefined;
  const logicalClock = () => Math.max(triggerAt, now());
  const schedule = { agreementDigest, firstSlot: clock.firstSlot, intervalSeconds: clock.intervalSeconds,
    maxAnchorDelaySeconds: clock.maxAnchorDelaySeconds, maxCredentialDelaySeconds: agreement.maxAnchorDelaySeconds, treeDepth: clock.treeDepth };
  const station = organizationMemberStation({
    store: artifacts, issuer, definitionDigest, policyDigest, schedule, handles: vc.privateStatusHandles,
    async released(item) {
      const vc = decodeAccountObject(item.credential);
      return !!release && (vc?.credentialSubject as { id?: string })?.id === person.did &&
        await release(item.reservation, item.bindingDigest);
    },
    async build({ slot, previous, commitments }) {
      return vc.buildPrivateStandingBatch({ policy, slot, previous, commitments, pages, signer: await chain.signer(org) });
    },
    async confirmed(slot, digest) {
      const observed = await monitor(slot);
      return observed.kind === 'observed' && observed.digest === digest && observed.slot === slot;
    },
  });
  const publisherPorts: MembershipPublisherPorts = {
    sql: input.sql, schedule, now: logicalClock, stage: station.stage, automaticDelivery: input.automaticDelivery === true,
    async setAlarm(at) { due = at / 1000; },
    async observe(slot) {
      const result = await monitor(slot);
      if (result.kind === 'absent') return 'absent';
      if (result.kind !== 'observed') return null;
      return { slot: result.slot, agreementDigest, anchorDigest: result.digest, includedAt: result.inclusion.timestamp };
    },
    async submitOnce({ slot, previousDigest, anchorDigest }) {
      const data = encodeFunctionData({
        abi: readers.privateStandingAbi, functionName: 'publish',
        args: [agreementDigest, BigInt(slot), clock.intervalSeconds, clock.maxAnchorDelaySeconds,
          previousDigest, anchorDigest],
      });
      await chain.test.setNextBlockTimestamp({ timestamp: BigInt(slot) });
      await chain.actAs(input.org, { to: registry.address, data });
      sizes.push(data.length);
      posts++;
      if (lostAnchor) { lostAnchor = false; throw Error('simulated lost publication reply'); }
    },
  };
  const reopen = () => createMembershipPublisher(publisherPorts);
  await reopen().arm();
  async function tick(interrupt = false) {
    // Real enrollment decisions read the finalized head on each release. Let
    // the disposable chain advance with the publication clock between slots.
    if (input.boundHolder && due > now() + 8) await chain.later(due - now() - 8);
    const slot = triggerAt = due;
    lostAnchor = interrupt;
    try { await reopen().alarm(); }
    catch (error) {
      if (!interrupt || !(error instanceof Error) || error.message !== 'simulated lost publication reply') throw error;
      if (!reference || reopen().receipt(reference)?.state !== 'queued') throw Error('Released before finality');
      await reopen().alarm();
    }
    const batch = await read<Prepared>(batchKey(slot));
    if (!batch || due !== slot + clock.intervalSeconds || posts !== 1 + (slot - clock.firstSlot) / clock.intervalSeconds ||
        new Set(sizes).size !== 1) throw Error('Unexpected membership publication schedule');
    await Promise.all(Object.values(views).map(v => v.observe(slot, batch.anchorDigest, batch.publication)));
    const observer = await openWorkshop();
    try {
      const result = await observer.sync(encodeAccountObject(batch.publication));
      if (result.result !== 'valid') throw Error('Independent workshop did not confirm publication: ' + result.reason);
    } finally { observer.close(); }
  }
  await tick();
  const publication = async (id: Pick<Saved, 'reservation' | 'bindingDigest'>) => {
    const receipt = reopen().receipt(id);
    if (!receipt) return null;
    if (receipt.state === 'absent') return { state: 'reserved' } as const;
    if (receipt.state === 'queued') return { state: 'signed' } as const;
    const delivered = await station.open(id, receipt);
    return delivered && { state: 'published', ...delivered } as const;
  };
  return {
    openWorkshop, boundHolder, agreement, definitionDigest, policyDigest, issuerTrust, accounts: views.holder.accounts,
    allocation: station.allocation, publication, deliveryOrder: station.deliveryOrder,
    drain: (handoff: Parameters<ReturnType<typeof reopen>['drain']>[0]) => reopen().drain(handoff),
    publishEmpty: () => tick(),
    checkRelease(authorize: NonNullable<typeof release>) { release = authorize; },
    async save(item: Saved) {
      if (!await station.save(item)) return false;
      reference = { reservation: item.reservation, bindingDigest: item.bindingDigest };
      return true;
    },
    enqueue: (async job => reopen().enqueue(job)) satisfies MembershipSigningPorts['enqueue'],
    now: logicalClock,
    async refresh() { await Promise.all(Object.values(views).map(v => v.refresh())); },
    async publish() {
      if (!reference) throw Error('Nothing staged');
      await tick(true);
      const result = await publication(reference);
      if (result?.state !== 'published') throw Error('Missing private inclusion witness');
      return result;
    },
    portsForOpening(opening: string, party: Party = 'holder') { return views[party].open(opening); },
    async change(action: 'suspend' | 'reinstate' | 'revoke') {
      if (!reference) throw Error('No published credential');
      const item = await read<PrivateMaterial>(allocationKey(reference.reservation));
      if (!item) throw Error('No private allocation');
      const { slots } = item;
      if (action === 'revoke') vc.setStatusBit(pages.revocation, slots.revocation, true);
      else if (action === 'suspend' || action === 'reinstate') vc.setStatusBit(pages.suspension, slots.suspension, action === 'suspend');
      else throw Error('Unknown status change');
      await tick();
    },
    close() { store.sqlite.close(); },
  };
}
