'use client';
// YOU WERE INVITED TO STEWARD AN AGENT — the invitee's half of the steward invitation, in their own Home. Renders
// nothing when no invitation is waiting. Accepting makes this person's link a steward's (the agent's grant to them is
// verified on chain by the route first) and then says what their OWN record holds, because the agent reads that.
import { useCallback, useEffect, useState } from 'react';
import { useSession } from '../../context/session';
import { acceptStewardInvitation, readMyStewardInvitations, type VaultStanding } from '../../lib/steward-invitations-client';
import type { InvitationView } from '../../lib/household-steward-invitation';
import { orgKindWordOf } from '../../lib/agent-class';
import type { AgentKind } from '../../connect-client';
import { notifyAgentsChanged } from './ManagedAgents';
import { AddressChip } from '../shared/AddressChip';
import { Section, List, Row, Button, ErrorNote, relativeLabel } from '../../ui';

const wordOf = (kind?: string) => (kind ? orgKindWordOf(kind as AgentKind) : 'organization');

export function StewardInvitationsCard() {
  const { session } = useSession();
  const [rows, setRows] = useState<InvitationView[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [accepted, setAccepted] = useState<Array<{ inv: InvitationView; standing: VaultStanding }>>([]);

  const load = useCallback(async () => {
    if (!session?.token) return;
    // A failed read here is quiet on purpose: this card is an offer on someone else's page, and the invitation is
    // still there on the next visit. Nothing is claimed either way.
    try { setRows(await readMyStewardInvitations(session.token)); } catch { /* the card stays as it was */ }
  }, [session?.token]);
  useEffect(() => { void load(); }, [load]);

  const accept = async (inv: InvitationView) => {
    if (!session || busy) return;
    setBusy(inv.org); setError('');
    try {
      const out = await acceptStewardInvitation(session.token, inv.org);
      setAccepted((a) => [...a, { inv, standing: out.vaultStanding }]);
      notifyAgentsChanged(); // the switcher and every list re-read: the agent is now one you steward
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(''); }
  };

  if (!session || (rows.length === 0 && accepted.length === 0)) return null;
  return (
    <Section title="Steward invitations" count={rows.length} testId="steward-invitations">
      <List>
        {rows.map((inv) => (
          <Row key={inv.org} testId="steward-invitation"
            title={<>Steward {inv.householdName ? <strong>{inv.householdName}</strong> : <>this {wordOf(inv.kind)}</>}?</>}
            meta={<>{wordOf(inv.kind)} <AddressChip address={inv.org} size="sm" withName={false} /> · invited {relativeLabel(inv.createdAt)} by <AddressChip address={inv.invitedBy} size="sm" /> · you would decide for it; it can revoke the grant, and you receive none of its keys</>}
            side={<Button size="sm" variant="primary" disabled={!!busy} onClick={() => void accept(inv)}>{busy === inv.org ? 'Accepting…' : 'Accept'}</Button>} />
        ))}
        {accepted.map(({ inv, standing }) => (
          <Row key={`done:${inv.org}`} title={<>You steward {inv.householdName ?? `this ${wordOf(inv.kind)}`}</>}
            meta={standing === 'recorded' ? 'Your own record carries its grant. It is in your workspace switcher.'
              : standing === 'not-recorded' ? 'Home lists you as a steward, but your own record does not carry its grant first yet, so its agent may still treat you as a member. Accepting again in a moment finishes it.'
              : <>Home lists you as a steward, but your own record could not be read to confirm it. Renew your storage session on <a href="/enable-messaging">Enable messaging</a>, then accept again.</>}
            side={standing === 'recorded' ? <a className="ui-btn ui-btn--secondary ui-btn--sm" href={`/org/${inv.org}/overview`}>Open</a>
              : <Button size="sm" disabled={!!busy} onClick={() => void accept(inv)}>Accept again</Button>} />
        ))}
      </List>
      {error && <ErrorNote>{error}</ErrorNote>}
    </Section>
  );
}
