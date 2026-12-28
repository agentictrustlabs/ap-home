// Spec 470 §7. Disposable PKH pilot. One private record, one empty batch before
// issuance, independent holder and workshop observers of the same public clock.
// Only this test imports the built Spec 470 packages from another checkout.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { encodeFunctionData, type Address, type Hex } from 'viem';
import {
  accountAnchorCommitment, accountDigest, decodeAccountObject, encodeAccountObject,
  newAccountAnchorSalt, parseDidPkhEip155, pinnedIssuerTrust,
  type AccountAgreementPins, type AccountBlock, type AccountExchangePorts, type AccountSigner,
} from '@agenticprimitives/verifiable-credentials/account';

type Agent = { did: string; address: Address };
type Registry = { address: Address; codeHash: Hex };
interface Chain {
  pins: { chainId: number; genesisHash: Hex; head: 'finalized'; approvedAccounts: unknown };
  clock: { now: number };
  client: unknown;
  test: { setNextBlockTimestamp(params: { timestamp: bigint }): Promise<unknown> };
  deployPrivateStanding(): Promise<Registry>;
  signer(agent: Agent): Promise<AccountSigner>;
  actAs(agent: Agent, call: { to: Address; data: Hex }): Promise<bigint>;
}
type Observation = { digest: Hex; block: AccountBlock };
type Party = 'holder' | 'workshop';

export async function setupMembershipBatches(input: { chain: Chain; org: Agent; person: Agent; partner: Agent }) {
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
  const agreementDigest = accountDigest({ clock, profile, proof, domain, definitionDigest, policyDigest,
    registry, genesisHash, head, approvedAccounts, termsContext, limits });
  const agreement: AccountAgreementPins = {
    digest: agreementDigest, chainId, termsContext, ...limits, definitions: [{ ...definition, definitionDigest, policyDigest,
      acceptsClaims: c => c.organization === organization && c.member === true }],
  };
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
  // This synthetic inventory starts empty. Reserve each index only once, on a separate page.
  const index = () => vc.allocateStatusListIndex({ isAllocated: () => false });
  const slots = { revocation: await index(), suspension: await index() };
  const salt = newAccountAnchorSalt();
  const handles: { revocation: Hex; suspension: Hex } = vc.privateStatusHandles({ salt, slots });
  let previous: { signed: { body: { slot: number } } } | undefined;
  async function tick(commitments: Hex[]) {
    const slot = previous ? previous.signed.body.slot + clock.intervalSeconds : clock.firstSlot;
    const batch = await vc.buildPrivateStandingBatch({
      policy, slot, previous, commitments, pages, signer: await chain.signer(input.org),
    });
    const { publication, anchorDigest } = batch;
    const data = encodeFunctionData({
      abi: readers.privateStandingAbi, functionName: 'publish',
      args: [agreementDigest, BigInt(slot), clock.intervalSeconds, clock.maxAnchorDelaySeconds,
        publication.signed.body.previousDigest, anchorDigest],
    });
    await chain.test.setNextBlockTimestamp({ timestamp: BigInt(slot) });
    await chain.actAs(input.org, { to: registry.address, data });
    await Promise.all(Object.values(views).map(v => v.observe(slot, anchorDigest, publication)));
    previous = publication;
    return batch.witnesses[0];
  }
  await tick([]);
  let commitment: Hex | undefined, opening: string | undefined;
  return {
    agreement, definitionDigest, policyDigest, issuerTrust, accounts: views.holder.accounts,
    allocate: () => ({ ...handles }),
    stage(credential: string) {
      const signed = decodeAccountObject(credential);
      if (!signed || signed.issuer !== issuer || signed.agreementDigest !== agreementDigest ||
          signed.definitionDigest !== definitionDigest || signed.policyDigest !== policyDigest) throw Error('Wrong issuer or policy');
      const subject = signed.credentialSubject as Record<string, unknown>;
      const entries = signed.credentialStatus as { handle: Hex }[];
      if (subject.id !== person.did || subject.organization !== organization || subject.member !== true ||
          Object.keys(subject).length !== 3 || entries[0]?.handle !== handles.revocation ||
          entries[1]?.handle !== handles.suspension) throw Error('Wrong subject or standing allocation');
      const next = accountAnchorCommitment({ agreementDigest, issuer, salt, securedDigest: accountDigest(signed) });
      if (commitment && commitment !== next) throw Error('Credential already staged');
      commitment = next;
    },
    async publish() {
      if (!commitment) throw Error('Nothing staged');
      if (!opening) {
        const witness = await tick([commitment]);
        if (!witness) throw Error('Missing private inclusion witness');
        opening = encodeAccountObject({ salt, slots, witness });
      }
      return opening;
    },
    portsForOpening(opening: string, party: Party = 'holder') { return views[party].open(opening); },
    async change(action: 'suspend' | 'reinstate' | 'revoke') {
      if (!opening) throw Error('No published credential');
      if (action === 'revoke') vc.setStatusBit(pages.revocation, slots.revocation, true);
      else if (action === 'suspend' || action === 'reinstate') vc.setStatusBit(pages.suspension, slots.suspension, action === 'suspend');
      else throw Error('Unknown status change');
      await tick([]);
    },
  };
}
