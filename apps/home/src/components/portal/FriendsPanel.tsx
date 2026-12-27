'use client';
// FRIENDS — two-way, self-sovereign relationships (spec 401; owner, 2026-10-26). Written for anyone, not for engineers:
// no grants, digests or roles on the screen — just who your friends are, who wants to be, and what you can do next.
//
// A friendship is two halves, each kept by its own person in their own vault: you add someone (your half), they add
// you back (theirs). Until both stand it is a REQUEST — sent by you, or waiting on you. When the other person removes
// you, their half is gone: the friendship ENDS and this screen says so, and offers to remove yours too (your half is
// your grant, so only your signature can take it back — it is never removed for you).
//
// This surface adds NO invoker of its own: it reads `person.friend.list` and hands `person.friend.add` /
// `person.friend.remove` to the Ask as commands — the flyout asks, the person
// signs there, and the receipt lands where every receipt lands.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../context/session';
import { Section, List, Empty, ErrorNote, Note, Button, LinkButton, Chip, Meta, FilterChip, Avatar, useReadyReport } from '../../ui';
import { WorkingBar } from '../onboarding/WorkingBar';
import { AgentName } from '../shared/AgentName';
import { askCommand } from '../../home/ask-command';
import { readFriendsThroughHarness, FRIEND_TYPES, FRIEND_TYPE_WORDS, type FriendType, type FriendsView } from '../../home/friends-harness';
import { playbookBehind, playbookBehindWords } from '../../home/playbook-behind';
import { searchAgentsKb } from '../../lib/agent-search';
import { kindOfName } from '@agenticprimitives/ontology/participant-vocabulary';
import { whitelabel } from '../../whitelabel/config';
import { activateInteractionsIfNeeded, resolveVia, signHashFor } from '../../home/onboarding';
import { signInvitationHalf, type SentInvitation } from '../../home/friend-invitation';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '');
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const label = (agent: string, name: string | null) => name ?? short(agent);

/** One person on the screen: their face (initials until friends' photos can be read), their name, a line under it. */
function Person({ agent, name, line, side, testId }: { agent: string; name: string | null; line?: React.ReactNode; side?: React.ReactNode; testId?: string }) {
  return (
    <div className="ui-row" {...(testId ? { 'data-testid': testId } : {})}>
      <div className="ui-row-lead"><Avatar name={name} address={agent} agent={false} /></div>
      <div className="ui-row-main">
        <div className="ui-row-title">{name ? <span title={agent}>{name}</span> : <AgentName address={agent} />}</div>
        {line && <div className="ui-row-meta">{line}</div>}
      </div>
      {side && <div className="ui-row-side" style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>{side}</div>}
    </div>
  );
}

function TypeSelect({ value, onChange, label: aria }: { value: FriendType; onChange: (t: FriendType) => void; label: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value as FriendType)} aria-label={aria} style={{ minWidth: 0 }}>
      {FRIEND_TYPES.map((t) => <option key={t} value={t}>{FRIEND_TYPE_WORDS[t]}</option>)}
    </select>
  );
}

// A link may ask about a pending-request display window. It cannot open one.
function RequestVisibility({token}: {token: string}) {
  const [state, setState] = useState<{until: number; busy?: boolean; error?: boolean}>({until: 0});
  const target = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('app');
  const client = target === 'saltexchange' ? whitelabel.relyingApps.find(a => a.client_id === target) : undefined;
  const check = useCallback(async (allow?: boolean, signal?: AbortSignal) => {
    if (!client) return;
    setState(s => ({...s, busy: true}));
    try {
      const response = await fetch('/a2a/presence/friend-requests?app=' + encodeURIComponent(client.client_id), {
        headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'},
        ...(allow !== undefined ? {method: 'POST', body: JSON.stringify({allow})} : {}),
        ...(signal ? {signal} : {}),
      });
      const result = await response.json() as {ok?: boolean; until?: number};
      if (!response.ok || !result.ok || typeof result.until !== 'number') throw Error();
      if (!signal?.aborted) setState({until: result.until});
    } catch {
      if (!signal?.aborted) setState(s => ({until: s.until, error: true}));
    }
  }, [client, token]);
  useEffect(() => {
    const controller = new AbortController();
    void check(undefined, controller.signal);
    return () => controller.abort();
  }, [check]);
  useEffect(() => {
    if (!state.until) return;
    const id = setTimeout(() => setState({until: 0}), Math.max(0, state.until - Date.now()));
    return () => clearTimeout(id);
  }, [state.until]);
  if (!client) return null;
  const active = state.until > Date.now();
  return (
    <Section title={'Requests in ' + client.name}>
      <Meta>{active
        ? 'You can return to ' + client.name + '. Request visibility ends at ' + new Date(state.until).toLocaleTimeString() + '.'
        : client.name + ' can already show mutual friends. You can also let it show incoming and sent requests and ended friendships for one hour.'}
        {' '}This includes names, addresses, dates, relationship labels and available profile photos. Only you can accept or remove a friend here.
      </Meta>
      {state.error && <ErrorNote>Could not confirm visibility. Check again before returning.</ErrorNote>}
      <Button disabled={state.busy} size="sm" onClick={() => void check(state.error ? undefined : !active)}>
        {state.busy ? 'Checking…' : state.error ? 'Check again' : active ? 'Stop showing requests' : 'Show requests for one hour'}
      </Button>
    </Section>
  );
}

export function FriendsPanel() {
  const { session, agentAddress, agentName, profile } = useSession();
  const [enabling, setEnabling] = useState<'idle' | 'busy' | 'failed'>('idle');
  const [view, setView] = useState<FriendsView | null>(null);
  const [err, setErr] = useState('');
  const [filter, setFilter] = useState<FriendType | 'all'>('all');
  // Add a friend: a name typed or picked from what the search finds, and the type you give them.
  const [who, setWho] = useState('');
  const [picked, setPicked] = useState<{ agent: string; label: string } | null>(null);
  const [hits, setHits] = useState<Array<{ name?: string | null; smartAgent?: string; displayName?: string | null }>>([]);
  const [addType, setAddType] = useState<FriendType>('friend');
  // Accepting a request: the type you give them, per request.
  const [acceptType, setAcceptType] = useState<Record<string, FriendType>>({});
  // Invite by email — someone with no home yet; the mail goes out as you.
  const [emailOpen, setEmailOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteNote, setInviteNote] = useState('');
  const [inviteState, setInviteState] = useState<{ busy: boolean; done?: string; error?: string; half?: { token: string; expiresAt: number; state: 'ask' | 'signing' | 'done' } }>({ busy: false });
  // Your invitations still out (the Home's list, GET /connect/friend-invite/email) — an invitation sent is never out of sight.
  const [sentInvites, setSentInvites] = useState<SentInvitation[] | null>(null);
  const [inviteAct, setInviteAct] = useState<{ token: string; what: 'resend' | 'cancel' } | null>(null);
  const [inviteActNote, setInviteActNote] = useState('');
  // Where each friend is right now (the runtime's /presence/friends); this page beats so friends see "at their Home".
  const [presence, setPresence] = useState<Record<string, Array<{ app: string; label?: string; at: number }>>>({});

  const load = useCallback(async () => {
    if (!session || !agentAddress) return;
    const r = await readFriendsThroughHarness({ person: agentAddress as Address, session: { token: session.token } });
    if (r.ok) { setView({ friends: r.friends, requests: r.requests, requested: r.requested, ended: r.ended, ...(r.storageNeedsEnabling ? { storageNeedsEnabling: true } : {}) }); setErr(''); }
    else { const behind = playbookBehind(r.error); setErr(behind ? playbookBehindWords(behind.toolId) : r.error); }
  }, [session, agentAddress]);
  useEffect(() => { void load(); }, [load]);
  const loadSent = useCallback(async () => {
    if (!session) return;
    try {
      const r = await fetch('/connect/friend-invite/email', { headers: { authorization: `Bearer ${session.token}` } });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; sent?: SentInvitation[] };
      if (d.ok) setSentInvites(d.sent ?? []);
    } catch { /* the list is a courtesy beside the act; the act's own result is what is shown */ }
  }, [session]);
  useEffect(() => { void loadSent(); }, [loadSent]);
  // THE PAGE SAYS IT IS WORKING — the thin bar under the topbar and "Reading…" — while anything here is out.
  const signing = inviteState.half?.state === 'signing';
  useReadyReport('friends-read', !!session && !view && !err);
  useReadyReport('friend-invite', inviteState.busy || signing || !!inviteAct);
  // The flyout's run finishes elsewhere; read again when it says something happened.
  useEffect(() => {
    const on = () => { void load(); };
    window.addEventListener('ap:ask-done', on);
    return () => window.removeEventListener('ap:ask-done', on);
  }, [load]);

  useEffect(() => {
    if (!session) return;
    const auth = { authorization: `Bearer ${session.token}` };
    const beat = () => { void fetch('/a2a/presence/beat', { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify({ label: 'at their Home' }) }).catch(() => {}); };
    const read = () => {
      void fetch('/a2a/presence/friends', { headers: auth }).then((r) => r.json()).then((d: { ok?: boolean; friends?: Array<{ agent: string; presence: Array<{ app: string; label?: string; at: number }> }> }) => {
        if (d.ok) setPresence(Object.fromEntries((d.friends ?? []).map((f) => [f.agent.toLowerCase(), f.presence])));
      }).catch(() => {});
    };
    beat(); read();
    const t = setInterval(() => { beat(); read(); }, 30_000);
    const gone = () => { void fetch('/a2a/presence/beat', { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify({ gone: true }), keepalive: true }).catch(() => {}); };
    window.addEventListener('pagehide', gone);
    return () => { clearInterval(t); window.removeEventListener('pagehide', gone); gone(); };
  }, [session]);

  // A link can name whom to add (`/friends?add=bob.me`) or open the email invitation (`?invite=<email>` or `?invite=1`).
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const add = (q.get('add') ?? '').trim();
    if (add) setWho(add);
    const em = (q.get('invite') ?? '').trim();
    if (em) { setEmailOpen(true); if (em !== '1') setInviteEmail(em); }
  }, []);
  // AN APP'S ONE REQUEST (`?add=<address or name>&from=<app>`): the add starts once the session is here, so the one tap
  // left is the approval itself. A name is looked up first; one that resolves to nobody stays in the field.
  const addAsked = useRef(false);
  useEffect(() => {
    if (!session || addAsked.current) return;
    const add = (new URLSearchParams(window.location.search).get('add') ?? '').trim();
    if (!add) return;
    addAsked.current = true;
    void (async () => {
      const agent = ADDRESS.test(add)
        ? add.toLowerCase()
        : await fetch(`/connect/name-info?name=${encodeURIComponent(add.toLowerCase())}`)
            .then((r) => r.json())
            .then((b: { exists?: boolean; agent?: string }) => (b.exists && b.agent ? b.agent.toLowerCase() : null))
            .catch(() => null);
      if (!agent) return;
      const name = (new URLSearchParams(window.location.search).get('name') ?? '').trim() || add;
      // Accepting an email invitation: its token lets the inviter's agent complete their half in the same act.
      const invitation = (new URLSearchParams(window.location.search).get('invitation') ?? '').trim().toLowerCase();
      askCommand({ toolId: 'person.friend.add', args: { friend: agent, type: 'friend', ...(/^[a-f0-9]{40,80}$/.test(invitation) ? { invitation } : {}) }, message: `add ${name} as a friend`, ...(/^0x/i.test(name) ? {} : { labels: { [agent]: name } }) });
    })();
  }, [session]);
  // …or whom to remove (`?remove=<address or name>`): the same act as the row's Remove — the flyout still asks first.
  const removeAsked = useRef(false);
  useEffect(() => {
    if (!session || removeAsked.current) return;
    const rm = (new URLSearchParams(window.location.search).get('remove') ?? '').trim();
    if (!ADDRESS.test(rm) && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(rm)) return;
    removeAsked.current = true;
    const name = (new URLSearchParams(window.location.search).get('name') ?? '').trim();
    askCommand({ toolId: 'person.friend.remove', args: { friend: rm }, message: `remove ${name || rm} as a friend`, ...(name && ADDRESS.test(rm) ? { labels: { [rm.toLowerCase()]: name } } : {}) });
  }, [session]);
  // Opened by an app for one add or remove (`&from=<app>`): once it is done, say so and close, back to the app.
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (!q.get('from') || !(q.get('add') || q.get('remove'))) return;
    const done = () => { setClosing(true); setTimeout(() => window.close(), 1500); };
    window.addEventListener('ap:ask-done', done);
    return () => window.removeEventListener('ap:ask-done', done);
  }, []);

  // FIND THEM BY NAME rather than typing an address. A name is public (ADR-0040); searching discloses nothing about you.
  useEffect(() => {
    const term = who.trim();
    if (term.length < 2 || term.includes('.') || /^0x[0-9a-fA-F]{6,}$/.test(term)) { setHits([]); return; }
    let cancelled = false;
    const t = setTimeout(() => {
      void searchAgentsKb(term, 6)
        .then((r) => { if (!cancelled) setHits(r.filter((x) => x.smartAgent && (kindOfName(x.name ?? null) ?? 'person') === 'person')); })
        .catch(() => { if (!cancelled) setHits([]); });
    }, 250);
    return () => { cancelled = true; clearTimeout(t); };
  }, [who]);

  const sendRequest = () => {
    const friend = picked?.agent ?? who.trim();
    if (!friend) return;
    const name = picked?.label ?? friend;
    askCommand({ toolId: 'person.friend.add', args: { friend, type: addType }, message: addType === 'friend' ? `add ${name} as a friend` : `add ${name} as a friend (${addType})`, ...(picked && !/^0x/i.test(name) ? { labels: { [picked.agent.toLowerCase()]: name } } : {}) });
    setWho(''); setPicked(null); setHits([]); setAddType('friend');
  };
  const accept = (agent: string, name: string | null) => {
    const type = acceptType[agent] ?? 'friend';
    askCommand({ toolId: 'person.friend.add', args: { friend: agent, type }, message: type === 'friend' ? `add ${label(agent, name)} as a friend` : `add ${label(agent, name)} as a friend (${type})`, ...(name ? { labels: { [agent]: name } } : {}) });
  };
  // Your half, signed now, so whoever accepts the invitation is your friend at once (src/home/friend-invitation.ts).
  const signHalf = async (given?: { token: string; expiresAt: number }) => {
    const half = given ? { ...given, state: 'ask' as const } : inviteState.half;
    if (!session || !agentAddress || !half) return;
    setInviteState((s) => ({ ...s, error: undefined, half: { ...half, state: 'signing' } }));
    try {
      const signHash = await signHashFor(resolveVia(profile?.credential, session.via), agentAddress as Address, { token: session.token });
      const out = await signInvitationHalf({ session, token: half.token, expiresAt: half.expiresAt, signHash });
      if (!out.ok) throw new Error(out.error);
      setInviteState((s) => ({ ...s, half: { ...half, state: 'done' } }));
    } catch (e) { setInviteState((s) => ({ ...s, error: `Your invitation went out, but your half was not saved: ${e instanceof Error ? e.message : String(e)}. Try again below.`, half: { ...half, state: 'ask' } })); }
  };
  const remove = (agent: string, name: string | null, words: (who: string) => string) => {
    askCommand({ toolId: 'person.friend.remove', args: { friend: agent }, message: words(label(agent, name)), ...(name ? { labels: { [agent]: name } } : {}) });
  };
  const sendInvite = async () => {
    if (!session) return;
    const email = inviteEmail.trim();
    if (!email) return;
    setInviteState({ busy: true });
    try {
      const r = await fetch('/connect/friend-invite/email', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.token}` },
        body: JSON.stringify({ email, note: inviteNote.trim() || undefined, fromName: agentName ?? undefined }),
      });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string; delivery?: string; token?: string; expiresAt?: string };
      if (!r.ok || !d.ok) throw new Error(d.error ?? `could not send (${r.status})`);
      const expiresAt = d.expiresAt ? Date.parse(d.expiresAt) : NaN;
      const half = d.token && Number.isFinite(expiresAt) ? { token: d.token, expiresAt } : null;
      setInviteState({
        busy: false, done: d.delivery === 'sent' ? `Invitation sent to ${email}.` : `This Home doesn't send mail, so nothing went out to ${email}.`,
        ...(half ? { half: { ...half, state: 'signing' as const } } : {}),
      });
      setInviteEmail(''); setInviteNote('');
      void loadSent();
      // ONE ACT: sending the invitation also signs your half, so whoever accepts is your friend at once.
      if (half) await signHalf(half);
    } catch (e) { setInviteState({ busy: false, error: e instanceof Error ? e.message : String(e) }); }
  };
  const actOnInvite = async (token: string, what: 'resend' | 'cancel', email: string) => {
    if (!session) return;
    setInviteAct({ token, what }); setInviteActNote('');
    try {
      const r = await fetch('/connect/friend-invite/email', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.token}` },
        body: JSON.stringify({ token, [what]: true }),
      });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!r.ok || !d.ok) throw new Error(d.error ?? `could not ${what} (${r.status})`);
      setInviteActNote(what === 'resend' ? `Sent again to ${email}.` : `Invitation to ${email} cancelled.`);
      await loadSent();
    } catch (e) { setInviteActNote(e instanceof Error ? e.message : String(e)); }
    finally { setInviteAct(null); }
  };

  if (!session || !agentAddress) return null;
  // Opened by an app for one friend act: that act is the whole page.
  const forApp = typeof window !== 'undefined' && /[?&]from=/.test(window.location.search) && /[?&](add|remove)=/.test(window.location.search);
  if (forApp)
    return (
      <Section title={closing ? 'Done' : /[?&]add=/.test(window.location.search) ? 'Adding a friend' : 'Removing a friend'} testId="friends-for-app">
        <Meta>{closing ? 'Done — taking you back.' : 'Answer the question that opened beside this. This window closes by itself when you have.'}</Meta>
      </Section>
    );

  const friends = view?.friends ?? [];
  const types = FRIEND_TYPES.filter((t) => friends.some((f) => f.type === t));
  const shown = friends.filter((f) => filter === 'all' || f.type === filter);
  const here = (agent: string) => presence[agent.toLowerCase()] ?? [];

  return (
    <>
      <RequestVisibility key={agentAddress} token={session.token} />
      {closing && <Meta>Done — taking you back.</Meta>}
      {err && <ErrorNote>{err}</ErrorNote>}
      {/* Spec 401 §10 — a storage grant signed before friendship records existed cannot write them: the older friend
          records stay where they were (and still show) until the person re-enables storage once. Said, never hidden. */}
      {view?.storageNeedsEnabling && (
        <Note>
          Your friends list needs a one-time update to your private storage.{' '}
          <Button size="sm" variant="primary" disabled={enabling === 'busy'} onClick={() => {
            if (!agentAddress) return;
            setEnabling('busy');
            void activateInteractionsIfNeeded(agentAddress as Address, resolveVia(profile?.credential, session?.via), session?.token ? { token: session.token } : undefined)
              .then((r) => { setEnabling(r.ok ? 'idle' : 'failed'); if (r.ok) void load(); })
              .catch(() => setEnabling('failed'));
          }}>{enabling === 'busy' ? 'Updating…' : 'Update now'}</Button>
          {enabling === 'failed' && <> That didn’t work — please try again.</>}
        </Note>
      )}

      {view && view.requests.length > 0 && (
        <Section title="Friend requests" count={view.requests.length} testId="friend-requests">
          <List>
            {view.requests.map((r) => (
              <Person key={r.agent} agent={r.agent} name={r.name} testId={`request-${r.agent}`}
                line={`Wants to be your friend${r.at ? ` · ${day(r.at)}` : ''}`}
                side={<>
                  <TypeSelect value={acceptType[r.agent] ?? 'friend'} onChange={(t) => setAcceptType((p) => ({ ...p, [r.agent]: t }))} label={`What ${label(r.agent, r.name)} is to you`} />
                  <Button size="sm" variant="primary" onClick={() => accept(r.agent, r.name)}>Accept</Button>
                </>} />
            ))}
          </List>
        </Section>
      )}

      <Section title="Your friends" count={friends.length || undefined} testId="friends">
        {!view && !err && <Meta>Loading your friends…</Meta>}
        {view && types.length > 1 && (
          <div className="ui-filter" style={{ marginBottom: 'var(--sp-2)' }}>
            <FilterChip active={filter === 'all'} count={friends.length} onClick={() => setFilter('all')}>All</FilterChip>
            {types.map((t) => <FilterChip key={t} active={filter === t} count={friends.filter((f) => f.type === t).length} onClick={() => setFilter(t)}>{FRIEND_TYPE_WORDS[t]}</FilterChip>)}
          </div>
        )}
        {view && friends.length === 0 && view.ended.length === 0 && (
          <Empty title="No friends yet">Find someone below and send a friend request. You become friends when they accept.</Empty>
        )}
        {(shown.length > 0 || (view?.ended.length ?? 0) > 0) && (
          <List>
            {shown.map((f) => (
              <Person key={f.agent} agent={f.agent} name={f.name} testId={`friend-${f.agent}`}
                line={<>
                  {f.type !== 'friend' && <>{FRIEND_TYPE_WORDS[f.type]} · </>}Friends since {day(f.since)}
                  {here(f.agent).length > 0 && <> · <span style={{ color: 'var(--color-sage-700)' }}>● {here(f.agent).map((p) => p.label ?? p.app).join(', ')}</span></>}
                </>}
                side={<>
                  <LinkButton size="sm" href={`/messages?to=${f.agent}`}>Message</LinkButton>
                  <Button size="sm" variant="ghost" onClick={() => remove(f.agent, f.name, (w) => `remove ${w} as a friend`)}>Remove</Button>
                </>} />
            ))}
            {/* THEY REMOVED YOU — shown, never silently dropped: your half still stands (they can still see your
                profile) until you remove it, which only your signature can do. */}
            {filter === 'all' && view?.ended.map((e) => (
              <Person key={e.agent} agent={e.agent} name={e.name} testId={`ended-${e.agent}`}
                line={<span style={{ color: 'var(--color-danger, #b3261e)' }}>{label(e.agent, e.name)} removed you as a friend{e.endedAt ? ` on ${day(e.endedAt)}` : ''}. Remove them too to stop sharing your profile.</span>}
                side={<><Chip tone="warn">No longer friends</Chip><Button size="sm" variant="primary" onClick={() => remove(e.agent, e.name, (w) => `remove ${w} as a friend`)}>Remove</Button></>} />
            ))}
          </List>
        )}
      </Section>

      <Section title="Add a friend" testId="add-friend">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div style={{ flex: '1 1 260px', minWidth: 0 }}>
            <input value={who} onChange={(e) => { setWho(e.target.value); setPicked(null); }} placeholder="Search by name" aria-label="Who to add" style={{ width: '100%' }} />
            {hits.length > 0 && !picked && (
              <List>
                {hits.map((h) => {
                  const name = h.name || h.displayName || null;
                  return (
                    <Person key={h.smartAgent} agent={h.smartAgent!} name={h.displayName || h.name || null} line={h.displayName && h.name ? h.name : undefined}
                      side={<Button size="sm" onClick={() => { setPicked({ agent: h.smartAgent!, label: name ?? h.smartAgent! }); setWho(h.displayName || h.name || h.smartAgent!); setHits([]); }}>Choose</Button>} />
                  );
                })}
              </List>
            )}
          </div>
          <TypeSelect value={addType} onChange={setAddType} label="What they are to you" />
          <Button variant="primary" onClick={sendRequest} disabled={!who.trim()}>Send request</Button>
        </div>
        <Note>They’ll get your request and become your friend when they accept. Friends can see your profile; you can remove a friend at any time.</Note>
        {!emailOpen
          ? <Button size="sm" variant="ghost" onClick={() => setEmailOpen(true)}>Not on {whitelabel.brand.name} yet? Invite them by email</Button>
          : (
            <div style={{ marginTop: 'var(--sp-2)' }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-start' }}>
                <input type="email" value={inviteEmail} onChange={(e) => setInviteEmail(e.target.value)} placeholder="their email" aria-label="Their email" style={{ flex: '1 1 220px', minWidth: 0 }} />
                <input value={inviteNote} onChange={(e) => setInviteNote(e.target.value)} placeholder="a short note (optional)" aria-label="A note" style={{ flex: '2 1 240px', minWidth: 0 }} />
                <Button variant="primary" onClick={() => void sendInvite()} disabled={inviteState.busy || signing || !inviteEmail.trim()}>{inviteState.busy ? 'Sending…' : 'Send invitation'}</Button>
              </div>
              <Meta>The email comes from you. When they accept, you become friends — no second step.</Meta>
              {inviteState.busy && <WorkingBar label="Sending your invitation…" />}
              {signing && <WorkingBar label="Saving your half, so you are friends the moment they accept — confirm with your passkey if asked…" />}
              {inviteState.done && <Note>{inviteState.done}</Note>}
              {inviteState.half && inviteState.half.state === 'ask' && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <Meta>Be friends the moment they accept, with nothing more to do later?</Meta>
                  <Button size="sm" variant="primary" onClick={() => void signHalf()} data-testid="invite-half-yes">Yes, be friends when they accept</Button>
                </div>
              )}
              {inviteState.half?.state === 'done' && <Note>You will be friends when they accept.</Note>}
              {inviteState.error && <ErrorNote>{inviteState.error}</ErrorNote>}
            </div>
          )}
      </Section>

      {view && view.requested.length > 0 && (
        <Section title="Requests you sent" count={view.requested.length} testId="friend-requests-sent">
          <List>
            {view.requested.map((r) => (
              <Person key={r.agent} agent={r.agent} name={r.name} testId={`sent-${r.agent}`}
                line={`Waiting for them to accept · sent ${day(r.since)}`}
                side={<Button size="sm" variant="ghost" onClick={() => remove(r.agent, r.name, (w) => `cancel my friend request to ${w}`)}>Cancel</Button>} />
            ))}
          </List>
        </Section>
      )}

      {sentInvites && sentInvites.length > 0 && (
        <Section title="Invitations you sent" count={sentInvites.length} testId="friend-invites-sent">
          {inviteAct && <WorkingBar label={inviteAct.what === 'resend' ? 'Sending it again…' : 'Cancelling…'} />}
          {inviteActNote && <Note>{inviteActNote}</Note>}
          <List>
            {[...sentInvites].reverse().map((s) => (
              <div className="ui-row" key={s.token} data-testid={`invite-${s.token}`}>
                <div className="ui-row-main">
                  <div className="ui-row-title">{s.email}</div>
                  <div className="ui-row-meta">
                    {s.acceptedBy
                      ? <>Accepted by <AgentName address={s.acceptedBy} />{s.acceptedAt ? ` · ${day(new Date(s.acceptedAt).toISOString())}` : ''}</>
                      : <>Waiting for them to accept · expires {day(new Date(s.expiresAt).toISOString())}</>}
                  </div>
                </div>
                <div className="ui-row-side" style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                  {s.acceptedBy
                    ? <Chip tone="ok">Accepted</Chip>
                    : <>
                        <Button size="sm" disabled={!!inviteAct} onClick={() => void actOnInvite(s.token, 'resend', s.email)}>Send again</Button>
                        <Button size="sm" variant="ghost" disabled={!!inviteAct} onClick={() => void actOnInvite(s.token, 'cancel', s.email)}>Cancel</Button>
                      </>}
                </div>
              </div>
            ))}
          </List>
        </Section>
      )}

      <Note>Only you can see this list. It’s kept in your own private storage, not on any public directory.</Note>
    </>
  );
}
