// Spec 470. Home can finish a previously approved deposit. This worker needs no signer or steward session.
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { z } from 'zod';
import { ISSUED_PREFIX } from './credential-issue.js';
import { membershipRecordKey } from './org-membership-record.js';
import { runMembershipDelivery, type MembershipDeliverySource } from './organization-member-delivery.js';
import { organizationMemberHolder } from './organization-member-holder.js';
import { membershipDeliveryJobSchema, type MembershipDeliveryResult } from './organization-member-outbox.js';
import { membershipAddress, membershipDigest, membershipScope } from './organization-member-profile.js';
import { pilot, type OrganizationMemberEnv } from './organization-member-providers.js';
import { roster } from './organization-member-issue.js';
import { organizationRequestDigest, organizationRequestKey } from './organization-member-request.js';
import { organizationMemberVault } from './organization-member-vault.js';

export interface OrganizationMemberHomeEnv extends OrganizationMemberEnv {
  ORGANIZATION_MEMBER_DELIVERY_SOURCE?: MembershipDeliverySource;
  ORGANIZATION_MEMBER_AUTO_DELIVERY?: string;
}

type Call = (owner: string, operation: string, body: unknown) => Promise<Record<string, unknown>>;

const receipt = z.strictObject({
  type: z.literal('ap.issuance.v1'), digest: membershipDigest, credentialType: z.literal('OrganizationMember'),
  issuer: z.string(), profile: z.literal('ap-account-v1'), issuedTo: membershipAddress,
  issuedAt: z.iso.datetime(), reservation: membershipDigest,
});

export async function deliverHomeMembership(
  env: OrganizationMemberHomeEnv & { CHAIN_ID: string }, ref: unknown, call: Call,
  now = () => Math.floor(Date.now() / 1000),
): Promise<MembershipDeliveryResult> {
  const { ORGANIZATION_MEMBER_PILOT: setting, ORGANIZATION_MEMBER_HOLDER: holder,
    ORGANIZATION_MEMBER_DELIVERY_SOURCE: source } = env;
  if (env.ORGANIZATION_MEMBER_AUTO_DELIVERY !== 'enabled' || !setting || !source || !holder || Object.is(source, holder))
    return 'refused';
  const job = membershipDeliveryJobSchema.safeParse(ref);
  if (!job.success) return 'refused';
  let s: z.output<typeof pilot>;
  try { s = pilot.parse(JSON.parse(setting)); } catch { return 'refused'; }
  const { org, chainId, profile } = s;
  const live = () => {
    const at = now();
    return Number.isSafeInteger(at) && s.validFrom <= at && at < s.validUntil;
  };
  if (env.CHAIN_ID !== String(chainId) || s.agreementDigest !== job.data.agreementDigest || !live()) return 'refused';

  // Narrow the ordinary vault adapter to this pilot. No key or principal comes from the caller.
  const eligible = (member: string) => membershipAddress.safeParse(member).success && member !== org &&
    s.participants.includes(accountDigest(membershipScope(chainId, org, member, profile)));
  async function read(recordType: string) {
    if (!live()) throw Error('membership pilot expired');
    const out = await call(org, 'internal.coordination.vaultRead', { membershipDelivery: true, recordType });
    if (out.ok !== true || out.auditUnrecorded || out.recordType !== recordType || out.data === undefined)
      throw Error('membership read unavailable');
    return out.data;
  }
  const vault = organizationMemberVault(call);
  try {
    return await runMembershipDelivery(job.data, {
      now, chainId, pilot: setting, source,
      holder: organizationMemberHolder({
        now, consent: id => holder.consent(id), readAccountSignature: q => holder.readAccountSignature(q),
        issuerTrust: q => holder.issuerTrust(q), standing: o => holder.standing(o),
        issuanceAnchor: (o, q) => holder.issuanceAnchor(o, q), status: (o, q) => holder.status(o, q),
        ...vault,
      }),
      async readSubjectRecord(owner, key) {
        const member = key.slice(key.lastIndexOf(':') + 1);
        if (owner !== org || !eligible(member) ||
            (key !== membershipRecordKey(member) && key !== organizationRequestKey(profile, member))) return null;
        return read(key);
      },
      async writeSubjectRecord(owner, recordType, record, operationId) {
        const r = receipt.safeParse(record);
        if (owner !== org || !r.success || operationId !== job.data.reservation || r.data.reservation !== operationId ||
            recordType !== ISSUED_PREFIX + r.data.digest || !eligible(r.data.issuedTo) ||
            r.data.issuer !== membershipScope(chainId, org, r.data.issuedTo, profile).issuer) return { ok: false };
        // Immutable issuance receipts reject even an identical second write. Reconcile lost acknowledgments
        // and concurrent deliveries by reading under the current grant on each fresh attempt.
        const identical = (old: unknown) => typeof old === 'object' && old !== null && receipt.safeParse(old).success &&
          accountDigest(old) === accountDigest(r.data);
        const prior = await read(recordType);
        if (prior !== null) return { ok: identical(prior) };
        if (!live()) return { ok: false };
        const out = await call(org, 'internal.coordination.vaultWrite', { membershipDelivery: true, recordType, record, operationId });
        if (out.ok !== true || out.auditUnrecorded || out.recordType !== recordType)
          throw Error('membership receipt unavailable');
        const saved = await read(recordType);
        if (saved === null) throw Error('membership receipt unavailable');
        return { ok: identical(saved) };
      },
    });
  } catch {
    // Never send a raw service exception, roster, vault path or private opening to the queue.
    return 'retry';
  }
}

// Independent church read. Even the private source sees no name, role or enrollment metadata.
export async function readMembershipChurchRecord(
  env: OrganizationMemberHomeEnv & { CHAIN_ID: string }, owner: string, recordType: string, call: Call,
  now = () => Math.floor(Date.now() / 1000),
) {
  try {
    const s = pilot.parse(JSON.parse(env.ORGANIZATION_MEMBER_PILOT ?? ''));
    const { org, chainId, profile } = s;
    const t = now(), member = recordType.split(':').at(-1);
    if (!Number.isSafeInteger(t) || t < s.validFrom || t >= s.validUntil || env.CHAIN_ID !== String(chainId) ||
        owner !== org || !member || member === org || membershipAddress.parse(member) !== member ||
        !s.participants.includes(accountDigest(membershipScope(chainId, org, member, profile)))) return null;
    const note = recordType === membershipRecordKey(member);
    if (!note && recordType !== organizationRequestKey(profile, member)) return null;
    const out = await call(org, 'internal.coordination.vaultRead', { membershipDelivery: true, recordType });
    const end = now();
    if (!Number.isSafeInteger(end) || end < t || end >= s.validUntil || out.ok !== true ||
        out.auditUnrecorded || out.recordType !== recordType || !out.data) return null;
    if (note) {
      const r = roster.parse(out.data);
      return r.organizationAgent === org && r.memberAgent === member ? r : null;
    }
    const requestDigest = organizationRequestDigest(out.data, org, member, profile);
    return requestDigest ? { type: 'ap.organization-member-request.v1', org, member, accountProfile: profile, requestDigest } : null;
  } catch { return null; }
}
