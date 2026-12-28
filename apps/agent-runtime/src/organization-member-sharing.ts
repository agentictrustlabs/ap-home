// Spec 470. Bounded replay barriers in the holder's object. No identity, agreement,
// invitation, credential, opening, signature or request bytes in serving storage.
import { z } from 'zod';
import { membershipDigest } from './organization-member-profile.js';

const short = z.int().positive();
const binding = { channelBinding: membershipDigest };
const enrollment = { enrollmentDigest: membershipDigest.optional() };
const introduction = { ...enrollment, pairingCommitment: membershipDigest.optional() };
const channel = z.strictObject({
  ...introduction,
  ...binding, expires: short, state: z.enum(['pending', 'approved', 'spent']),
  releaseDigest: membershipDigest.optional(), releaseUntil: short.optional(),
});
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('introduce'), ...binding, ...introduction, expires: short }),
  z.strictObject({ action: z.literal('pending'), ...binding, ...enrollment }),
  z.strictObject({ action: z.literal('decline'), ...binding, ...enrollment }),
  z.strictObject({ action: z.literal('approve'), ...binding, ...enrollment, releaseDigest: membershipDigest, expires: short }),
  z.strictObject({ action: z.literal('take'), ...binding, ...enrollment, releaseDigest: membershipDigest }),
]);
type Storage = { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<unknown> };
const key = 'holder.organization.channels.v1';

/** Call only in the object's serialized, grant-checked section. An old introduction
 * cannot be reopened after a failed reply. Loss of a pending row always fails closed. */
export async function membershipSharing(store: Storage, raw: unknown, now: number) {
  const input = command.safeParse(raw);
  if (!input.success || !Number.isSafeInteger(now)) return { ok: false };
  const c = input.data;
  const saved = await store.get(key);
  const rows = saved === undefined ? [] : channel.array().max(32).parse(saved).filter(r => r.expires > now);
  const current = rows.find(r => r.channelBinding === c.channelBinding);
  if (current && c.enrollmentDigest !== current.enrollmentDigest) return { ok: false };
  if (c.action === 'introduce') {
    if (!!c.enrollmentDigest !== !!c.pairingCommitment ||
        (c.pairingCommitment && rows.some(r => r.pairingCommitment === c.pairingCommitment))) return { ok: false };
    if (current || rows.length >= 32 || now >= c.expires || c.expires - now > 300) return { ok: false };
    rows.push({ channelBinding: c.channelBinding, expires: c.expires, state: 'pending',
      ...(c.enrollmentDigest && { enrollmentDigest: c.enrollmentDigest, pairingCommitment: c.pairingCommitment }) });
  } else if (c.action === 'pending') {
    return { ok: current?.state === 'pending' };
  } else if (c.action === 'decline') {
    if (!current || current.state === 'spent') return { ok: false };
    current.state = 'spent';
  } else if (c.action === 'approve') {
    if (current?.state !== 'pending' || c.expires <= now || c.expires - now > 120) return { ok: false };
    current.state = 'approved';
    current.releaseDigest = c.releaseDigest;
    current.releaseUntil = Math.min(c.expires, current.expires);
  } else {
    if (current?.state !== 'approved' || c.releaseDigest !== current.releaseDigest ||
        !current.releaseUntil || current.releaseUntil <= now) return { ok: false };
    current.state = 'spent';
  }
  await store.put(key, rows);
  return { ok: true };
}
