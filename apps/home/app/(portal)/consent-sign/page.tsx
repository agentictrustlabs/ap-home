'use client';
// Two-party agreement CONSENT signing at a party's Impact home (RW1-1 / ADR-0027).
//
// A relying app (e.g. JP Adopt) has a fully-specified agreement whose on-chain joint assertion requires BOTH parties
// to consent. Each party is sent here with the agreement's FIELDS — the two parties, which one is signing, the
// agreement commitment and the credential hash. This page computes the consent digest ITSELF from those fields
// (`src/lib/consent.ts`, the AttestationRegistry's own JOINT_CONSENT_TYPEHASH over this deployment's chain and
// registry), shows every field it covers, and signs only that. A request that hands over a ready-made `digest` is
// refused (spec 448 rule 11; audit 2026-12-02 H-14): a digest the person cannot see the meaning of could be anything,
// a delegation of her whole account included. The request must also name the assertion the consent is for — issuer,
// schema, credential type, expiry — which the page shows beside the asking app and refuses once expired (H-14 review;
// what the registry's consent digest does not yet cover is said on the page). It redirects back with
//   `?consent_state=&consent_party=&consent_digest=&consent_sig=&consent_issuer_digest=`.

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useSession } from '../../../src/context/session';
import { signHashFor, type Via } from '../../../src/home/onboarding';
import { relyingAllowed } from '../../../src/components/onboarding/useEnrollReq';
import { whitelabel } from '../../../src/whitelabel/config';
import { ConsentDetails } from '../../../src/components/portal/ConsentDetails';
import { SectionShell } from '../../../src/components/portal/SectionShell';
import { parseConsentRequest, type ConsentRequest } from '../../../src/lib/consent';
import { CHAIN_ID, CONTRACTS } from '../../../src/lib/chain';

function readRequest(): { request: ConsentRequest | null; error: string | null } {
  if (typeof window === 'undefined') return { request: null, error: null };
  const r = parseConsentRequest(window.location.href, {
    chainId: CHAIN_ID,
    registry: CONTRACTS.attestationRegistry,
    appFor: (id) => whitelabel.relyingApps.find((a) => a.client_id === id) ?? null,
    returnAllowed: relyingAllowed,
  });
  return r.ok ? { request: r.request, error: null } : { request: null, error: r.error };
}

export default function ConsentSignPage() {
  const { agentAddress, session } = useSession();
  const [request, setRequest] = useState<ConsentRequest | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { const r = readRequest(); setRequest(r.request); setRefusal(r.error); }, []);

  const via = useMemo<Via>(() => {
    const v = (session?.via ?? 'passkey').toLowerCase();
    return v === 'wallet' ? 'wallet' : v === 'google' ? 'google' : 'passkey';
  }, [session?.via]);

  async function handleSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!request || !agentAddress || !agreed || busy) return;
    setBusy(true);
    setError(null);
    try {
      window.location.href = await request.signAndReturn(
        () => window.location.href,
        (party) => signHashFor(via, party, session?.token ? { token: session.token } : undefined),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'could not sign consent');
    } finally {
      setBusy(false);
    }
  }

  if (!request) {
    return (
      <SectionShell title="Agreement consent" description="This page signs your consent to a specific agreement at your home.">
        <div role="status" style={errorStyle}>
          {refusal ?? 'No valid consent request. Open this from the app that is asking for your agreement consent.'}
        </div>
      </SectionShell>
    );
  }

  const signingAsSelf = !!agentAddress && request.party.toLowerCase() === agentAddress.toLowerCase();

  return (
    <SectionShell
      title="Agreement consent"
      description={`${request.appLabel} is asking you to consent to an agreement. Review what the registry verifies before signing with your credential.`}
    >
      <div role="status" style={bannerStyle}>
        <span style={bannerIconStyle} aria-hidden="true">✓</span>
        <div style={{ flex: 1 }}>
          <div style={{ fontWeight: 800, color: 'var(--c-g900, #0f172a)' }}>
            {request.appLabel} is asking for your consent
          </div>
          <div style={{ fontSize: '.85rem', color: 'var(--c-g600, #475569)', marginTop: '.15rem' }}>
            You are consenting {signingAsSelf ? 'as yourself' : 'as an organization you steward'}. Both
            parties must consent before the agreement can be published.
          </div>
        </div>
      </div>

      <form onSubmit={handleSubmit} style={formStyle}>
        <ConsentDetails request={request} />

        <label style={agreeStyle}>
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} style={{ marginTop: '.25rem' }} />
          <span>
            I consent to this agreement. I understand which fields the registry verifies under {signingAsSelf ? 'my agent' : 'the organization'}.
          </span>
        </label>

        {error && <div role="alert" style={errorStyle}>{error}</div>}

        <div style={footerStyle}>
          <button type="submit" disabled={busy || !agreed} style={primaryBtn}>
            {busy ? 'Signing…' : `Sign consent & return to ${request.appLabel} →`}
          </button>
          <a href={request.returnUrl} style={cancelLinkStyle}>Cancel and return to {request.appLabel}</a>
        </div>
      </form>
    </SectionShell>
  );
}

const bannerStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'flex-start', gap: '.75rem',
  background: 'var(--c-primary-subtle, #eef2ff)', border: '1px solid var(--c-primary-border, #c7d2fe)',
  borderRadius: 14, padding: '1rem 1.1rem', marginBottom: '1.25rem',
};
const bannerIconStyle: React.CSSProperties = {
  width: 36, height: 36, borderRadius: 10, flex: '0 0 auto',
  background: 'var(--c-primary, #4f46e5)', color: '#fff',
  display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 900, boxShadow: '0 1px 2px rgba(15,23,42,.06)',
};
const formStyle: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: '1rem', maxWidth: 760 };
const agreeStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'flex-start', gap: '.65rem', fontSize: '.9rem', color: 'var(--c-g700, #334155)',
};
const errorStyle: React.CSSProperties = {
  padding: '.65rem .9rem', borderRadius: 10, background: '#fef2f2', color: '#991b1b',
  border: '1px solid #fecaca', fontSize: '.875rem', fontWeight: 600,
};
const footerStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap', marginTop: '.5rem',
};
const primaryBtn: React.CSSProperties = {
  background: 'var(--c-primary, #4f46e5)', color: '#fff', border: 'none',
  padding: '.7rem 1.1rem', borderRadius: 999, fontWeight: 700, fontSize: '.92rem', cursor: 'pointer',
};
const cancelLinkStyle: React.CSSProperties = {
  fontSize: '.85rem', color: 'var(--c-g500, #64748b)', textDecoration: 'underline',
};
