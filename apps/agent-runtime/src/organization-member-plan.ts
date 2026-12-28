// Spec 470. Offline installation check. The returned plan contains service names and
// binding names only. Never serialize the cohort, grants, chain credentials or keys.
import { z } from 'zod';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { membershipSourceSettings } from './organization-member-installation.js';
import { membershipCustodySettings } from './organization-member-custody.js';
import { pilot } from './organization-member-providers.js';
import { membershipAskSettings } from './organization-member-mandate.js';
import { membershipSchedule } from './organization-member-publication.js';

const worker = z.string().regex(/^[a-z][a-z0-9-]{1,61}[a-z0-9]$/);
const roles = ['church', 'holder', 'signer', 'decisions'] as const;
const names = { church: 'MembershipChurchReads', holder: 'MembershipHolderReads',
  signer: 'MembershipSignerReads', decisions: 'MembershipDecisions' } as const;
const input = z.strictObject({
  prefix: z.string().regex(/^[a-z][a-z0-9-]{1,35}[a-z0-9]$/),
  pilot, schedule: membershipSchedule, grant: z.unknown(), ask: membershipAskSettings,
  sources: z.record(z.enum(roles), membershipSourceSettings),
  services: z.strictObject({
    home: worker, finality: worker, evidence: worker, approver: worker, device: worker,
    allocation: worker, station: worker, batches: worker, observer: worker,
    records: z.record(z.enum(roles), worker),
    boundHolders: z.record(z.enum([...roles, 'issuer', 'home']), worker).optional(),
  }),
  automaticDelivery: z.boolean(),
});

export function membershipInstallationPlan(value: unknown, now: number) {
  const fail = (): never => { throw Error('membership_plan_refused'); };
  try {
    const { prefix, pilot: s, schedule, grant, ask, sources, services: b, automaticDelivery } = input.parse(value);
    if (!!s.boundHolder !== !!b.boundHolders) return fail();
    const c = membershipCustodySettings(JSON.stringify(s), JSON.stringify(grant));
    if (!Number.isSafeInteger(now) || now >= c.validUntil || c.validFrom >= c.validUntil ||
        schedule.agreementDigest !== s.agreementDigest || schedule.maxCredentialDelaySeconds !== s.maxAnchorDelaySeconds ||
        schedule.intervalSeconds + schedule.maxAnchorDelaySeconds > s.maxAnchorDelaySeconds ||
        schedule.firstSlot >= c.validUntil || new Set(s.participants).size !== s.participants.length) return fail();
    const pilotDigest = accountDigest(s);
    if (ask.pilotDigest !== pilotDigest || ask.chainId !== s.chainId || ask.townEpoch !== c.townEpoch ||
        ask.genesisHash !== c.genesisHash || ask.tenantId !== c.tenantId || ask.validator !== c.validator ||
        ask.enforcers.delegationManager !== c.enforcers.delegationManager || ask.actor === s.org) return fail();
    const at = (role: string) => prefix + '-' + role;
    const privateNames = [at('issuer'), at('custody'), at('mandate'), ...roles.map(at), ...Object.values(b.records),
      ...Object.values(b.boundHolders ?? {}),
      b.home, b.finality, b.evidence, b.approver, b.device, b.allocation, b.station, b.batches, b.observer];
    if (new Set(privateNames).size !== privateNames.length) return fail();
    const service = (binding: string, name: string, entrypoint?: string) =>
      ({ binding, service: name, ...(entrypoint && { entrypoint }) });
    const holderServices = (role: (typeof roles)[number] | 'issuer' | 'home') => b.boundHolders
      ? [service('ORGANIZATION_MEMBER_BOUND_HOLDER', b.boundHolders[role])] : [];
    const finality = service('TOWN_FINALITY', b.finality);
    const manifest = (name: string, main: string, services: ReturnType<typeof service>[],
      objects: Record<string, string> = {}) => ({
      name, main: 'src/' + main + '.ts', compatibility_date: '2026-05-18',
      compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
      workers_dev: false, preview_urls: false, routes: [], services,
      ...(Object.keys(objects).length > 0 && {
        durable_objects: { bindings: Object.entries(objects).map(([name, class_name]) => ({ name, class_name })) },
        migrations: [{ tag: 'v1', new_sqlite_classes: Object.values(objects) }],
      }),
    });
    const sourcePlans = roles.map(role => {
      const r = sources[role];
      if (r.role !== role || r.chainId !== s.chainId || r.pilotDigest !== pilotDigest || r.genesisHash !== c.genesisHash ||
          r.townEpoch !== c.townEpoch || accountDigest(r.approvedAccounts) !== accountDigest(sources.church.approvedAccounts)) return fail();
      return manifest(at(role), 'organization-member-source-worker', [
        finality, service('PRIVATE_RECORDS', b.records[role]), ...holderServices(role),
        ...(role === 'church' ? [service('CHURCH_VAULT', b.home, 'HomeMembershipChurchVault')] : []),
        ...(role === 'holder' ? [] : [service('MANDATE_VERIFIER', at('mandate'),
          role === 'decisions' ? 'MembershipAskBind' : 'MembershipAskRead')]),
      ]);
    });
    const mandate = manifest(at('mandate'), 'organization-member-mandate-worker', [
      finality, service('ASK_EVIDENCE', b.evidence),
    ]);
    const signer = service('SIGNER_READS', at('signer'), names.signer);
    const custody = manifest(at('custody'), 'organization-member-custody-worker', [
      finality, signer, service('RESERVATION_CHECK', at('issuer'), 'MembershipReservationCheck'),
      service('ISSUER_ALLOCATION', b.allocation), service('PRIVATE_APPROVER', b.approver), service('KEY_DEVICE', b.device),
    ], { CUSTODY_RELEASES: 'MembershipCustodyDO' });
    const issuer = manifest(at('issuer'), 'organization-member-worker', [
      ...holderServices('issuer'),
      service('CHURCH_READS', at('church'), names.church), service('HOLDER_READS', at('holder'), names.holder),
      signer, service('ISSUER_CUSTODY', at('custody'), 'MembershipCustody'),
      service('ISSUER_STATION', b.station), service('PRIVATE_BATCHES', b.batches), service('HOLDER_OBSERVER', b.observer),
      ...(automaticDelivery ? [service('HOME_MEMBERSHIP_DELIVERY', b.home, 'HomeMembershipDelivery')] : []),
    ], { APPROVALS: 'MembershipApprovalDO', DECISIONS: 'MembershipDecisionDO',
      SIGNATURES: 'MembershipSigningDO', SCHEDULE: 'MembershipClockDO',
      ...(automaticDelivery ? { DELIVERIES: 'MembershipDeliveryDO' } : {}) });
    return {
      result: 'plan-only', workers: [...sourcePlans, mandate, custody, issuer],
      stationBindings: [service('PUBLICATION_CHECK', at('issuer'), 'MembershipPublicationCheck')],
      homeBindings: [
        ...holderServices('home'),
        service('ORGANIZATION_MEMBER_AUTHORITY', at('issuer'), 'MembershipAuthority'),
        service('ORGANIZATION_MEMBER_HOLDER', at('issuer'), 'MembershipHolder'),
        service('ORGANIZATION_MEMBER_SIGNER', at('issuer'), 'MembershipSigner'),
        service('ORGANIZATION_MEMBER_DECISIONS', at('decisions'), names.decisions),
        ...(automaticDelivery ? [service('ORGANIZATION_MEMBER_DELIVERY_SOURCE', at('issuer'), 'MembershipDeliveryRelease')] : []),
      ],
    };
  } catch { return fail(); }
}
