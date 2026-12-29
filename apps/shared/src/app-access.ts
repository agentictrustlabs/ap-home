// Spec 471 step 2. An app keeps one person's own records while their account stays undeployed.
//
// This is not a delegation and is never read as one. It names one registered app, that app's one folder and two
// operations. The person's initial credential signs it, the private gate alone accepts it, and only while the chain
// says the account has no code. An undeployed account cannot send a transaction, so nothing on chain can say the
// permission was withdrawn: the gate's own row says so, and it is read on every request.
import { z } from 'zod';
import type { Hex } from 'viem';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { addr, privateBodyBytes, summary } from './private-agent.js';

const hash = z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/).transform(x => x as Hex);
const time = z.int().positive();
const origin = z.url({ protocol: /^https$/ }).refine(s => new URL(s).origin === s);
export const appClientId = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
const folder = appClientId;

/** Nothing can rotate an undeployed account's credential. This bounds what a stolen one is worth to an app. */
export const APP_ACCESS_SECONDS = 7 * 24 * 60 * 60;
/** How far an app's signed request may be from the gate's clock. */
export const APP_REQUEST_SECONDS = 60;
/** A permission with less than this left is asked for again, so nobody is signed out minutes after signing in. */
export const APP_CONTINUE_SECONDS = 24 * 60 * 60;
export const APP_RECORDS_MAX = 600;
export const APP_REQUESTS_PER_MINUTE = 240;

/** Which apps may be allowed at all, at the gate itself (`PRIVATE_APPS`). Removing one stops its use at once. */
export const reservedApp = z.strictObject({ client_id: appClientId, name: z.string().trim().min(1).max(80), key: addr, folder });
export const reservedApps = z.array(reservedApp).min(1).max(32)
  .refine(rows => new Set(rows.map(r => r.client_id)).size === rows.length);
export type ReservedApp = z.infer<typeof reservedApp>;

export const appAccessGrant = z.strictObject({
  profile: z.literal('ap-reserved-app-access-v1'), iss: origin, chainId: time, owner: addr, enrollment: hash,
  initializationDigest: hash, method: summary.shape.method, controller: addr.nullable(),
  client_id: appClientId, app: addr, folder, operations: z.array(z.enum(['record.read', 'record.save'])).length(2)
    .refine(o => o[0] === 'record.read' && o[1] === 'record.save'),
  nonce: hash, created: time, expires: time,
}).refine(g => g.owner !== g.app && g.expires === g.created + APP_ACCESS_SECONDS &&
  (g.controller !== null) === (g.method === 'siwe-eoa'));
export type AppAccessGrant = z.infer<typeof appAccessGrant>;
export const appAccessDigest = (g: AppAccessGrant): Hex =>
  accountDigest({ domain: 'ap-reserved-app-access-grant-v1', grant: appAccessGrant.parse(g) });
export const appAccess = z.strictObject({
  grant: appAccessGrant, wrapper: z.string().max(16386).regex(/^0x(?:[0-9a-f]{2})+$/).transform(x => x as Hex),
});
export type AppAccess = z.infer<typeof appAccess>;

// The person's side: only from their own signed-in Home session.
const session = { agent: addr, session: hash };
export const appAccessCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('prepare'), ...session, client_id: appClientId }),
  z.strictObject({ op: z.literal('approve'), ...session, client_id: appClientId, nonce: hash,
    signature: z.string().max(4098).regex(/^0x(?:[a-f0-9]{2})+$/).transform(x => x as Hex).optional() }),
  // Sign in again under a permission the person already gave. It gives nothing new and does not extend it.
  z.strictObject({ op: z.literal('continue'), ...session, client_id: appClientId }),
  z.strictObject({ op: z.literal('list'), ...session }),
  z.strictObject({ op: z.literal('withdraw'), ...session, client_id: appClientId }),
]);
export const appAccessQuery = z.strictObject({ iss: origin, chainId: time, command: appAccessCommand });
export type AppAccessQuery = z.infer<typeof appAccessQuery>;
export const appAccessReply = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('prepare'), name: z.string(), grant: appAccessGrant, digest: hash }),
  z.strictObject({ op: z.literal('approve'), ref: hash, client_id: appClientId, app: addr, owner: addr, expires: time }),
  z.strictObject({ op: z.literal('continue'), ref: hash, client_id: appClientId, app: addr, owner: addr, expires: time }),
  z.strictObject({ op: z.literal('list'), owner: addr,
    apps: z.array(z.strictObject({ client_id: appClientId, name: z.string().nullable(), expires: time })).max(32) }),
  z.strictObject({ op: z.literal('withdraw') }),
]);
export type AppAccessReply = z.infer<typeof appAccessReply>;

// The app's side. A name is a path inside the app's own folder. It can never leave it.
export const appRecordName = z.string().max(200)
  .regex(/^(?:[A-Za-z0-9_~][A-Za-z0-9_.~-]{0,79}\/){0,5}[A-Za-z0-9_~][A-Za-z0-9_.~-]{0,79}$/);
const text = z.string().max(privateBodyBytes)
  .refine(s => !/\p{Cs}/u.test(s) && new TextEncoder().encode(s).length <= privateBodyBytes);
const revision = z.int().min(0).max(2147483646);
export const appRecordCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('read'), name: appRecordName }),
  z.strictObject({ op: z.literal('list') }),
  /** `revision` is the one the app last read; 0 creates. A record that moved since is a conflict, never overwritten. */
  z.strictObject({ op: z.literal('save'), name: appRecordName, revision, text }),
]);
export type AppRecordCommand = z.infer<typeof appRecordCommand>;
const unsigned = { iss: origin, chainId: time, owner: addr, client_id: appClientId, ref: hash, at: time, command: appRecordCommand };
export const appRecordRequest = z.strictObject({
  ...unsigned, signature: z.string().regex(/^0x[a-f0-9]{130}$/).transform(x => x as Hex),
});
export type AppRecordRequest = z.infer<typeof appRecordRequest>;
/** What the app's key signs. Any app can compute it: canonical JSON of these fields under this domain. */
export const appRequestDigest = (q: Omit<AppRecordRequest, 'signature'>): Hex =>
  accountDigest({ domain: 'ap-reserved-app-request-v1', request: z.strictObject(unsigned).parse(q) });

export const appRefusals = ['not_allowed', 'deployed', 'conflict', 'full', 'busy', 'unavailable'] as const;
const entry = z.strictObject({ name: appRecordName, revision: z.int().positive() });
export const appRecordReply = z.union([
  z.strictObject({ op: z.literal('read'), record: entry.extend({ text }).nullable() }),
  z.strictObject({ op: z.literal('list'), records: z.array(entry).max(APP_RECORDS_MAX) }),
  z.strictObject({ op: z.literal('save'), record: entry }),
  z.strictObject({ refused: z.enum(appRefusals) }),
]);
export type AppRecordReply = z.infer<typeof appRecordReply>;
export function checkedAppRecordReply(cmd: AppRecordCommand, raw: unknown): AppRecordReply | null {
  const r = appRecordReply.safeParse(raw).data;
  if (!r) return null;
  if ('refused' in r) return r;
  if (r.op !== cmd.op) return null;
  if (r.op === 'read' && r.record && cmd.op === 'read' && r.record.name !== cmd.name) return null;
  if (r.op === 'save' && cmd.op === 'save' && (r.record.name !== cmd.name || r.record.revision !== cmd.revision + 1)) return null;
  return r;
}

/** After deployment: the app reads what it kept here, to move it into the person's own Library. The authority is the
 *  deployed account's ordinary, revocable delegation, which the runtime checked. `app` is the key that delegation names. */
export const appCarryRequest = z.strictObject({ iss: origin, chainId: time, owner: addr, client_id: appClientId, app: addr,
  command: appRecordCommand.refine((c): c is Exclude<AppRecordCommand, { op: 'save' }> => c.op !== 'save') });
export type AppCarryRequest = z.infer<typeof appCarryRequest>;

/** Gate to vault, on the private binding only. The gate has already decided. */
export const appVaultRequest = z.strictObject({ owner: addr, enrollment: hash, client_id: appClientId, folder,
  expires: time, command: appRecordCommand });
export type AppVaultRequest = z.infer<typeof appVaultRequest>;

export interface ReservedAppRecords {
  appRecord(input: AppRecordRequest): Promise<AppRecordReply | null>;
  appCarry(input: AppCarryRequest): Promise<AppRecordReply | null>;
}
