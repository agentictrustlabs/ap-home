// Spec 470. Only the member's own object opens this record, under its current received-credential grant.
import { accountDigest, accountObjectFault, decodeAccountObject, parseDidPkhEip155 } from '@agenticprimitives/verifiable-credentials/account';
import { z } from 'zod';
import { organizationMemberRecordSchema, type OrganizationMemberHolderPorts } from './organization-member-holder.js';
import { membershipAddress, membershipDigest } from './organization-member-profile.js';

export const MEMBER_VAULT_OP = 'internal.holder.organization';
export const isOrganizationCredential = (resource: unknown) =>
  String(resource ?? '').trim().startsWith('credential.received:organization:');
const key = z.string().regex(/^credential\.received:organization:ap-account-v1:0x(?!0{64}$)[0-9a-f]{64}$/);
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read'), key }),
  z.strictObject({ action: z.literal('create'), key, member: membershipAddress, record: organizationMemberRecordSchema,
    requestDigest: membershipDigest, consentRevision: z.int().nonnegative(), deadline: z.int().positive() }),
]);

/** Inside the holder service, recheck live consent and bind exactly one immutable destination to that
 * request in a single operation. Identical retries may claim again. No raw opening leaves the object. */
export type ClaimDeposit = (input: {
  requestDigest: string; consentRevision: number; member: string; chainId: number; key: string;
  recordDigest: string; deadline: number;
}) => Promise<boolean>;

type Vault = Pick<OrganizationMemberHolderPorts, 'read' | 'create'>;
export function organizationMemberVault(
  call: (member: string, op: string, body: unknown) => Promise<Record<string, unknown>>,
): Vault {
  return {
    async read(member, key) {
      const answer = await call(member, MEMBER_VAULT_OP, { action: 'read', key });
      if (answer.ok !== true || answer.auditUnrecorded || answer.owner !== member || answer.key !== key) return null;
      const parsed = organizationMemberRecordSchema.nullable().safeParse(answer.record);
      return parsed.success ? { owner: member, key, record: parsed.data } : null;
    },
    async create(input) {
      const answer = await call(input.member, MEMBER_VAULT_OP, { action: 'create', ...input });
      return answer.ok === true && !answer.auditUnrecorded && (answer.result === 'saved' || answer.result === 'conflict') ? answer.result : 'refused';
    },
  };
}

/** Run inside the single-writer boundary. The credential and private opening are verified by the
 * holder immediately before this call. Check owner, digest, current consent and deadline again here. */
export async function accessOrganizationCredential(owner: string, chainId: number, input: unknown, store: {
  now(): number;
  read(key: string): Promise<unknown>;
  write(key: string, value: unknown): Promise<void>;
  claim: ClaimDeposit;
}) {
  const refused = { ok: false } as const;
  const c = command.safeParse(input);
  if (!c.success || !Number.isSafeInteger(chainId) || chainId <= 0) return refused;
  const data = c.data;
  if (data.action === 'read') {
    const prior = organizationMemberRecordSchema.nullable().safeParse(await store.read(data.key));
    return prior.success ? { ok: true, owner, key: data.key, record: prior.data } : refused;
  }
  const { member, key, record, requestDigest, consentRevision, deadline } = data;
  const now = store.now();
  if (member !== owner || record.profile !== 'ap-account-v1' || record.requestDigest !== requestDigest ||
      !Number.isSafeInteger(now) || deadline <= now || deadline - now > 60) return refused;
  const vc = decodeAccountObject(record.credential);
  const subject = vc?.credentialSubject as Record<string, unknown> | undefined;
  const issuer = typeof vc?.issuer === 'string' ? parseDidPkhEip155(vc.issuer) : null;
  if (!vc || !issuer || issuer.chainId !== chainId || accountObjectFault('ApCredentialV1', vc) || key !== `credential.received:organization:${record.profile}:${accountDigest(vc)}` ||
      !Array.isArray(vc.type) || vc.type.length !== 2 || vc.type[0] !== 'VerifiableCredential' || vc.type[1] !== 'OrganizationMember' ||
      subject?.id !== `did:pkh:eip155:${chainId}:${member}` || subject.member !== true || typeof subject.organization !== 'string' || Object.keys(subject).length !== 3 ||
      vc.issuer !== 'did:pkh:' + subject.organization || vc.issuer === subject.id) return refused;
  const existing = await store.read(key);
  if (existing !== null) return { ok: true, result: 'conflict' };
  const recordDigest = accountDigest(record);
  if (await store.claim({ member, key, chainId, requestDigest, consentRevision, deadline, recordDigest }) !== true) return refused;
  const at = store.now();
  if (!Number.isSafeInteger(at) || at < now || at >= deadline) return refused;
  await store.write(key, record);
  return { ok: true, result: 'saved' };
}
