'use client';
// The person's membership of this estate, as the runtime found it in this read. The credential never comes to the
// browser with the view: `onExport` asks the runtime for it, at the holder's own request, and saves it as a file the
// holder can hand to any verifier (the estate's DID document and status lists are public).
import { useState } from 'react';
import type { MembershipView } from '@ap-home/shared/estate-membership';
import { membershipCard } from '../../lib/estate-membership-card';
import { btnSty, errorText, mutedText } from './theme';

export interface MembershipExport { credential: string; mediaType: string }

export function EstateMembershipCard({ view, estate, onExport }: {
  view: MembershipView | null; estate: string; onExport?: () => Promise<MembershipExport | null>;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const card = membershipCard(view, estate);
  if (!card) return null;
  const save = async () => {
    if (!onExport) return;
    setBusy(true); setErr('');
    try {
      const out = await onExport();
      if (!out) { setErr('The credential could not be checked just now, so it was not exported.'); return; }
      const url = URL.createObjectURL(new Blob([out.credential], { type: out.mediaType }));
      const a = Object.assign(document.createElement('a'), { href: url, download: 'estate-membership.vc.jwt' });
      a.click();
      URL.revokeObjectURL(url);
    } catch { setErr('The credential could not be exported.'); } finally { setBusy(false); }
  };
  return (
    <div>
      <div role="status"><strong>{card.title}</strong> · {card.status}</div>
      <div style={mutedText}>
        {card.lines.map((line) => <p key={line} style={{ overflowWrap: 'anywhere' }}>{line}</p>)}
      </div>
      {card.canExport && onExport &&
        <button type="button" style={btnSty} disabled={busy} onClick={() => void save()}>{busy ? 'Checking…' : 'Download credential'}</button>}
      {err && <div role="alert" style={errorText}>{err}</div>}
    </div>
  );
}
