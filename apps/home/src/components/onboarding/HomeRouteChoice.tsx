'use client';
import { useState } from 'react';
import { EmailAuthCard } from '../portal/EmailAuthCard';
import { ESTATE_NAME, HOME_ORIGIN } from '../../lib/domain';
import { readHomeLocator } from '../../home/home-locator';
import type { HomeLocator } from '../../lib/home-locator';

/** A return from another device never deploys an agent. The person chooses the
 * Home independently. A file can narrow that choice to a particular agent. */
export function HomeRouteChoice({ onContinue, canReturn }: { onContinue: () => void; canReturn: boolean }) {
  const [returning, setReturning] = useState(false);
  const [expected, setExpected] = useState<HomeLocator | 'existing' | null>(null);
  const [error, setError] = useState(false);
  const [reading, setReading] = useState(false);
  const read = async (file: File) => {
    setError(false); setReading(true);
    try {
      if (file.size > 4096) throw Error('invalid');
      setExpected(await readHomeLocator(await file.text()));
    } catch {
      setError(true);
    } finally { setReading(false); }
  };
  const here = ESTATE_NAME || HOME_ORIGIN || 'this Home';
  return returning ? <>
    <h1 className="onboarding-h1">Return to your Home</h1>
    <p className="onboarding-sub">Check that <strong>{here}</strong> is your Home. Use the email you already linked there.
      This opens an existing agent only.</p>
    {error && <p role="alert">This file could not be verified here. Check the Home address or get a fresh file from your other device.</p>}
    {expected ? <>
      {expected !== 'existing' && <p>Signed Home file verified for the agent ending in <strong>{expected.agent.slice(-6)}</strong>.</p>}
      <EmailAuthCard existingOnly={expected} />
    </> : <>
      <button type="button" className="onboarding-primary" disabled={reading || error}
        onClick={() => setExpected('existing')}>I recognize this Home</button>
      {HOME_ORIGIN && <label style={{ display: 'block', marginTop: '1rem' }}>Or select a private Home file from your other device
        <input type="file" accept=".locator" style={{ display: 'block', maxWidth: '100%', marginTop: '.5rem' }}
          disabled={reading} onChange={event => {
            const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
            if (file) void read(file);
          }} />
      </label>}
    </>}
    <button type="button" className="btn-ghost" disabled={reading}
      onClick={() => { setReturning(false); setExpected(null); setError(false); }}>Back</button>
  </> : <>
    <h1 className="onboarding-h1">Keep your Home unlisted</h1>
    <p className="onboarding-sub">Signing in here keeps <strong>{here}</strong> off your agent’s public routing record.
      You can publish it later under Visibility. An existing public record stays visible until you withdraw it.</p>
    <p className="onboarding-sub">Earlier records, a public web address and activity on a network dedicated to one Home can still reveal a connection.</p>
    <button type="button" className="onboarding-primary" onClick={onContinue}>Open or create my Home without publishing</button>
    {canReturn && <button type="button" className="btn-ghost onboarding-secondary"
      onClick={() => setReturning(true)}>Return by email</button>}
  </>;
}
