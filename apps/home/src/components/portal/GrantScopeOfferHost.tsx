'use client';
// The one place a passkey or wallet steward is asked to re-issue an organization's storage grant that predates a record
// scope (REVIEW2 HOME-integration B1). Mounted once in the portal; registers itself with `lib/scope-recovery.ts`, so any
// organization page refused `record_scope_denied` (profile, lists, alliances, entitlements, workspace governor, mission
// registry, Card Studio) waits here: the page is told in plain words what happened, sees exactly the scopes one
// signature adds, and — once signed and stored — its call is tried again. Not now leaves the refusal as it was.
import { useEffect, useRef, useState } from 'react';
import { useSession } from '../../context/session';
import { resolveVia } from '../../home/onboarding';
import { acceptScopeReissue, makeScopeRecoveryHandler, scopeLabel, type ScopeOffer } from '../../home/grant-scope-offer';
import { setScopeRecoveryHandler } from '../../lib/scope-recovery';
import { Button, Drawer, ErrorNote, Mono, Note } from '../../ui';

type Pending = { offer: ScopeOffer; answer: (ok: boolean) => void };

export function GrantScopeOfferHost() {
  const { session, profile } = useSession();
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef({ token: session?.token ?? '', credential: (profile as { credential?: string } | null)?.credential, via: session?.via });
  live.current = { token: session?.token ?? '', credential: (profile as { credential?: string } | null)?.credential, via: session?.via };

  useEffect(() => setScopeRecoveryHandler(makeScopeRecoveryHandler({
    session: () => (live.current.token ? { token: live.current.token, via: resolveVia(live.current.credential, live.current.via) } : null),
    present: (offer) => new Promise<boolean>((answer) => { setError(null); setPending({ offer, answer }); }),
  })), []);

  if (!pending) return null;
  const { offer } = pending;
  const close = (ok: boolean) => { pending.answer(ok); setPending(null); setBusy(false); setError(null); };
  const sign = async () => {
    setBusy(true);
    setError(null);
    const r = await acceptScopeReissue(offer, live.current.token);
    if (r.ok) close(true);
    else { setBusy(false); setError(r.error); }
  };
  const device = offer.via === 'passkey' ? 'your passkey' : 'your wallet';

  return (
    <Drawer title="This organization’s storage permission needs one update" onClose={() => close(false)}>
      <div data-testid="grant-scope-offer">
        <Note>
          The organization lets its agent keep its records under a permission you signed earlier. That permission was signed
          before this Home could keep some kinds of records for it, so the page you opened cannot read or save them yet.
        </Note>
        <Note>Sign once with {device} to update the permission. It will add:</Note>
        <ul data-testid="grant-scope-offer-adding">
          {offer.adding.map((r) => <li key={r}><Mono>{scopeLabel(r)}</Mono></li>)}
        </ul>
        {offer.dropping.length > 0 && (
          <>
            <Note>It will no longer include:</Note>
            <ul data-testid="grant-scope-offer-dropping">
              {offer.dropping.map((r) => <li key={r}><Mono>{scopeLabel(r)}</Mono></li>)}
            </ul>
          </>
        )}
        <Note>Nothing else changes: who may act for the organization stays the same.</Note>
        {error && <ErrorNote>{error}</ErrorNote>}
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <Button variant="primary" disabled={busy} onClick={() => void sign()} data-testid="grant-scope-offer-sign">
            {busy ? 'Waiting for your signature…' : 'Sign and continue'}
          </Button>
          <Button disabled={busy} onClick={() => close(false)}>Not now</Button>
        </div>
      </div>
    </Drawer>
  );
}
