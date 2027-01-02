'use client';
// A person's name on AP Commons, from a Home whose names live there (spec 459: ONE root; spec 460 §0b′: the estate
// pays at the moment of paying). Used when this Home's town is rooted at AP Commons — another chain — so the ending is
// not sold on this chain at all: availability is Commons' answer, and the payment is made here and relayed there
// (EstatePaysName does both). A Home on Commons itself, or with no estate-services config, never shows this card.
import { useEffect, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import type { Via } from '../../../home/onboarding';
import { CHAIN_ID } from '../../../lib/chain';
import { namesRoot } from '../../../lib/rooted-naming';
import { personNameRoute } from '../../../lib/person-name-route';
import { loadEstateServices } from '../../../home/estate-services-client';
import type { EstateServicesPublic } from '../../../lib/estate-services';
import { nameLabel } from '../../../lib/domain';
import { cardSty, inputSty, mutedText } from '../theme';
import { EstatePaysName } from './EstatePaysName';

export function usePersonNameRoute(tld: string) {
  const [cfg, setCfg] = useState<EstateServicesPublic | null>();
  useEffect(() => {
    let active = true;
    void loadEstateServices().then((c) => { if (active) setCfg(c.enabled ? c : null); });
    return () => { active = false; };
  }, []);
  return personNameRoute(CHAIN_ID, namesRoot()?.chainId, cfg, tld);
}

export function NameRouteNotice({ route }: { route: 'checking' | 'unavailable' }) {
  return <p role="status" style={mutedText}>{route === 'checking'
    ? 'Checking where names are sold…'
    : 'The AP Commons naming service is unavailable. Reload this page to check again.'}</p>;
}

export function CommonsNameCard({ owner, via, token, tld, initialLabel, onDone, onPaid }: {
  owner: Address; via: Via; token: string | null; tld: string; initialLabel?: string | undefined; onDone: (name: string) => void; onPaid?: ((name: string) => void) | undefined;
}) {
  // The label an app or the town sent along is part of the key: one that arrives after the first render still fills the box.
  return <ClaimForm key={owner.toLowerCase() + '.' + tld + ':' + (initialLabel ?? '')} {...{ owner, via, token, tld, initialLabel, onDone, onPaid }} />;
}

function ClaimForm({ owner, via, token, tld, initialLabel, onDone, onPaid }: Parameters<typeof CommonsNameCard>[0]) {
  const [value, setValue] = useState(initialLabel ?? '');
  const label = nameLabel(value);
  return (
    <div style={{ ...cardSty, marginBottom: '1.1rem' }}>
      <h3 style={{ marginTop: 0, marginBottom: '.3rem' }}>Your .{tld} name</h3>
      <EstatePaysName owner={owner} via={via} token={token} tld={tld} label={label} available={false} onDone={onDone} {...(onPaid ? { onPaid } : {})}>
        <p style={{ fontSize: '.85rem', color: 'var(--color-text-body)', margin: '0 0 .7rem' }}>
          Names live on AP Commons, one namespace for every town. Pick a name; the line below says who pays for it.
        </p>
        <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="new name" autoCapitalize="none" spellCheck={false}
            aria-label={`New .${tld} name`} style={{ ...inputSty, flex: 1, minWidth: 180 }} />
          <span style={{ ...mutedText, fontSize: '.82rem' }}>.{tld}</span>
        </div>
      </EstatePaysName>
    </div>
  );
}
