'use client';

import { SkeletonRows } from '../../../ui';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Address } from '@agenticprimitives/types';
import {
  loadImpactProfile,
  loadReservedImpactProfile,
  saveReservedImpactProfile,
  persistContact,
  PROFILE_FIELDS,
  contactFieldFilled,
  VaultKeyUnauthorizedError,
  InteractionsNotEnabledError,
  type ImpactStoredProfile,
  type ImpactContactProfile,
  type ImpactContactScalarKey,
  type ImpactProfileFieldKey,
  MAX_ABOUT_CHARS,
} from '../../../profile-store';
import { useSession } from '../../../context/session';
import { saveProfileForm } from '../../../home/profile-harness';
import { disablePersonProfile, enablePersonProfile, personProfileEnabled } from '../../../home/person-interactions';
import { LegacyPersonalProfile } from '../AgentRecordsLegacy';
import { activateInteractionsIfNeeded, resolveVia, isKmsVia } from '../../../home/onboarding';
import { BusyButton } from '../../shared/BusyButton';
import { LocationFields } from './LocationFields';
import { ProfilePhoto } from './ProfilePhoto';
import { setPersonAvatar } from '../../../lib/avatar-store';
import type { ProfileLocation } from '../../../lib/profile-location';

export function PersonalInfoPanel({
  agentAddress,
  requiredKeys,
  appLabel,
  onSaved,
  onNeedsVaultKey,
}: {
  agentAddress: Address | null;
  /** Relying-app handoff: highlight required fields */
  requiredKeys?: ImpactProfileFieldKey[];
  appLabel?: string;
  onSaved?: (contact: ImpactContactProfile) => void;
  onNeedsVaultKey?: () => void;
}) {
  const { session, reserved, profile: homeProfile, refreshPersonName } = useSession();
  const readGeneration = useRef(0);
  const [revision, setRevision] = useState<number | null>(null);
  const [approvalNeeded, setApprovalNeeded] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  const [turningOff, setTurningOff] = useState(false);
  const [reloadRequired, setReloadRequired] = useState(false);
  const reservedAgent = reserved?.agent;
  const invalidSession = !!reserved && (!!session || agentAddress?.toLowerCase() !== reserved.agent || !!requiredKeys || !!appLabel);
  const [stored, setStored] = useState<ImpactStoredProfile | null>(null);
  const [contact, setContact] = useState<ImpactContactProfile>({});
  const [loading, setLoading] = useState(true);
  const [needsVaultKey, setNeedsVaultKey] = useState(false);
  const [needsInteractions, setNeedsInteractions] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const required = useMemo(() => new Set(requiredKeys ?? []), [requiredKeys]);
  const missingRequired = useMemo(
    () => (requiredKeys ?? []).filter((k) => !contactFieldFilled(contact, k)),
    [requiredKeys, contact],
  );
  const locationRequired = required.has('location') || required.has('country') || required.has('city');
  const locationMissing = locationRequired && missingRequired.some((k) => k === 'location' || k === 'country' || k === 'city');

  // Enable the person's INTERACTIONS plane (distinct from the vault key). Returns true on success.
  // Silent on KMS homes (server-signed); wallet/passkey need a user gesture, so callers that aren't
  // already inside a click gate on isKmsVia before calling this to avoid a blocked popup.
  const enableInteractions = useCallback(async (): Promise<boolean> => {
    if (!agentAddress || reservedAgent) return false;
    const via = resolveVia(homeProfile?.credential, session?.via);
    const auth = session?.token ? { token: session.token } : undefined;
    try { return (await activateInteractionsIfNeeded(agentAddress, via, auth)).ok; }
    catch { return false; }
  }, [agentAddress, reservedAgent, homeProfile?.credential, session?.via, session?.token]);

  const load = useCallback(async (autoEnable: boolean, justApproved = false): Promise<void> => {
    if (!agentAddress || invalidSession) return;
    setLoading(true); setNeedsVaultKey(false); setNeedsInteractions(false); setLoadError(null);
    setSavedNotice(null); setReloadRequired(false);
    if (reservedAgent) {
      const generation = ++readGeneration.current;
      const current = () => generation === readGeneration.current;
      setRevision(null);
      setApprovalNeeded(false);
      try {
        // The enable reply already confirmed the permission. record.get always
        // checks it independently, including expiry and withdrawal.
        const enabled = justApproved || await personProfileEnabled(reservedAgent);
        if (!current()) return;
        if (!enabled) {
          setApprovalNeeded(true);
          return;
        }
        const result = await loadReservedImpactProfile(reservedAgent);
        if (!current()) return;
        setStored(result.profile);
        setContact(result.profile.contact ?? {});
        setRevision(result.revision);
        void refreshPersonName(result.profile.contact ?? null);
      } catch {
        if (current()) setLoadError('Home could not read this profile. Check your session and try again.');
      } finally {
        if (current()) setLoading(false);
      }
      return;
    }
    try {
      const p = await loadImpactProfile(agentAddress);
      setStored(p); setContact(p.contact ?? {});
      // The vault is the record; refresh the page's cached copy of the photo from it.
      setPersonAvatar(agentAddress, p.contact?.photo ?? null);
    } catch (err) {
      if (err instanceof VaultKeyUnauthorizedError) { setNeedsVaultKey(true); onNeedsVaultKey?.(); }
      else if (err instanceof InteractionsNotEnabledError) {
        // Self-heal: users onboarded before the interactions plane (spec 322) have no interactions
        // grant. On a KMS home we enable it SILENTLY (server-signed) and reload — no ceremony, no
        // wrong "activate vault key". Wallet/passkey need a user gesture → show the Enable button.
        const via = resolveVia(homeProfile?.credential, session?.via);
        if (autoEnable && isKmsVia(via) && session?.token && (await enableInteractions())) {
          const p = await loadImpactProfile(agentAddress);
          setStored(p); setContact(p.contact ?? {});
        } else {
          setNeedsInteractions(true);
        }
      } else { setLoadError('Could not load your profile from your encrypted vault.'); }
    } finally { setLoading(false); }
  }, [agentAddress, reservedAgent, invalidSession, homeProfile?.credential, session?.via, session?.token, onNeedsVaultKey, enableInteractions]);

  useEffect(() => {
    void load(true);
    return () => { ++readGeneration.current; };
  }, [load]);

  // Reserved owners make one explicit decision per session. A failure
  // never switches transport or starts a normal enrollment ceremony.
  async function approve() {
    if (!reserved || invalidSession || enabling) return;
    setEnabling(true);
    setLoadError(null);
    try {
      const generation = readGeneration.current;
      await enablePersonProfile(reserved);
      if (generation === readGeneration.current) await load(false, true);
    } catch {
      setLoadError('Access was not confirmed. You can try again or leave Profile closed.');
    } finally {
      setEnabling(false);
    }
  }

  async function turnOff() {
    if (!reserved || invalidSession || turningOff || submitting) return;
    setTurningOff(true);
    setLoadError(null);
    setSavedNotice(null);
    try {
      await disablePersonProfile(reserved.agent);
      ++readGeneration.current;
      setRevision(null);
      setStored(null);
      setContact({});
      setApprovalNeeded(true);
      setConfirmOff(false);
      setReloadRequired(false);
      void refreshPersonName(null);
    } catch {
      setLoadError('Home could not confirm that access ended. Try again or sign out.');
    } finally {
      setTurningOff(false);
    }
  }

  // User-gesture enable (wallet/passkey): the click satisfies the WebAuthn/wallet activation requirement.
  const handleEnableInteractions = useCallback(async (): Promise<void> => {
    setEnabling(true); setLoadError(null);
    const ok = await enableInteractions();
    setEnabling(false);
    if (ok) { setNeedsInteractions(false); await load(false); }
    else setLoadError('Could not turn on your private storage — please try again.');
  }, [enableInteractions, load]);

  function handleChange(key: ImpactContactScalarKey, v: string) {
    setContact((c) => ({ ...c, [key]: v }));
    setSavedNotice(null);
  }

  function handleLocation(next: ProfileLocation) {
    setContact((c) => ({ ...c, location: next, country: next.country, city: next.locality }));
    setSavedNotice(null);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!agentAddress || invalidSession || submitting || turningOff || confirmOff || missingRequired.length > 0 ||
        (reserved && (revision === null || reloadRequired))) return;
    setSubmitting(true);
    setSavedNotice(null);
    setLoadError(null);
    try {
      const savedContact = persistContact(contact);
      const next: ImpactStoredProfile = { v: 1, contact: savedContact, attestations: stored?.attestations };
      if (reserved) {
        if (revision === null) return;
        const { personProfileContact } = await import('@ap-home/shared/person-profile');
        if (!personProfileContact.safeParse(savedContact).success) {
          setLoadError('Check your entries. Each single-line field holds up to 256 characters, and About you holds 300.');
          return;
        }
        const email = savedContact.email?.trim();
        if (email) {
          const { readValue } = await import('@agenticprimitives/ontology');
          if (!readValue('EmailAddress', email).ok) {
            setLoadError('Enter a complete email address, such as name@example.org.');
            return;
          }
        }
        const nextRevision = await saveReservedImpactProfile(reserved.agent, next, revision);
        setRevision(nextRevision);
      } else {
        // Spec 361 I4. Store the document before the harness merges the editable scalars.
        await saveProfileForm({ person: agentAddress, profile: next, session });
      }
      setStored(next);
      setContact(current => current === contact ? savedContact : current);
      setSavedNotice('Saved to your encrypted vault');
      if (!reserved) onSaved?.(savedContact);
      void refreshPersonName(reserved ? savedContact : undefined);
    } catch (err) {
      if (reserved) {
        setReloadRequired(true);
        setLoadError('Save unconfirmed. Copy your changes before reloading. Someone may have edited the profile or your access may have expired.');
      } else if (err instanceof VaultKeyUnauthorizedError) {
        setNeedsVaultKey(true);
        onNeedsVaultKey?.();
      } else if (err instanceof InteractionsNotEnabledError) {
        // Plane not enabled → surface the Enable step (silent-enable happens on load; this is the
        // wallet/passkey gesture path or a race). The user enables, then saves again.
        setNeedsInteractions(true);
      } else {
        // Surface the REAL reason (incl. the read-back-verify failure) instead of a generic line, so
        // a save that silently didn't persist says exactly what happened.
        setLoadError(err instanceof Error ? err.message : 'Could not save to your encrypted vault.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (invalidSession) {
    return <div className="settings-banner settings-banner--error" role="alert">This profile is unavailable for the current session.</div>;
  }

  if (loading) {
    if (reserved) return <><p role="status">Checking profile access…</p><SkeletonRows rows={4} /></>;
    // STRUCTURE FIRST (owner, 2026-10-02): say WHY the wait (the encrypted-vault read) and skeleton the fields, so
    // the form reads as loading rather than a bare line.
    return (
      <>
        <div className="settings-banner settings-banner--warn">Loading from your encrypted vault…</div>
        <SkeletonRows rows={4} />
      </>
    );
  }

  const stopAccess = reserved && !approvalNeeded && <div className="settings-field">
    {confirmOff ? <>
      <p>Turn off Home’s access to your profile for this session? Saved details stay in your vault. Unsaved edits will be discarded.</p>
      <button className="btn" type="button" disabled={turningOff} onClick={()=>void turnOff()}>
        {turningOff ? 'Turning off…' : 'Confirm turn off'}
      </button>
      <button className="btn ghost" type="button" disabled={turningOff} onClick={()=>setConfirmOff(false)}>Cancel</button>
    </> : <button className="btn ghost" type="button" disabled={submitting} onClick={()=>setConfirmOff(true)}>Turn off profile access</button>}
  </div>;

  if (reserved && revision === null) {
    return <div className="settings-banner settings-banner--info"><div>
      {approvalNeeded && <>
        <strong>Allow Home to read and update your profile?</strong>
        <p>For up to 15 minutes during this session, Home can read and save your photo, description, name,
          contact information, location and organization in your vault. Your agent uses its A2A connection and
          account setup details to verify this permission.</p>
        <p>After deployment, apps with existing Home grants may read the fields those grants cover.
          This approval shares no information with other apps and does not deploy the account.</p>
      </>}
      {loadError && <p role="alert">{loadError}</p>}
      <button type="button" className="btn-primary" disabled={enabling || turningOff || confirmOff} onClick={()=>void (approvalNeeded ? approve() : load(false))}>
        {enabling ? 'Requesting access…' : approvalNeeded ? 'Allow for this session' : 'Retry'}
      </button>
      {stopAccess}
    </div></div>;
  }

  if (needsVaultKey) {
    return (
      <div className="settings-banner settings-banner--info">
        <div>
          <strong>Activate your vault key</strong>
          <p style={{ margin: '0.35rem 0 0', fontSize: '0.82rem' }}>
            Contact details live in your private vault — activate your key once to view and edit them.
          </p>
          <a href="/vault-key" className="btn-primary" style={{ display: 'inline-flex', width: 'auto', marginTop: '0.65rem', textDecoration: 'none' }}>
            Activate vault key →
          </a>
        </div>
      </div>
    );
  }

  if (needsInteractions) {
    return (
      <div className="settings-banner settings-banner--info">
        <div>
          <strong>Turn on your private storage</strong>
          <p style={{ margin: '0.35rem 0 0', fontSize: '0.82rem' }}>
            Your contact details live in your own encrypted space on your home. Enable it once — it takes a second and nothing leaves your control.
          </p>
          <BusyButton
            busy={enabling}
            busyLabel="Turning on…"
            className="btn-primary"
            style={{ width: 'auto', marginTop: '0.65rem' }}
            onClick={() => void handleEnableInteractions()}
          >
            Turn on storage
          </BusyButton>
          {loadError && <p style={{ color: 'var(--color-danger)', fontSize: '0.8rem', marginTop: '0.5rem' }}>{loadError}</p>}
        </div>
      </div>
    );
  }

  return (
    <form className="settings-form" onSubmit={(e) => void handleSubmit(e)}>
      {loadError && <div className="settings-banner settings-banner--error" role="alert">{loadError}</div>}
      {reloadRequired && <button className="btn-ghost" type="button" disabled={confirmOff || turningOff} onClick={()=>void load(false)}>Discard changes and reload</button>}
      {savedNotice && <div className="settings-banner settings-banner--success" role="status">✓ {savedNotice}</div>}

      {/* The photo is not asked for by a relying app's handoff, so it shows only on the person's own profile. */}
      {!requiredKeys && agentAddress && (
        <ProfilePhoto
          address={agentAddress}
          stageOnly={!!reserved}
          name={[contact.firstName, contact.lastName].filter(Boolean).join(' ') || homeProfile?.name || ''}
          photo={contact.photo ?? null}
          onChange={(photo) => {
            setSavedNotice(null);
            setContact((c) => { const n = { ...c }; if (photo) n.photo = photo; else delete n.photo; return n; });
          }}
        />
      )}

      {/* A line about you — shown under your name by apps that show your profile (the Seed Bible reader). Your own
          profile only, like the photo. */}
      {!requiredKeys && (
        <div className="settings-field" data-testid="profile-about">
          <label htmlFor="profile-about">About you</label>
          <textarea
            id="profile-about"
            rows={3}
            maxLength={MAX_ABOUT_CHARS}
            value={contact.about ?? ''}
            placeholder="A line about you"
            onChange={(e) => {
              const v = e.currentTarget.value;
              setContact((c) => { const n = { ...c }; if (v.trim()) n.about = v; else delete n.about; return n; });
              setSavedNotice(null);
            }}
          />
          <div className="settings-field__help">
            {(contact.about ?? '').length}/{MAX_ABOUT_CHARS} · Shown under your name by apps that show your profile.
          </div>
        </div>
      )}

      {PROFILE_FIELDS.filter((f) => f.key === 'firstName' || f.key === 'lastName' || f.key === 'email' || f.key === 'phone').map((f) => (
        <ScalarField
          key={f.key}
          field={f}
          value={contact[f.key] ?? ''}
          required={required.has(f.key)}
          appLabel={appLabel}
          onChange={(v) => handleChange(f.key, v)}
        />
      ))}

      <LocationFields
        value={contact.location}
        onChange={handleLocation}
        required={locationRequired}
        appLabel={appLabel}
        missing={locationMissing}
      />

      {PROFILE_FIELDS.filter((f) => f.key === 'organizationName' || f.key === 'organizationCountry').map((f) => (
        <ScalarField
          key={f.key}
          field={f}
          value={contact[f.key] ?? ''}
          required={required.has(f.key)}
          appLabel={appLabel}
          onChange={(v) => handleChange(f.key, v)}
        />
      ))}

      {reserved && (
        <LegacyPersonalProfile
          agent={reserved.agent}
          onCopyAbout={!contact.about && !submitting && !reloadRequired && !confirmOff ? about => {
            setContact(c => c.about ? c : { ...c, about });
            setSavedNotice(null);
          } : undefined}
        />
      )}
      <div className="settings-form-footer">
        <button type="submit" className="btn-primary" style={{ width: 'auto' }} disabled={submitting || reloadRequired || confirmOff || turningOff || missingRequired.length > 0}>
          {submitting ? 'Saving…' : 'Save'}
        </button>
      </div>
      {stopAccess}
    </form>
  );
}

function ScalarField({
  field,
  value,
  required,
  appLabel,
  onChange,
}: {
  field: (typeof PROFILE_FIELDS)[number];
  value: string;
  required: boolean;
  appLabel?: string;
  onChange: (v: string) => void;
}) {
  const missing = required && !value.trim();
  return (
    <div className={`settings-field${required ? ' settings-field--required' : ''}`}>
      <label htmlFor={`profile-${field.key}`}>
        {field.label}
        {required && appLabel && (
          <span style={{ marginLeft: '0.4rem', fontSize: '0.65rem', fontWeight: 700, color: 'var(--color-amber-700)' }}>
            required by {appLabel}
          </span>
        )}
      </label>
      <input
        id={`profile-${field.key}`}
        type={field.type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={field.placeholder}
        autoComplete={autoCompleteFor(field.key)}
        style={missing ? { borderColor: 'var(--color-danger)' } : undefined}
      />
      <div className="settings-field__help">{field.help}</div>
    </div>
  );
}

function autoCompleteFor(k: ImpactContactScalarKey): string {
  switch (k) {
    case 'firstName': return 'given-name';
    case 'lastName': return 'family-name';
    case 'email': return 'email';
    case 'phone': return 'tel';
    case 'country': return 'country-name';
    case 'city': return 'address-level2';
    case 'organizationName': return 'organization';
    case 'organizationCountry': return 'country-name';
  }
}
