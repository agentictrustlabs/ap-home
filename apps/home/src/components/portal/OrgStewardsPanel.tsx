'use client';
// WHO STEWARDS THIS AGENT — and how another person comes to. The steward invitation that a household's app used
// (src/lib/household-steward-invitation.ts), offered here for every organization, team and service:
//   invite   the agent signs its oversight grant to the person you name (your sign-in must hold the agent's keys);
//   accept   they accept in their own Home (StewardInvitationsCard) — only then are they a steward;
//   end      the agent revokes that grant on chain, and Home records it once the chain shows it.
// Stewardship is not custody (agent-vocabulary.md R.2): a steward you add decides for the agent, and holds none of
// its keys. Each steward on the list was re-verified on chain by the read that produced it.
import { useCallback, useEffect, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../context/session';
import { resolveVia, signHashFor } from '../../home/onboarding';
import { searchAgentsKb, type AgentSearchHit } from '../../lib/agent-search';
import { StewardCallError, cancelStewardInvitation, endSteward, inviteSteward, readStewards } from '../../lib/steward-invitations-client';
import { notifyStewardInvitee } from '../../lib/steward-invitation-notice';
import { whitelabel } from '../../whitelabel/config';
import type { Roster } from '../../lib/household-steward-invitation';
import { AddressChip } from '../shared/AddressChip';
import { Section, Card, List, Row, Button, Chip, Note, ErrorNote, SearchInput, SkeletonRows, Unknown, relativeLabel } from '../../ui';

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** A refusal in the words of the agent it is about (the route's own messages say "household"). */
function sayRefusal(e: unknown, what: string): string {
  if (!(e instanceof StewardCallError)) return e instanceof Error ? e.message : String(e);
  switch (e.code) {
    case 'not_a_steward': return `Only a steward of this ${what} can do that.`;
    case 'already_steward': return `They are already a steward of this ${what}.`;
    case 'not_a_stewardship_grant': return `The grant did not verify as this ${what}’s own. Your sign-in may not hold its keys.`;
    case 'still_live': return 'The revoke has not shown on chain yet. Try again in a moment.';
    case 'self_end': return `You cannot end your own stewardship here: you would lose sight of a ${what} whose keys you still hold.`;
    case 'revoke_required': return 'They accepted, so they are a steward. End their stewardship instead.';
    default: return e.message;
  }
}

export function OrgStewardsPanel({ org, what = 'organization' }: { org: string; what?: string }) {
  const { session, agentAddress, profile } = useSession();
  const me = agentAddress?.toLowerCase() ?? '';
  const [roster, setRoster] = useState<Roster | null>(null);
  const [readError, setReadError] = useState('');
  const [busy, setBusy] = useState('');
  const [step, setStep] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<AgentSearchHit[] | null>(null);
  const [confirmEnd, setConfirmEnd] = useState('');

  const load = useCallback(async () => {
    if (!session?.token) return;
    try { setRoster(await readStewards(session.token, org)); setReadError(''); }
    catch (e) { setReadError(sayRefusal(e, what)); }
  }, [session?.token, org, what]);
  useEffect(() => { void load(); }, [load]);

  /** Signs AS THE AGENT — it throws when this sign-in does not hold the agent's keys. */
  const agentSigner = () => signHashFor(resolveVia(profile?.credential, session?.via), org as Address, { token: session!.token });
  const run = async (key: string, fn: () => Promise<string>) => {
    if (!session || busy) return;
    setBusy(key); setError(''); setNote(''); setStep('');
    try { setNote(await fn()); await load(); }
    catch (e) { setError(sayRefusal(e, what)); }
    finally { setBusy(''); setStep(''); }
  };

  const search = async () => {
    const q = query.trim();
    if (!q) return;
    setError('');
    if (ADDR.test(q)) { setHits([{ name: q, label: q, smartAgent: q, displayName: null, description: null, skills: null, registryStatus: null, facets: [] }]); return; }
    try { setHits((await searchAgentsKb(q)).filter((h) => ADDR.test(h.smartAgent))); }
    catch (e) { setHits([]); setError(`The agent search could not be run: ${e instanceof Error ? e.message : 'the knowledge base did not answer'}`); }
  };
  const invite = (hit: AgentSearchHit) => run(`invite:${hit.smartAgent}`, async () => {
    let sign;
    try { sign = await agentSigner(); } catch (e) { throw new Error(`Only someone whose sign-in holds this ${what}’s keys can invite a steward. Home said: ${e instanceof Error ? e.message : String(e)}`); }
    await inviteSteward({ token: session!.token, org: org as Address, invitee: hit.smartAgent.toLowerCase() as Address, label: hit.displayName ?? (ADDR.test(hit.name) ? undefined : hit.name) ?? undefined, sign });
    setHits(null); setQuery('');
    const sent = me ? await notifyStewardInvitee({ person: me as Address, invitee: hit.smartAgent.toLowerCase() as Address, via: resolveVia(profile?.credential, session?.via), token: session!.token, kind: what === 'household' ? 'household' : 'organization', brand: whitelabel.brand.name })
      : { ok: false as const, error: 'your own agent is not known to this page' };
    return `Invitation recorded. ${sent.ok ? 'Home sent them a message saying how to accept.' : `Home could not send them a message (${sent.error}); tell them yourself.`} They become a steward when they accept it on Today in their own Home.`;
  });
  const end = (steward: string, revoke: boolean) => run(`end:${steward}`, async () => {
    const sign = revoke ? await agentSigner().catch((e) => { throw new Error(`Only someone whose sign-in holds this ${what}’s keys can end a stewardship. Home said: ${e instanceof Error ? e.message : String(e)}`); }) : undefined;
    await endSteward({ token: session!.token, org: org as Address, steward: steward as Address, ...(sign ? { sign } : {}), revoke, onStep: setStep });
    setConfirmEnd('');
    return revoke ? 'Their grant is revoked on chain. They no longer steward this agent.' : 'Removed from the list.';
  });

  if (!session) return null;
  const stewards = (roster?.people ?? []).filter((p) => p.relationship === 'steward');
  const pending = (roster?.invitations ?? []).filter((i) => i.state === 'pending');
  const iSteward = roster?.you === 'steward';

  return (
    <Section title="Stewards" count={roster ? stewards.length : undefined} testId="org-stewards">
      <Note>
        A steward decides for this {what}: its name and relationships, its records, its members and its inbox. Each one holds a grant
        the {what} signed to them, and it can be revoked. Adding a steward hands over none of its keys.
      </Note>
      {readError ? <Unknown read={`the stewards could not be read (${readError})`} /> : !roster ? <Card><SkeletonRows rows={2} lead /></Card> : (
        <>
          <List testId="org-stewards-list">
            {stewards.map((p) => (
              <Row key={p.agent} title={<AddressChip address={p.agent} size="sm" />}
                meta={<>{p.agent === me ? 'you · ' : ''}grant verified on chain{p.since ? ` · listed ${relativeLabel(p.since)}` : ''}</>}
                side={iSteward && p.agent !== me ? (confirmEnd === p.agent
                  ? <><Button size="sm" variant="danger" disabled={!!busy} onClick={() => void end(p.agent, true)}>{busy === `end:${p.agent}` ? (step || 'Ending…') : 'Revoke their grant'}</Button><Button size="sm" disabled={!!busy} onClick={() => setConfirmEnd('')}>Keep</Button></>
                  : <Button size="sm" disabled={!!busy} onClick={() => setConfirmEnd(p.agent)}>End stewardship</Button>) : <Chip tone="ok">steward</Chip>} />
            ))}
            {roster.lapsed.map((a) => (
              <Row key={a} title={<AddressChip address={a} size="sm" />} meta="their grant no longer verifies (expired or revoked) — not a steward"
                side={iSteward ? <Button size="sm" disabled={!!busy} onClick={() => void end(a, false)}>{busy === `end:${a}` ? 'Removing…' : 'Remove from list'}</Button> : <Chip tone="warn">lapsed</Chip>} />
            ))}
            {pending.map((i) => (
              <Row key={i.invitee} title={<AddressChip address={i.invitee} size="sm" />} meta={`invited ${relativeLabel(i.createdAt)} — not a steward until they accept in their own Home`}
                side={iSteward ? <Button size="sm" disabled={!!busy} onClick={() => void run(`cancel:${i.invitee}`, async () => { await cancelStewardInvitation(session.token, org, i.invitee); return 'Invitation cancelled. The grant signed for it was never handed to them.'; })}>{busy === `cancel:${i.invitee}` ? 'Cancelling…' : 'Cancel invitation'}</Button> : <Chip>invited</Chip>} />
            ))}
          </List>
          {iSteward && (
            <Card title="Invite a steward" testId="org-stewards-invite">
              <form onSubmit={(e) => { e.preventDefault(); void search(); }} style={{ display: 'flex', gap: 'var(--sp-2)', alignItems: 'center', flexWrap: 'wrap' }}>
                <SearchInput value={query} onChange={(e) => setQuery(e.target.value)} placeholder="A person’s name, or their agent address" aria-label="Find the person to invite" />
                <Button type="submit" disabled={!query.trim() || !!busy}>Find</Button>
              </form>
              {hits && hits.length === 0 && !error && <p className="ui-meta">No one matched. Paste their agent address to invite them directly.</p>}
              {hits && hits.length > 0 && (
                <List>
                  {hits.slice(0, 8).map((h) => {
                    const a = h.smartAgent.toLowerCase();
                    const already = stewards.some((s) => s.agent === a) ? 'already a steward' : pending.some((i) => i.invitee === a) ? 'already invited' : a === me ? 'you' : '';
                    return <Row key={a} title={h.displayName ?? (ADDR.test(h.name) ? <AddressChip address={a} size="sm" /> : h.name)} meta={ADDR.test(h.name) ? undefined : `${h.name} · ${a.slice(0, 6)}…${a.slice(-4)}`}
                      side={already ? <Chip>{already}</Chip> : <Button size="sm" variant="primary" disabled={!!busy} onClick={() => void invite(h)}>{busy === `invite:${a}` ? 'Signing…' : 'Invite as steward'}</Button>} />;
                  })}
                </List>
              )}
              <p className="ui-meta" style={{ margin: 'var(--sp-2) 0 0' }}>The {what} signs the grant, so your sign-in must hold its keys. They accept in their own Home.</p>
            </Card>
          )}
        </>
      )}
      {note && <p role="status" className="ui-meta">{note}</p>}
      {error && <ErrorNote>{error}</ErrorNote>}
    </Section>
  );
}
