// Spec 470. A session permission only for the owner's community profile.
// No ordinary bearer, controller secret, caller-selected key or resource.
import { privateSignInHomes } from './private-sign-in-homes.js';
import { z } from 'zod';
import type { Hex } from 'viem';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import {
  addr, descriptor, privateRecord, privateRecordId, checkedPrivateRecordReply, command, privateRecordCommand, privateRecordReply, reply, summary,
} from './private-agent.js';
import type { OwnRecordCommand, PersonProfileCommand } from './person-profile.js';
import { checkedOwnRecordReply, checkedPersonProfileReply, isOwnRecord, OWN_RECORDS, ownRecordCommand, ownRecordReply, personProfileCommand, personProfileReply } from './person-profile.js';

const hash = z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/).transform(x => x as Hex);
const signature = z.string().max(4098).regex(/^0x(?:[a-f0-9]{2})+$/).transform(x => x as Hex);
const time = z.int().positive();
/** The Homes where a person can work before their account is deployed. One row each: the Home's own address, its chain, the
 *  estate's issuing agent (also the only delegate a profile permission may name), and the Estate Member definition and
 *  before-deployment policy that Home publishes. A Home that is not listed has none of this. */
export interface PersonHome {
  readonly profile: string; readonly iss: string; readonly estate: string; readonly chainId: number; readonly issuer: Hex;
  readonly definitionDigest: Hex; readonly policyDigest: Hex;
}
export const reservedTerms = Object.freeze({
  profile: 'ap1-estate-membership-request-v2', ...privateSignInHomes.ap1,
  issuer: '0x9b3dee9f4efef3f0e3710afb9c1994990e5a9799',
  definitionDigest: '0x0a9ddfc6d2d42dcbe55ee9b73f969e5a86f84907ae94c5cd8a9b40284e596820',
  policyDigest: '0x6060f97e335f5e3c6920ad0c6267c1dc720719b7090dc834e633d1d26b3cbe4f',
} as const satisfies PersonHome);
export const faithnetTerms = Object.freeze({
  profile: 'faithnet-estate-membership-request-v2', ...privateSignInHomes.faithnet,
  issuer: '0xae7abd2b536d4b7bc9a530cbb81470810492957c',
  definitionDigest: '0x175599dad6b474376fbdfefa3d91d6b58feef1d50a197158572895ef26950d1e',
  policyDigest: '0x5dca6930ff148659bed2a68280a34c5a53a0117f0fe842d4ddc986c07af997da',
} as const satisfies PersonHome);
export const ap3Terms = Object.freeze({
  profile: 'ap3-estate-membership-request-v2', ...privateSignInHomes.ap3,
  issuer: '0x8a3d9b8d980030b37cdaddae487d184918d92990',
  definitionDigest: '0xa1282680a4474ea67d0049c69b05474bc5bd7c9c0f190e23b178984f754dc0e5',
  policyDigest: '0x1c853c7d159739897f3fec0428dfe1cd73ea6a7473782295a88ce9dce351bb9c',
} as const satisfies PersonHome);
export const PERSON_HOMES: readonly PersonHome[] = Object.freeze([reservedTerms, ap3Terms, faithnetTerms]);
/** The row for a Home's own address on its own chain. */
export const personHomeAt = (iss: string | undefined, chainId: number): PersonHome | null =>
  PERSON_HOMES.find(h => h.iss === iss && h.chainId === chainId) ?? null;
/** The row for the estate and chain a Worker's settings name. */
export const personHomeOf = (env: { ESTATE_ID?: string; CHAIN_ID?: string }): PersonHome | null =>
  PERSON_HOMES.find(h => h.estate === env.ESTATE_ID && String(h.chainId) === env.CHAIN_ID) ?? null;

// Ring 0 spec 472 step 2. One permission per session for the person's own ordinary records: the profile, and the
// records `OWN_RECORDS` names. Each is the same record after deployment.
export const personProfileTerms = Object.freeze({
  profile: 'ap-person-records-v1', resources: ['vault:impact-profile', ...OWN_RECORDS.map(r => `vault:${r}` as const)],
  audience: 'urn:mcp:server:person', noSubdelegation: true,
  disclosure: 'owner-records-in-current-and-deployed-home-v1',
} as const);
/** Whether the permission's own list names this record. */
export const grantCovers = (resources: readonly string[], recordType: string): boolean => {
  const name = `vault:${recordType}`;
  return resources.some(r => r.endsWith('.*') ? name.startsWith(r.slice(0, -1)) && name.length > r.length - 1 : r === name);
};
export const personProfileGrant = z.strictObject({
  profile: z.literal(personProfileTerms.profile),
  resources: z.array(z.string().max(60)).refine(r => JSON.stringify(r) === JSON.stringify(personProfileTerms.resources)),
  audience: z.literal(personProfileTerms.audience), delegate: addr,
  disclosure: z.literal(personProfileTerms.disclosure), noSubdelegation: z.literal(true),
  operations: z.array(z.enum(['record.get', 'record.put'])).length(2)
    .refine(ops => ops[0] === 'record.get' && ops[1] === 'record.put'),
  owner: addr, iss: z.url({ protocol: /^https$/ }).refine(s => new URL(s).origin === s), chainId: time,
  enrollment: hash, sessionId: hash, nonce: hash, created: time, expires: time,
  method: summary.shape.method, controller: addr.nullable(), kmsKeyRef: z.string().max(80),
}).refine(g => personHomeAt(g.iss, g.chainId)?.issuer === g.delegate && (g.controller !== null) === (g.method === 'siwe-eoa') &&
  g.kmsKeyRef === 'akcs:vault-kek:' + g.owner && g.owner !== g.delegate && g.expires > g.created && g.expires <= g.created + 900);
export type PersonProfileGrant = z.infer<typeof personProfileGrant>;
export function personProfileDigest(grant: PersonProfileGrant): Hex {
  return accountDigest({ domain: 'ap-person-records-grant-v1', grant: personProfileGrant.parse(grant) });
}
export const personProfileAccess = z.strictObject({
  grant: personProfileGrant, wrapper: z.string().max(16386).regex(/^0x(?:[0-9a-f]{2})+$/).transform(x => x as Hex),
});
export type PersonProfileAccess = z.infer<typeof personProfileAccess>;
export const personProfileRequest = z.strictObject({
  owner: addr, enrollment: hash, expires: time, command: z.union([personProfileCommand, ownRecordCommand]), authorization: personProfileAccess,
}).refine(q => q.owner === q.authorization.grant.owner && q.enrollment === q.authorization.grant.enrollment &&
  q.expires === q.authorization.grant.expires);
export type PersonProfileRequest = z.infer<typeof personProfileRequest>;

// A separate proof of control for estate enrollment. The session and enrollment
// commitments are never the Home cookie or the underlying sign-in identifier.
export const reservedRequest = z.strictObject({
  profile: z.string(), iss: z.string(), estate: z.string(), issuer: addr, chainId: time, owner: addr,
  definitionDigest: hash, policyDigest: hash,
  sessionId: hash, enrollment: hash, initializationDigest: hash, nonce: hash, created: time, expires: time,
  method: summary.shape.method, controller: addr.nullable(),
}).refine(p => {
  const home = personHomeAt(p.iss, p.chainId);
  return !!home && (Object.keys(home) as (keyof PersonHome)[]).every(k => p[k] === home[k]);
}).refine(p => p.expires === p.created + 300 && p.owner !== p.issuer && (p.controller !== null) === (p.method === 'siwe-eoa'));
export type ReservedRequest = z.infer<typeof reservedRequest>;
export const reservedRequestDigest = (p: ReservedRequest) => accountDigest(reservedRequest.parse(p));
// The two tags below kept their first estate's name. The request's digest and the enrollment say which estate it is.
export const reservedOperation = (proof: ReservedRequest) =>
  accountDigest({ type: 'ap1-reserved-issuance-operation-v2', request: reservedRequestDigest(proof) });
export const reservedAuthorization = z.strictObject({
  proof: reservedRequest, plan: descriptor, signature,
});
export type ReservedAuthorization = z.infer<typeof reservedAuthorization>;
const vc = z.string().max(16384).regex(/^[\w-]+\.[\w-]+\.[\w-]+$/);
export const reservedHolder = z.strictObject({
  profile: z.literal('ap1-reserved-estate-holder-v2'), owner: addr, enrollment: hash, credential: vc, id: privateRecordId,
});
export const memberCommand = z.discriminatedUnion('op', [
  z.strictObject({ op:z.literal('member.check') }),
  z.strictObject({ op:z.literal('member.prepare') }),
  z.strictObject({ op:z.literal('member.issue'), nonce:hash, signature }),
]);
export type MemberCommand = z.infer<typeof memberCommand>;
const prepared = z.strictObject({ op:z.literal('member.prepare'), proof:reservedRequest, digest:hash })
  .refine(p => p.digest === reservedRequestDigest(p.proof));
const standing = z.strictObject({
  op:z.enum(['member.check','member.issue']),
  state:z.enum(['ready','pending','unavailable','approval','expired','revoked','suspended']),credential:vc.optional(),
}).refine(r => (r.state === 'ready') === !!r.credential);
export const memberReply = z.union([prepared,standing]);
export type MemberReply = z.infer<typeof memberReply>;

// Internal RPC only. The public handler accepts only the three member commands.
const enrollCommand = z.discriminatedUnion('op', [
  z.strictObject({op:z.literal('enroll.begin'),command:memberCommand}),
  z.strictObject({op:z.literal('enroll.store'),operation:hash,credential:vc}),
  z.strictObject({op:z.literal('enroll.current')}),
]);
const enrollReply = z.union([
  z.strictObject({op:z.literal('enroll.begin'), result:z.union([
    prepared, z.strictObject({state:z.literal('approval')}),
    z.strictObject({state:z.literal('stored'),credential:vc}),
    z.strictObject({state:z.literal('proven'),authorization:reservedAuthorization}),
  ])}),
  z.strictObject({op:z.literal('enroll.store'),credential:vc}),
  z.strictObject({op:z.literal('enroll.current')}),
]);

const requestId = privateRecordId;
const askRecord = z.strictObject({
  kind: z.enum(['note', 'task']), title: privateRecord.shape.title, body: privateRecord.shape.body,
});
const assignment = z.record(z.string(), z.unknown()).nullable();
export const personAskAssignmentRequest = z.strictObject({
  owner: addr, enrollment: hash, sessionId: hash, requestId, expires: time,
});
export type PersonAskAssignmentRequest = z.infer<typeof personAskAssignmentRequest>;
export const personAskAssignmentReply = z.strictObject({ ok: z.literal(true), assignment });
export type PersonAskAssignmentReply = z.infer<typeof personAskAssignmentReply>;
export const personAskProposal = z.strictObject({
  profile: z.literal('ap-person-ask-proposal-v1'), owner: addr, iss: z.string(), chainId: time,
  enrollment: hash, sessionId: hash, requestId, proposalId: requestId, created: time, expires: time,
  record: askRecord, playbookDigest: hash,
}).refine(p => p.expires > p.created && p.expires <= p.created + 300 && p.requestId !== p.proposalId);
export type PersonAskProposal = z.infer<typeof personAskProposal>;

// These four operations exist only on the private service binding.
const askGateCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('ask.begin'), requestId, noteId: requestId.optional() }),
  z.strictObject({ op: z.literal('ask.stage'), requestId, proposalId: requestId, playbookDigest: hash, record: askRecord }),
  z.strictObject({ op: z.literal('ask.consume'), requestId, proposalId: requestId }),
  z.strictObject({ op: z.literal('ask.current') }),
]);
const askGateReply = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('ask.begin'), expires: time, assignment,
    note: privateRecord.pick({ title: true, body: true }).optional() }),
  z.strictObject({ op: z.literal('ask.stage'), proposalId: requestId }),
  z.strictObject({ op: z.literal('ask.consume'), record: askRecord, playbookDigest: hash, assignment }),
  z.strictObject({ op: z.literal('ask.current'), expires: time }),
]);
const plainText = z.string().trim().min(1).refine(s => !/[\p{Cs}\p{Cc}]/u.test(s.replace(/[\r\n\t]/g, '')));
export const personAskCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('person.ask'), requestId, message: plainText.max(2000), noteId: requestId.optional() }),
  z.strictObject({ op: z.literal('person.confirm'), requestId, proposalId: requestId }),
]);
export type PersonAskCommand = z.infer<typeof personAskCommand>;
export const personAskReply = z.strictObject({
  op: z.enum(['person.ask', 'person.confirm']), requestId,
  kind: z.enum(['answer', 'clarify', 'proposal', 'done', 'unavailable']),
  text: plainText.max(8000), playbook: plainText.max(160), proposalId: requestId.optional(),
}).refine(r => (r.kind === 'proposal') === !!r.proposalId &&
  (r.kind === 'unavailable' || (r.op === 'person.confirm') === (r.kind === 'done')));
export type PersonAskReply = z.infer<typeof personAskReply>;
export function checkedPersonAskReply(cmd: PersonAskCommand, raw: unknown): PersonAskReply | null {
  const r = personAskReply.safeParse(raw);
  return r.success && r.data.op === cmd.op && r.data.requestId === cmd.requestId ? r.data : null;
}

const actions = ['delegate', 'withdraw', 'read'] as const;
const personalGrant = command.refine((c): c is Extract<z.infer<typeof command>, { action: typeof actions[number] }> =>
  c.action === 'delegate' || c.action === 'withdraw' || c.action === 'read');
const personalGrantReply = reply.refine((r): r is Extract<z.infer<typeof reply>, { action: typeof actions[number] }> =>
  r.action === 'delegate' || r.action === 'withdraw' || r.action === 'read');
export const personCommand = z.union([
  memberCommand, enrollCommand, askGateCommand, personProfileCommand, ownRecordCommand,
  z.strictObject({ op: z.literal('profile.status') }),
  z.strictObject({ op: z.literal('profile.open') }),
  z.strictObject({ op: z.literal('profile.prepare') }),
  z.strictObject({ op: z.literal('profile.enable'), nonce: hash, confirm: z.literal(true), signature: signature.optional() }),
  z.strictObject({ op: z.literal('profile.disable') }),
  z.strictObject({ op: z.literal('personal.record'), command: privateRecordCommand.refine(c =>
    c.kind !== 'profile' || c.action === 'list' || c.action === 'get') }),
  z.strictObject({ op: z.literal('personal.grant'), command: personalGrant }),
]);
const status = z.strictObject({
  op: z.enum(['profile.status','profile.open','profile.enable','profile.disable']),
  enabled: z.boolean(), expires: time.nullable(), manual: z.literal(true).optional(),
}).refine(r => r.enabled === (r.expires !== null) &&
  (!r.manual || (r.op === 'profile.status' && !r.enabled)) &&
  (r.op === 'profile.status' || r.enabled === (r.op === 'profile.enable' || r.op === 'profile.open')));
export const personReply = z.union([
  memberReply, enrollReply, askGateReply, personProfileReply, ownRecordReply, status,
  z.strictObject({ op: z.literal('profile.prepare'), grant: personProfileGrant, digest: hash })
    .refine(r => personProfileDigest(r.grant) === r.digest),
  z.strictObject({ op: z.literal('personal.record'), result: privateRecordReply }),
  z.strictObject({ op: z.literal('personal.grant'), result: personalGrantReply }),
]);
export type PersonCommand = z.infer<typeof personCommand>;
export type PersonReply = z.infer<typeof personReply>;
export function checkedPersonReply(cmd: PersonCommand, input: unknown): PersonReply | null {
  const parsed = personReply.safeParse(input);
  if (!parsed.success) return null;
  const r = parsed.data;
  if (cmd.op === 'record.get' || cmd.op === 'record.put') return isOwnRecord(cmd) ? checkedOwnRecordReply(cmd as OwnRecordCommand, input) : checkedPersonProfileReply(cmd as PersonProfileCommand, r);
  if (!('op' in r) || cmd.op !== r.op) return null;
  if (r.op === 'personal.record') return cmd.op === r.op && checkedPrivateRecordReply(cmd.command, r.result) ? r : null;
  if (r.op === 'personal.grant') {
    if (cmd.op !== r.op || r.result.action !== cmd.command.action) return null;
    if (r.result.action === 'delegate' && (cmd.command.action !== 'delegate' ||
        r.result.record.delegate !== cmd.command.delegate)) return null;
  }
  return r;
}

export const personInteraction = z.strictObject({
  iss: z.string(), chainId: time, agent: addr, session: hash, command: personCommand,
});
export type PersonInteraction = z.infer<typeof personInteraction>;
export interface PersonAccessGate {
  interact(input: PersonInteraction): Promise<PersonReply | null>;
}
