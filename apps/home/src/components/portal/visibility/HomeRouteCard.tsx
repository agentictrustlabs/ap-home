'use client';
// Spec 470 §7.1. This is the person's deliberate, account-authorized publication.
// A private connection never invokes the signature or the publication code.
import { useEffect, useState } from 'react';
import { useSession } from '../../../context/session';
import { declareEstate, readEstateDeclaration } from '../../../connect-client';
import { resolveVia, signHashFor } from '../../../home/onboarding';
import { saveHomeLocator } from '../../../home/home-locator';
import { ESTATE_NAME, HOME_ORIGIN } from '../../../lib/domain';
import { Button, ErrorNote, Meta, Section } from '../../../ui';

export function HomeRouteCard() {
  const { session, profile, agentAddress, agentDeployed } = useSession();
  if (!session || !agentAddress || !agentDeployed || !ESTATE_NAME) return null;
  return <PersonalRoute key={agentAddress} owner={agentAddress} token={session.token}
    via={resolveVia(profile?.credential, session.via)} />;
}

function PersonalRoute({ owner, token, via }: {
  owner: Parameters<typeof readEstateDeclaration>[0]; token: string; via: ReturnType<typeof resolveVia>;
}) {
  const [route, setRoute] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState('');
  useEffect(() => {
    let active = true;
    void readEstateDeclaration(owner).then(value => {
      if (active) setRoute(value);
    }).catch(() => {
      if (active) setFailed('The public record could not be read. Check again before changing it.');
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [owner]);
  const action = route === '' ? 'publish' : 'withdraw';
  const act = async (what: 'publish' | 'withdraw' | 'save') => {
    if (busy) return;
    setBusy(true); setFailed('');
    try {
      if (what === 'save') {
        await saveHomeLocator(token, owner);
        return;
      }
      const sign = await signHashFor(via, owner, { token });
      const answer = await declareEstate(owner, ESTATE_NAME, sign, { action: what });
      const after = await readEstateDeclaration(owner);
      setRoute(after);
      if (!answer.ok || after !== (what === 'publish' ? ESTATE_NAME : '')) throw Error('unconfirmed');
    } catch {
      if (what !== 'save') setRoute(null);
      setFailed(what === 'save' ? 'Could not make the file. Try again from the main Home address.'
        : 'Could not confirm the change. Reload to check the public record.');
    } finally { setBusy(false); }
  };
  return <Section title="Your Home address" testId="home-route">
    {failed && <ErrorNote>{failed}</ErrorNote>}
    {route === null ? <Meta>{busy ? 'Checking public routing…' : 'Public routing unknown.'}</Meta>
      : route ? <p>Anyone who knows your agent address can see the Home listed for it, <strong>{route}</strong>.
        {route !== ESTATE_NAME && ' You can change that listing at its own Home.'}</p>
      : <p>Your agent has no public Home listing. Publishing would let anyone with your agent address see that it uses <strong>{ESTATE_NAME}</strong>.</p>}
    <Meta>Signing in leaves this entry alone. Withdrawing it removes the current value. Earlier records and copies can remain public.
      A public name, web address or other activity can still reveal an association.</Meta>
    {(route === '' || route === ESTATE_NAME) && <Button disabled={busy} onClick={() => void act(action)}>
      {action === 'publish' ? 'Publish my Home address' : 'Withdraw my Home address'}
    </Button>}
    {HOME_ORIGIN && <div style={{ marginTop: 'var(--sp-3)' }}>
      <p>Returning by email on another device? Visit <strong>{HOME_ORIGIN}</strong> there and choose “Return by email”.
        Your signed file identifies your agent and Home. Keep it private and transfer it securely.
        It expires after 24 hours. You still need to sign in.</p>
      <Button disabled={busy} onClick={() => void act('save')}>Download private Home file</Button>
    </div>}
  </Section>;
}
