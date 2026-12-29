// Spec 470. A session permission only for the owner's community profile.
// No ordinary bearer, controller secret, caller-selected key or resource.
import { z } from 'zod';
import type { Hex } from 'viem';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import {
  addr, checkedPrivateRecordReply, command, privateRecordCommand, privateRecordReply, reply, summary,
} from './private-agent.js';
import { checkedPersonProfileReply, personProfileCommand, personProfileReply } from './person-profile.js';

const hash = z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/).transform(x => x as Hex);
const signature = z.string().max(4098).regex(/^0x(?:[a-f0-9]{2})+$/).transform(x => x as Hex);
const time = z.int().positive();
export const personProfileDelegate = '0x9b3dee9f4efef3f0e3710afb9c1994990e5a9799' as const;
export const personProfileTerms = Object.freeze({
  profile: 'ap-person-profile-v1', resource: 'vault:impact-profile',
  audience: 'urn:mcp:server:person', delegate: personProfileDelegate, noSubdelegation: true,
  disclosure: 'owner-profile-in-current-and-deployed-home-v1',
} as const);
export const personProfileGrant = z.strictObject({
  profile: z.literal(personProfileTerms.profile), resource: z.literal(personProfileTerms.resource),
  audience: z.literal(personProfileTerms.audience), delegate: z.literal(personProfileTerms.delegate),
  disclosure: z.literal(personProfileTerms.disclosure), noSubdelegation: z.literal(true),
  operations: z.array(z.enum(['record.get', 'record.put'])).length(2)
    .refine(ops => ops[0] === 'record.get' && ops[1] === 'record.put'),
  owner: addr, iss: z.url({ protocol: /^https$/ }).refine(s => new URL(s).origin === s), chainId: time,
  enrollment: hash, sessionId: hash, nonce: hash, created: time, expires: time,
  method: summary.shape.method, controller: addr.nullable(), kmsKeyRef: z.string().max(80),
}).refine(g => (g.controller !== null) === (g.method === 'siwe-eoa') &&
  g.kmsKeyRef === 'akcs:vault-kek:' + g.owner && g.owner !== g.delegate && g.expires > g.created && g.expires <= g.created + 900);
export type PersonProfileGrant = z.infer<typeof personProfileGrant>;
export function personProfileDigest(grant: PersonProfileGrant): Hex {
  return accountDigest({ domain: 'ap-person-profile-grant-v1', grant: personProfileGrant.parse(grant) });
}
export const personProfileAccess = z.strictObject({
  grant: personProfileGrant, wrapper: z.string().max(16386).regex(/^0x(?:[0-9a-f]{2})+$/).transform(x => x as Hex),
});
export type PersonProfileAccess = z.infer<typeof personProfileAccess>;
export const personProfileRequest = z.strictObject({
  owner: addr, enrollment: hash, expires: time, command: personProfileCommand, authorization: personProfileAccess,
}).refine(q => q.owner === q.authorization.grant.owner && q.enrollment === q.authorization.grant.enrollment &&
  q.expires === q.authorization.grant.expires);
export type PersonProfileRequest = z.infer<typeof personProfileRequest>;

const actions = ['delegate', 'withdraw', 'read'] as const;
const personalGrant = command.refine((c): c is Extract<z.infer<typeof command>, { action: typeof actions[number] }> =>
  c.action === 'delegate' || c.action === 'withdraw' || c.action === 'read');
const personalGrantReply = reply.refine((r): r is Extract<z.infer<typeof reply>, { action: typeof actions[number] }> =>
  r.action === 'delegate' || r.action === 'withdraw' || r.action === 'read');
export const personCommand = z.union([
  personProfileCommand,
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
  personProfileReply, status,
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
  if (cmd.op === 'record.get' || cmd.op === 'record.put') return checkedPersonProfileReply(cmd, r);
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
