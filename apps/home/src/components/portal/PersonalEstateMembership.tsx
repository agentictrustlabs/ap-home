'use client';
// The signed-in person's membership of this estate on their Credentials page. Opening the page is a connection: the
// runtime asks the estate for the credential when none is held, keeps it once it verifies, and reports its standing.
// Renders nothing on an estate with no issuer, and nothing while there is nothing to say.
import { useEffect, useState } from 'react';
import type { MembershipView } from '@ap-home/shared/estate-membership';
import { useSession } from '../../context/session';
import { whitelabel } from '../../whitelabel/config';
import { exportMembershipCredential, readMembership, type MembershipGate } from '../../home/estate-membership-client';
import { EstateMembershipCard } from './EstateMembershipCard';
import { mutedText } from './theme';

export function PersonalEstateMembership() {
  const { session } = useSession();
  const token = session?.token ?? null;
  const [state, setState] = useState<MembershipView | MembershipGate | null>(null);
  useEffect(() => {
    if (!token) return;
    let live = true;
    void readMembership(token, true).then((v) => { if (live) setState(v); }).catch(() => { if (live) setState('unavailable'); });
    return () => { live = false; };
  }, [token]);
  if (!token || state === null || state === 'disabled' || state === 'signed-out') return null;
  const estate = whitelabel.brand.name;
  if (state === 'renew-grant') return <p style={mutedText}>Your membership of {estate} is kept in your vault. Re-enable your agent’s storage to let it keep the credential.</p>;
  if (state === 'custody') return <p style={mutedText}>Sign in with a credential that controls your agent to see your membership of {estate}.</p>;
  if (state === 'unavailable') return <p style={mutedText}>Your membership of {estate} could not be read just now.</p>;
  if (state.pending && !state.held) return <p role="status" style={mutedText}>{estate} is issuing your membership credential. It appears here once its status is published.</p>;
  return <EstateMembershipCard view={state} estate={estate} onExport={() => exportMembershipCredential(token)} />;
}
