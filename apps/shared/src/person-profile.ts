// Spec 470. Project only the public shape of the private contact editor.
// Hidden attestations and extensions stay in the Vault throughout the edit.
import { z } from 'zod';

const line = z.string().max(256).refine(s => !/[\p{Cc}\p{Cs}]/u.test(s));
const locationFields = {
  precision: z.enum(['country', 'region', 'locality', 'address']),
  country: line.optional(), region: line.optional(), locality: line.optional(),
  street: line.optional(), line2: line.optional(), postalCode: line.optional(),
};
const location = z.strictObject(locationFields).refine(l =>
  (!(l.street || l.line2 || l.postalCode) || l.precision === 'address') &&
  (!l.locality || l.precision === 'locality' || l.precision === 'address') &&
  (!l.region || l.precision !== 'country'));

const fields = {
  firstName: line.optional(), lastName: line.optional(), email: line.optional(), phone: line.optional(),
  organizationName: line.optional(), organizationCountry: line.optional(),
  country: line.optional(), city: line.optional(), location: location.optional(),
  about: z.string().max(300).refine(s => !/[\p{Cs}\u0000]/u.test(s)).optional(),
  photo: z.string().max(200000).regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/).optional(),
};
export const personProfileContact = z.strictObject(fields).refine(c => !c.location ||
  ((!c.country || c.country === c.location.country) && (!c.city || c.city === c.location.locality)));
export const personProfile = z.strictObject({ v: z.literal(1), contact: personProfileContact });
const recordType = z.literal('impact-profile');
const revision = z.int().positive().max(2147483647);
export const personProfileCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('record.get'), recordType }),
  z.strictObject({ op: z.literal('record.put'), recordType, record: personProfile,
    revision: z.int().nonnegative().max(2147483646) }),
]);
export const personProfileReply = z.union([
  z.strictObject({ ok: z.literal(true), revision: z.literal(0), record: z.null() }),
  z.strictObject({ ok: z.literal(true), revision, record: personProfile }),
  z.strictObject({ ok: z.literal(true), revision }),
]);
// Ring 0 spec 472 step 2. The person's own ordinary records that a session permission covers before deployment, besides
// the profile: the Library's index and documents, remembered facts, and the spec 473 lists. The same keys, the same
// bodies and the same owner as after deployment. Nothing here is a name that exists only before deployment.
export const OWN_RECORDS = ['content.catalog', 'content.artifact.*', 'memory.facts', 'person.tasks', 'person.addressbook', 'playbook.drafts'] as const;
export const ownRecordType = z.string().max(120)
  .regex(/^(?:content\.catalog|content\.artifact\.[A-Za-z0-9][A-Za-z0-9_-]{0,79}|memory\.facts|person\.tasks|person\.addressbook|playbook\.drafts)$/);
/** Under the size one request to a person's agent may be (agent-runtime person-interactions). */
export const OWN_RECORD_MAX = 300_000;
const json: z.ZodType<unknown> = z.unknown().refine(v => {
  if (v === null || typeof v !== 'object') return false;
  try { return JSON.stringify(v).length <= OWN_RECORD_MAX; } catch { return false; }
});
/** A put with no record removes it. Only a Library document can be removed; an index or a list is emptied by writing it. */
export const ownRecordCommand = z.union([
  z.strictObject({ op: z.literal('record.get'), recordType: ownRecordType }),
  z.strictObject({ op: z.literal('record.put'), recordType: ownRecordType, record: json, revision: z.int().nonnegative().max(2147483646) }),
  z.strictObject({ op: z.literal('record.put'), recordType: ownRecordType.refine(t => t.startsWith('content.artifact.')), record: z.null(),
    revision: z.int().positive().max(2147483646) }),
]);
export type OwnRecordCommand = z.infer<typeof ownRecordCommand>;
export const ownRecordReply = z.union([
  z.strictObject({ ok: z.literal(true), revision: z.literal(0), record: z.null() }),
  z.strictObject({ ok: z.literal(true), revision, record: json }),
  z.strictObject({ ok: z.literal(true), revision }),
  // The revision the caller named is not the one the vault holds: read again, then decide.
  z.strictObject({ ok: z.literal(false), conflict: z.literal(true) }),
]);
export type OwnRecordReply = z.infer<typeof ownRecordReply>;
export function checkedOwnRecordReply(command: OwnRecordCommand, input: unknown): OwnRecordReply | null {
  const parsed = ownRecordReply.safeParse(input);
  if (!parsed.success) return null;
  const reply = parsed.data;
  if (command.op === 'record.get') return reply.ok && 'record' in reply ? reply : null;
  if (!reply.ok) return reply;
  return !('record' in reply) && reply.revision > command.revision ? reply : null;
}
export const isOwnRecord = (c: { recordType: string }): boolean => c.recordType !== 'impact-profile';
export type PersonProfile = z.infer<typeof personProfile>;
export type PersonProfileContact = z.infer<typeof personProfileContact>;
export type PersonProfileCommand = z.infer<typeof personProfileCommand>;
export type PersonProfileReply = z.infer<typeof personProfileReply>;

export function checkedPersonProfileReply(command: PersonProfileCommand, input: unknown): PersonProfileReply | null {
  const parsed = personProfileReply.safeParse(input);
  if (!parsed.success) return null;
  const reply = parsed.data;
  if (command.op === 'record.get') return 'record' in reply ? reply : null;
  return !('record' in reply) && reply.revision === command.revision + 1 ? reply : null;
}

// Use the same field lists to project the contact editor and to merge it
// back into an existing record in the Vault. Neither list comes from a caller.
export const personProfileContactKeys = Object.freeze(Object.keys(fields));
export const personProfileLocationKeys = Object.freeze(Object.keys(locationFields));
