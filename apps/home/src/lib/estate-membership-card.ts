// What the Credentials page says about a person's estate membership. Pure: the page gives it the runtime's view.
// `Verified` is said only for a standing the runtime checked in that read (signature, both status lists, issuer).
import type { MembershipStanding, MembershipView } from '@ap-home/shared/estate-membership';

export interface MembershipCard {
  title: string;
  status: string;
  tone: 'good' | 'warn' | 'bad' | 'muted';
  lines: string[];
  /** The holder may download the signed credential to share it: only while it is valid. */
  canExport: boolean;
}

const STATUS: Record<MembershipStanding, [string, MembershipCard['tone']]> = {
  valid: ['Verified', 'good'], suspended: ['Suspended', 'warn'], revoked: ['Revoked', 'bad'],
  expired: ['Expired', 'warn'], unknown: ['Could not be checked', 'muted'],
};
const day = (iso?: string) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toISOString().slice(0, 10) : null);

/** Null when there is nothing to show: no credential held and nothing wrong. */
export function membershipCard(view: MembershipView | null, estateName: string): MembershipCard | null {
  if (!view || (!view.held && !view.standing)) return null;
  const title = `Member of ${estateName}`;
  if (!view.held || !view.standing) return { title, status: STATUS.unknown[0], tone: 'muted', canExport: false,
    lines: ['Your membership record could not be read. Nothing is assumed from it until it can be.'] };
  const [status, tone] = STATUS[view.standing];
  const until = day(view.validUntil);
  const lines: string[] = [];
  if (view.standing === 'valid') {
    lines.push(`Saved in your vault. ${estateName} issued it when you connected, and anybody you share it with can check it without asking ${estateName}.`);
    if (view.issuer) lines.push(`Issued by ${view.issuer}`);
    if (until) lines.push(`Valid until ${until}`);
  } else if (view.standing === 'suspended') lines.push(`${estateName} has suspended this membership. It can be reinstated.`);
  else if (view.standing === 'revoked') lines.push(`${estateName} has revoked this membership. It cannot be used again.`);
  else if (view.standing === 'expired') lines.push(`This credential ${until ? `ended on ${until}` : 'has ended'}. Connect again to get a new one.`);
  else lines.push('The issuer or its status lists could not be checked just now. It is not treated as valid until they can be.');
  return { title, status, tone, lines, canExport: view.standing === 'valid' };
}
