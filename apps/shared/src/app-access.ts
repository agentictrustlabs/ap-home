// Spec 471 step 2. An app keeps one person's own records while their account stays undeployed.
//
// This is not a delegation and is never read as one. It names one registered app, that app's one folder and two
// operations. The person's initial credential signs it, and it holds only while the chain says the account has no code. An undeployed account cannot send a transaction, so nothing on chain can say the
// permission was withdrawn: the person's vault says so, and reads it in the same statement as every record.
import { z } from 'zod';
import type { Hex } from 'viem';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { addr, summary } from './private-agent.js';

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
export const APP_SAVES_PER_MINUTE = 120;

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

// The app's side (Ring 0 spec 472). It asks the person's own agent, at the same door and in the same words as for anyone
// (`POST /harness/ask`, one `library.*` step), and signs these terms over the exact body. The agent runs its ordinary
// Library over the vault. The vault checks these terms itself, in the same statement as the records it opens.
const unsigned = { iss: origin, chainId: time, owner: addr, client_id: appClientId, ref: hash, at: time, bodyHash: hash };
export const appAsk = z.strictObject({ ...unsigned, signature: z.string().regex(/^0x[a-f0-9]{130}$/).transform(x => x as Hex) });
export type AppAsk = z.infer<typeof appAsk>;
/** What the app's key signs. Any app can compute it: canonical JSON of these fields under this domain. */
export const appAskDigest = (q: Omit<AppAsk, 'signature'>): Hex =>
  accountDigest({ domain: 'ap-reserved-app-ask-v1', ask: z.strictObject(unsigned).parse(q) });
export const APP_ASK_SCHEME = 'AP-App-Access';

// The agent to the vault, on a private binding. The view is the app's folder and nothing else: the vault never hands
// over, and never lets go of, an index entry outside it.
export const appDocumentId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/i);
const row = z.record(z.string(), z.unknown());
export const appLibraryRequest = z.strictObject({ ask: appAsk, command: z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('read'), ids: z.array(appDocumentId).max(2) }),
  /** One document and its index entry. `base` is the index version they were made from; -1 when there was no index. */
  z.strictObject({ op: z.literal('save'), base: z.int().min(-1), entry: row, document: row }),
]) });
export type AppLibraryRequest = z.infer<typeof appLibraryRequest>;
export const appRefusals = ['not_allowed', 'deployed', 'conflict', 'full', 'busy', 'unavailable'] as const;
export type AppRefusal = (typeof appRefusals)[number];
export type AppLibraryReply =
  | { op: 'read'; base: number; entries: Array<Record<string, unknown>>; documents: Record<string, Record<string, unknown>> }
  | { op: 'save' } | { refused: AppRefusal };
export interface PersonAppLibrary { library(input: AppLibraryRequest): Promise<AppLibraryReply> }

/** The gate to the vault: keep, look up and stop a permission. It is the person's record, and lives nowhere else. */
export interface AppPermission { client_id: string; ref: Hex; app: Hex; enrollment: Hex; expires: number }
export interface AppPermissions {
  permitApp(owner: Hex, ref: Hex): Promise<boolean>;
  permittedApps(owner: Hex): Promise<AppPermission[]>;
  stopApp(owner: Hex, client_id: string): Promise<void>;
}
