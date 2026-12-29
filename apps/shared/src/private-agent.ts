// Spec 470. Server-to-server transport. Only Home can attest the original
// credential ceremony. None of these inputs are accepted as a general session.
import { z } from 'zod';
import type { Hex } from 'viem';
export { privateSignInHomes, privateSignInHomeForChain, privateSignInHomeOf } from './private-sign-in-homes.js';
export { HOME_SIWE_STATEMENT } from './home-siwe.js';
export type PrivateAgentProof =
  | { kind: 'google'; iss: 'https://accounts.google.com'; sub: string; rotation: 0; nonce: string }
  | { kind: 'email'; hash: string; rotation: number; nonce: string }
  | { kind: 'passkey'; credentialIdDigest: Hex; x: Hex; y: Hex; challenge: Hex; signature: Hex }
  | { kind: 'siwe-eoa'; eoa: Hex; message: string; signature: Hex; nonce: string };
export interface PrivateAgentLogin {
  iss: string; aud: string; chainId: number; agent: Hex; proof: PrivateAgentProof;
}
export type PrivateMethod = PrivateAgentProof['kind'];
export const privateRecordKinds = ['profile','contact','note','task','memory','playbook','credential','setting'] as const;
export const privateRecordKind = z.enum(privateRecordKinds);
export const privateRecordId = z.uuidv4().refine(s => s === s.toLowerCase());
export const privateRecordLimit = 50;
export const privateRecordCapacity = (kind: PrivateRecordKind) =>
  kind === 'profile' || kind === 'setting' ? 1 : privateRecordLimit;
export const privateBodyBytes = 32 * 1024;
const privateTitle = z.string().min(1).max(160).refine(s => s.trim() === s && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s));
const privateBody = z.string().max(privateBodyBytes)
  .refine(s => !/\p{Cs}/u.test(s) && new TextEncoder().encode(s).length <= privateBodyBytes);
const revision = z.int().positive().max(2147483647);
export const privateRecordMeta = z.strictObject({ id: privateRecordId, title: privateTitle, revision });
export const privateRecord = privateRecordMeta.extend({ body: privateBody });
export const privateRecordInput = privateRecord.extend({ revision: z.int().nonnegative().max(2147483646) });
const reads = [
  z.strictObject({ action: z.literal('list'), kind: privateRecordKind }),
  z.strictObject({ action: z.literal('get'), kind: privateRecordKind, id: privateRecordId }),
] as const;
const recordActions = [
  ...reads,
  z.strictObject({ action: z.literal('save'), kind: privateRecordKind, record: privateRecordInput }),
  z.strictObject({ action: z.literal('remove'), kind: privateRecordKind, id: privateRecordId, revision }),
] as const;
const recordReplies = [
  z.strictObject({ action: z.literal('list'), kind: privateRecordKind,
    records: z.array(privateRecordMeta).max(privateRecordLimit).refine(list => new Set(list.map(r => r.id)).size === list.length) }),
  z.strictObject({ action: z.literal('get'), kind: privateRecordKind, record: privateRecord }),
  z.strictObject({ action: z.literal('save'), kind: privateRecordKind, record: privateRecord }),
  z.strictObject({ action: z.literal('remove'), kind: privateRecordKind, id: privateRecordId }),
] as const;
export const privateRecordCommand = z.discriminatedUnion('action', recordActions);
export const privateRecordRead = z.discriminatedUnion('action', reads);
export const privateRecordReply = z.discriminatedUnion('action', recordReplies);
export type PrivateRecordKind = z.infer<typeof privateRecordKind>;
export type PrivateRecord = z.infer<typeof privateRecord>;
export type PrivateRecordMeta = z.infer<typeof privateRecordMeta>;
export type PrivateRecordCommand = z.infer<typeof privateRecordCommand>;
export type PrivateRecordRead = z.infer<typeof privateRecordRead>;
export type PrivateRecordReply = z.infer<typeof privateRecordReply>;
// An authenticated post-deployment archive may additionally include the
// estate-issued record. The owner collection keeps its original quota.
const archiveCredentials = z.strictObject({ action: z.literal('list'), kind: z.literal('credential'),
  records: z.array(privateRecordMeta).max(privateRecordLimit + 1)
    .refine(records => new Set(records.map(r=>r.id)).size === records.length) });
export function checkedPrivateArchiveReply(cmd: PrivateRecordRead, answer: unknown): PrivateRecordReply | null {
  if (cmd.action === 'list' && cmd.kind === 'credential') return archiveCredentials.safeParse(answer).data ?? null;
  return checkedPrivateRecordReply(cmd,answer);
}
export function checkedPrivateRecordReply(cmd: PrivateRecordCommand, answer: unknown): PrivateRecordReply | null {
  const r = privateRecordReply.parse(answer);
  if (r.action !== cmd.action || r.kind !== cmd.kind ||
      (r.action === 'list' && r.records.length > privateRecordCapacity(cmd.kind))) return null;
  if (r.action === 'save' && (cmd.action !== 'save' || r.record.id !== cmd.record.id ||
      r.record.revision !== cmd.record.revision + 1 || r.record.title !== cmd.record.title || r.record.body !== cmd.record.body)) return null;
  if (r.action === 'get' && (cmd.action !== 'get' || r.record.id !== cmd.id)) return null;
  if (r.action === 'remove' && (cmd.action !== 'remove' || r.id !== cmd.id)) return null;
  return r;
}
export type PrivateAgentAction =
  | PrivateRecordCommand
  | { action: 'summary' | 'logout' }
  | { action: 'delegate'; delegate: Hex; displayName: string; confirm: true }
  | { action: 'withdraw'; grant: Hex }
  | { action: 'read'; grant: Hex; owner: Hex };
export type PrivateGrant = { grant: Hex; delegate: Hex; expires: number };
export type PrivateReply =
  | PrivateRecordReply
  | { action: 'summary'; method: PrivateMethod; agent: Hex; chainId: number; expires: number; grants: PrivateGrant[] }
  | { action: 'logout' | 'withdraw' }
  | { action: 'delegate'; record: PrivateGrant }
  | { action: 'read'; displayName: string };
export interface PrivateAgentGate {
  workspace?(input: import('./workspace-session.js').WorkspaceQuery): Promise<import('./workspace-session.js').WorkspaceReply | null>;
  /** Spec 471: an app keeps the person's own records before deployment. */
  apps?(input: import('./app-access.js').AppAccessQuery): Promise<import('./app-access.js').AppAccessReply | null>;
  archive?(input: { iss: string; chainId: number; agent: Hex; command: PrivateRecordRead }): Promise<PrivateRecordReply | null>;
  open(input: PrivateAgentLogin): Promise<{ session: Hex; agent: Hex; expires: number; method: PrivateMethod } | null>;
  state(input: { iss: string; chainId: number; agent: Hex }): Promise<'absent' | 'reserved' | 'deployed' | 'unavailable'>;
  act(input: { iss: string; chainId: number; agent: Hex; session: Hex; command: PrivateAgentAction }): Promise<PrivateReply | null>;
}

export const addr = z.string().regex(/^0x(?!0{40}$)[a-f0-9]{40}$/).transform(x => x as Hex);
const hash = z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/).transform(x => x as Hex);
export const privateDisplayName = z.string().min(1).max(160)
  .refine(v => v.trim() === v && !/[\p{Cc}\p{Cf}]/u.test(v));
const bytes = z.string().max(16386).regex(/^0x(?:[a-f0-9]{2})+$/).transform(v => v as Hex);
const email = z.strictObject({ hash: z.string().regex(/^[a-f0-9]{64}$/), rotation: z.literal(0) });
export const googleSubject = z.string().regex(/^[\x21-\x7e]{1,255}$/).refine(value => !value.includes('#'));
export const googleCustody = z.strictObject({
  iss: z.literal('https://accounts.google.com'), sub: googleSubject, rotation: z.literal(0),
});
export const descriptor = z.strictObject({ chainId: z.int().positive(), address: addr, factory: addr,
  factoryCalldata: bytes, initializationDigest: hash });
export const enrolled = z.strictObject({
  plan: descriptor, subject: hash, method: z.enum(['email','passkey','siwe-eoa','google']),
  custody: z.union([email.extend({ signer: addr }), googleCustody.extend({ signer: addr })]).optional(),
});
export const signedGrant = z.strictObject({ delegate: addr, grant: hash, created: z.int().positive(), expires: z.int().positive(),
  salt: hash, displayName: privateDisplayName, signature: bytes, entitlement: bytes });
export const summary = z.strictObject({ session: hash, agent: addr, expires: z.int().positive(),
  method: z.enum(['email','passkey','siwe-eoa','google']) });
const grant = z.strictObject({ grant: hash, delegate: addr, expires: z.int().positive() });
export const command = z.discriminatedUnion('action', [
  ...recordActions,
  z.strictObject({ action: z.literal('summary') }), z.strictObject({ action: z.literal('logout') }),
  z.strictObject({ action: z.literal('delegate'), delegate: addr, displayName: privateDisplayName, confirm: z.literal(true) }),
  z.strictObject({ action: z.literal('withdraw'), grant: hash }),
  z.strictObject({ action: z.literal('read'), owner: addr, grant: hash }),
]);
export const reply = z.discriminatedUnion('action', [
  ...recordReplies,
  z.strictObject({ action: z.literal('summary'), agent: addr, method: summary.shape.method,
    chainId: z.int().positive(), expires: z.int().positive(), grants: z.array(grant).max(32) }),
  z.strictObject({ action: z.literal('withdraw') }),
  z.strictObject({ action: z.literal('delegate'), record: grant }),
  z.strictObject({ action: z.literal('read'), displayName: z.string().min(1).max(160) }),
]);

export const sessionParts = z.tuple([addr, hash]);
