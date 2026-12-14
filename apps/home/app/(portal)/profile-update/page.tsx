'use client';
// SAVE A PROFILE CHANGE AN APP PROPOSED — opened by the app in a small window (`/profile-update?p=<token>&from=<app>`).
// An app may read the person's profile and never write it, so the change it offers is shown here beside what the
// profile holds now, and saved — with this Home's session — only on the person's "Save". Fields the change does not
// name are left exactly as they are (the record is read fresh and merged).
import { useEffect, useRef, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../../src/context/session';
import { loadImpactProfile, saveImpactProfile, isProfilePhoto, type ImpactContactProfile } from '../../../src/profile-store';
import { resolveVia, signHashFor } from '../../../src/home/onboarding';
import { homeSessionToken } from '../../../src/lib/home-session';
import { readPublicProfile, publishPublicProfile, type PublicProfile } from '../../../src/lib/name-properties';
import { postA2a } from '../../../src/home/ask';
import { publicNameFields, publicNameProposal, initialChoices, noPublicFields, reviewDefaults, selectedChanges,
  type PublicNameChoices, type PublicNameProposal } from '../../../src/lib/public-name-proposal';

interface Review {
  proposal: PublicNameProposal;
  owner: Address;
  current: PublicProfile;
  expiresAt: number;
}

interface Fields { firstName?: string; lastName?: string; about?: string; photo?: string | null }

const fullName = (c: { firstName?: string; lastName?: string }) =>
  [c.firstName, c.lastName].map((s) => (s ?? '').trim()).filter(Boolean).join(' ');

export default function ProfileUpdatePage() {
  const { session, agentAddress, refreshPersonName } = useSession();
  const [review, setReview] = useState<Review | null>(null);
  const [fields, setFields] = useState<Fields | null>(null);
  const [current, setCurrent] = useState<ImpactContactProfile | null>(null);
  const [app, setApp] = useState('the app');
  const [state, setState] = useState<'loading' | 'ready' | 'saving' | 'done' | 'error'>('loading');
  const [msg, setMsg] = useState('');

  useEffect(() => {
    setReview(null);
    setFields(null);
    setState('loading');
    if (!session || !agentAddress) return;
    let active = true;
    const q = new URLSearchParams(window.location.search);
    const token = q.get('p') ?? '';
    const from = (q.get('from') ?? '').trim();
    if (from) setApp(from === 'seed-reader' ? 'Seed Bible' : from);
    void (async () => {
      try {
        const res = await fetch(`/connect/profile-proposal?token=${encodeURIComponent(token)}`, {
          cache: 'no-store', redirect: 'error',
          headers: { authorization: `Bearer ${session.token}` },
        });
        const out = (await res.json()) as Partial<PublicNameProposal> & {
          ok?: boolean; fields?: Fields; error?: string; owner?: string; client?: string; expiresAt?: number;
        };
        if (!active) return;
        if (!res.ok || !out.ok) throw Error(out.error ?? 'Open a new review from the app.');
        if (out.kind === 'public-name') {
          const parsed = publicNameProposal({ kind: out.kind, name: out.name, changes: out.changes });
          if ('error' in parsed || from !== 'saltexchange' || out.client !== from ||
              out.owner !== agentAddress.toLowerCase() || !out.expiresAt || out.expiresAt <= Date.now())
            throw Error('Open a new review in Salt Exchange with the same account.');
          const owner = agentAddress as Address;
          const current = await readPublicProfile(owner, parsed.name).catch(() => {
            throw Error('Could not confirm your public name. Check the signed-in account and reopen the review.');
          });
          if (active) setReview({ owner, proposal: parsed, current, expiresAt: out.expiresAt });
          return;
        }
        if (!out.fields) throw Error('Open a new review from the app.');
        const saved = await loadImpactProfile(agentAddress as Address);
        if (!active) return;
        setFields(out.fields);
        setCurrent(saved.contact ?? {});
        setState('ready');
      } catch (e) {
        if (!active) return;
        setMsg(e instanceof Error ? e.message : String(e));
        setState('error');
      }
    })();
    return () => { active = false; };
  }, [session?.token, agentAddress]);

  if (review && review.owner === agentAddress && session?.token) return <PublicNameReview review={review} />;
  if (state === 'loading') return <p role="status">Checking your proposed changes…</p>;
  if (state === 'error') return (
    <section style={{ maxWidth: 440, margin: '6vh auto', padding: '0 20px' }}>
      <h1 style={{ fontSize: 20 }}>Could not confirm this change</h1>
      <p role="alert">{msg}</p>
      <button type="button" className="btn" onClick={() => window.close()}>Close</button>
    </section>
  );

  const save = async () => {
    if (!fields || !agentAddress) return;
    setState('saving');
    try {
      const cur = await loadImpactProfile(agentAddress as Address);
      const contact: ImpactContactProfile = { ...(cur.contact ?? {}) };
      if (fields.firstName !== undefined) contact.firstName = fields.firstName;
      if (fields.lastName !== undefined) contact.lastName = fields.lastName;
      if (fields.about !== undefined) {
        if (fields.about.trim()) contact.about = fields.about.trim();
        else delete contact.about;
      }
      if (fields.photo === null) delete contact.photo;
      else if (fields.photo !== undefined && isProfilePhoto(fields.photo)) contact.photo = fields.photo;
      await saveImpactProfile(agentAddress as Address, { ...cur, contact });
      await refreshPersonName().catch(() => undefined);
      setState('done');
      setTimeout(() => window.close(), 1200);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
      setState('error');
    }
  };

  const nameNow = current ? fullName(current) : '';
  const nameNew = fields && (fields.firstName !== undefined || fields.lastName !== undefined)
    ? fullName({ firstName: fields.firstName ?? current?.firstName, lastName: fields.lastName ?? current?.lastName })
    : null;
  const photoNew = fields?.photo;
  const box: React.CSSProperties = { border: '1px solid rgba(0,0,0,.12)', borderRadius: 10, padding: 14, margin: '12px 0' };
  const pic = (src: string | null | undefined) =>
    src ? <img src={src} alt="" width={56} height={56} style={{ borderRadius: '50%', objectFit: 'cover' }} /> : <span style={{ opacity: 0.6 }}>no photo</span>;

  return (
    <div style={{ maxWidth: 440, margin: '6vh auto', padding: '0 20px' }} data-testid="profile-update">
      <h1 style={{ fontSize: 20, marginBottom: 6 }}>Update your Home profile?</h1>
      <p style={{ opacity: 0.75, marginTop: 0 }}>{app} asks to change what your profile shows. Your profile is kept here, at your Home; apps you let read it show the same name and photo.</p>
      {(state === 'ready' || state === 'saving') && fields && (
        <>
          {nameNew !== null && (
            <div style={box}>
              <div style={{ fontSize: 13, opacity: 0.7 }}>Name</div>
              <div style={{ textDecoration: 'line-through', opacity: 0.6 }}>{nameNow || 'none'}</div>
              <div style={{ fontWeight: 600 }}>{nameNew || 'none'}</div>
            </div>
          )}
          {fields.about !== undefined && (
            <div style={box}>
              <div style={{ fontSize: 13, opacity: 0.7 }}>About you</div>
              <div style={{ textDecoration: 'line-through', opacity: 0.6 }}>{current?.about || 'none'}</div>
              <div style={{ fontWeight: 600 }}>{fields.about || 'none'}</div>
            </div>
          )}
          {photoNew !== undefined && (
            <div style={{ ...box, display: 'flex', gap: 16, alignItems: 'center' }}>
              <div style={{ fontSize: 13, opacity: 0.7, width: 50 }}>Photo</div>
              <div style={{ opacity: 0.6 }}>{pic(isProfilePhoto(current?.photo) ? current?.photo : null)}</div>
              <span aria-hidden="true">→</span>
              <div>{pic(photoNew)}</div>
            </div>
          )}
          <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
            <button type="button" className="btn primary" disabled={state === 'saving'} onClick={() => void save()} data-testid="profile-update-save">
              {state === 'saving' ? 'Saving…' : 'Save to my profile'}
            </button>
            <button type="button" className="btn" disabled={state === 'saving'} onClick={() => window.close()}>Not now</button>
          </div>
        </>
      )}
      {state === 'done' && <p style={{ fontWeight: 600 }}>Saved — taking you back.</p>}
    </div>
  );
}

function PublicNameReview({ review }: { review: Review }) {
  const { session, agentAddress, profile } = useSession();
  const { owner, proposal, current, expiresAt } = review;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const active = useRef(false);
  const started = useRef(false);
  const [choices, setChoices] = useState<PublicNameChoices>(noPublicFields);
  const [defaults, setDefaults] = useState<PublicNameChoices | null>(null);
  const [mode, setMode] = useState<'loading' | 'ready' | 'unavailable' | 'saving'>('loading');
  const [notice, setNotice] = useState('');
  const buttonStyle = { maxWidth: '100%', whiteSpace: 'normal', height: 'auto', minHeight: 40 } as const;
  const prefsPath = '/a2a/harness/public-name-preferences';
  const locked = busy || mode === 'loading' || mode === 'saving' || !!message;
  useEffect(() => {
    const token = session?.token;
    if (!token || agentAddress !== owner) return;
    active.current = true;
    let cancelled = false;
    setMode('loading');
    setChoices(noPublicFields);
    const fail = () => {
      if (cancelled) return;
      cancelled = true;
      setMode('unavailable');
      setNotice('Your private defaults could not be loaded. Select fields manually for this review.');
    };
    const timeout = setTimeout(fail, 8000);
    void postA2a(prefsPath, { session: token, owner: owner.toLowerCase() }).then(out => {
      if (cancelled || homeSessionToken() !== token) return;
      const saved = reviewDefaults(out, owner);
      setDefaults(saved);
      setChoices(initialChoices(proposal, saved));
      setNotice(saved ? 'Your private defaults were applied. You can change this selection for today.'
        : 'Review the fields requested by Salt Exchange. Nothing is published until you approve.');
      setMode('ready');
      clearTimeout(timeout);
    }).catch(fail);
    return () => { cancelled = true; clearTimeout(timeout); active.current = false; };
  }, [session?.token, agentAddress, owner, proposal]);
  const edits = publicNameFields.filter(({ key }) =>
    proposal.changes[key] !== undefined && proposal.changes[key] !== current[key]);
  const changes = selectedChanges(proposal, current, choices);
  const remember = async () => {
    const token = session?.token;
    if (!token || started.current || locked || mode !== 'ready') return;
    started.current = true;
    setMode('saving');
    try {
      if (!active.current || agentAddress !== owner || homeSessionToken() !== token || Date.now() >= expiresAt) throw Error();
      const set = { ...(defaults ?? noPublicFields) };
      for (const { key } of edits) set[key] = choices[key];
      const response = await postA2a(prefsPath, { session: token, owner: owner.toLowerCase(), set });
      if (!active.current || homeSessionToken() !== token) return;
      const saved = reviewDefaults(response, owner);
      if (!saved || publicNameFields.some(({ key }) => saved[key] !== set[key])) throw Error();
      setDefaults(saved);
      setNotice('Defaults saved privately for future Salt Exchange reviews. Nothing was published.');
    } catch {
      if (active.current) setNotice('Could not confirm your defaults. You can still approve this selection once.');
    } finally {
      started.current = false;
      if (active.current) setMode('ready');
    }
  };
  const publish = async () => {
    const token = session?.token;
    if (!token || started.current || locked || !Object.keys(changes).length) return;
    started.current = true;
    setBusy(true);
    try {
      const valid = () => active.current && agentAddress === owner && homeSessionToken() === token && Date.now() < expiresAt;
      if (!valid()) throw Error();
      const via = resolveVia(profile?.credential, session.via);
      const result = await publishPublicProfile(owner, { ...proposal, changes }, current,
        async (hash) => (await signHashFor(via, owner, { token }))(hash), valid);
      setMessage(result === 'published' ? 'Published. Return to Salt Exchange. Search results may take a few minutes to update.'
        : result === 'changed' ? 'Your public record changed during review. Reopen your profile in Salt Exchange before publishing.'
        : 'Submitted. Check your public profile in Salt Exchange before trying again.');
    } catch {
      setMessage('Could not confirm publication. Check your account and public profile in Salt Exchange before starting a new review.');
    } finally { setBusy(false); }
  };
  return (
    <section style={{ maxWidth: 480, margin: '5vh auto', padding: '0 20px', overflowWrap: 'anywhere' }} data-testid="public-name-review">
      <p>Salt Exchange · Public profile</p>
      <h1 style={{ fontSize: 23 }}>Publish changes to {proposal.name}?</h1>
      <p>Anyone can read these details, including people outside Salt Exchange. Blockchain history is permanent, even after you change or clear a field.</p>
      {!!edits.length && !message && <p role="status">{mode === 'loading' ? 'Checking your private defaults…' : notice}</p>}
      {edits.map(({ key, label }) => (
        <div key={key} style={{ margin: '16px 0', borderLeft: '3px solid currentColor', paddingLeft: 14 }}>
          <label style={{ display: 'flex', gap: 9, alignItems: 'center', cursor: 'pointer' }}>
            <input type="checkbox" checked={choices[key]} disabled={locked} style={{ width: 18, height: 18, margin: 0 }}
              onChange={e => {
                const checked = e.currentTarget.checked;
                setChoices(previous => ({ ...previous, [key]: checked }));
                if (mode === 'ready') setNotice('Only checked changes will be published after you approve.');
              }} />
            <strong>{label}</strong>
          </label>
          <div>Current · <bdi>{current[key] || 'Empty'}</bdi></div>
          <div>Proposed · <bdi style={{ whiteSpace: 'pre-wrap' }}>{proposal.changes[key] || 'Clear this field'}</bdi></div>
        </div>
      ))}
      {!edits.length && <p>These details already match your public profile.</p>}
      {!message && edits.length > 0 && (mode === 'ready' || mode === 'saving') && (
        <div style={{ borderTop: '1px solid #aaa8', margin: '18px 0', paddingTop: 12 }}>
          <button type="button" style={buttonStyle} className="btn" disabled={locked} onClick={() => void remember()}>
            {mode === 'saving' ? 'Saving…' : 'Save these choices as defaults'}
          </button>
          <p style={{ fontSize: 14, marginBottom: 0 }}>Remember these checkboxes in your private vault for Salt Exchange. You’ll still approve every publication.</p>
        </div>
      )}
      {message && <p role="status">{message}</p>}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        {!message && edits.length > 0 && <button type="button" style={buttonStyle} className="btn primary" disabled={locked || !Object.keys(changes).length} onClick={() => void publish()}>
          {busy ? 'Publishing…' : 'Publish to naming service'}
        </button>}
        <button type="button" style={buttonStyle} className="btn" disabled={busy || mode === 'saving'} onClick={() => window.close()}>
          {message || !edits.length ? 'Close' : 'Cancel'}
        </button>
      </div>
    </section>
  );
}
