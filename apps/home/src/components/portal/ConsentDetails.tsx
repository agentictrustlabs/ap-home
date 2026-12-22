import type { ConsentRequest } from '../../lib/consent';

/** Render the exact snapshot used by the signing action, separating registry consent from context. */
export function ConsentDetails({ request }: { request: ConsentRequest }) {
  return (
    <div style={textBoxStyle}>
      <h3 style={textHeadStyle}>What you are consenting to</h3>
      <p style={{ color: 'var(--c-g700, #334155)', marginTop: '.6rem', lineHeight: 1.6 }}>
        The registry verifies your signature over the two parties, the agreement and the credential on this chain and registry.
      </p>
      <dl style={metaStyle}>
        <div style={metaRow}><dt style={metaDt}>Party 1</dt><dd style={metaDd}>{request.fields.party1}{request.fields.party1.toLowerCase() === request.party.toLowerCase() ? ' — signing here' : ''}</dd></div>
        <div style={metaRow}><dt style={metaDt}>Party 2</dt><dd style={metaDd}>{request.fields.party2}{request.fields.party2.toLowerCase() === request.party.toLowerCase() ? ' — signing here' : ''}</dd></div>
        <div style={metaRow}><dt style={metaDt}>Agreement</dt><dd style={{ ...metaDd, fontFamily: 'monospace', fontSize: '.78rem' }}>{request.fields.agreementCommitment}</dd></div>
        <div style={metaRow}><dt style={metaDt}>Credential</dt><dd style={{ ...metaDd, fontFamily: 'monospace', fontSize: '.78rem' }}>{request.fields.credentialHash}</dd></div>
        <div style={metaRow}><dt style={metaDt}>Verified by</dt><dd style={metaDd}>the attestation registry {request.fields.verifyingContract} on chain {request.fields.chainId}</dd></div>
        <div style={metaRow}><dt style={metaDt}>Consent digest (computed here)</dt><dd style={{ ...metaDd, fontFamily: 'monospace', fontSize: '.78rem', wordBreak: 'break-all' }}>{request.digest}</dd></div>
      </dl>
      <h3 style={textHeadStyle}>Additional details outside your signature</h3>
      <p>
        Another issuer-authorized assertion over the same parties, agreement and credential could use this signature
        with a different issuer, schema, type or status list. The registry does not restrict use to this app or enforce
        this request’s expiry.
      </p>
      <dl style={metaStyle}>
        <div style={metaRow}><dt style={metaDt}>Asked by</dt><dd style={metaDd}>{request.appLabel} ({request.appId})</dd></div>
        <div style={metaRow}><dt style={metaDt}>Status list</dt><dd style={metaDd}>{request.assertion.statusList}</dd></div>
        <div style={metaRow}><dt style={metaDt}>Credential issuer</dt><dd style={metaDd}>{request.assertion.issuer}</dd></div>
        <div style={metaRow}><dt style={metaDt}>Credential schema · type</dt><dd style={{ ...metaDd, fontFamily: 'monospace', fontSize: '.78rem' }}>{request.assertion.schemaId} · {request.assertion.credentialType}</dd></div>
        <div style={metaRow}><dt style={metaDt}>This request expires</dt><dd style={metaDd}>{new Date(request.assertion.expiresAt * 1000).toLocaleString()} — after that it cannot be signed here. The agreement it joins can be revoked by either party on chain.</dd></div>
        <div style={metaRow}><dt style={metaDt}>Issuer assertion (computed here, returned to {request.appLabel})</dt><dd style={{ ...metaDd, fontFamily: 'monospace', fontSize: '.78rem', wordBreak: 'break-all' }}>{request.issuerDigest}</dd></div>
        {request.appDescription && (
          <div style={metaRow}><dt style={metaDt}>How {request.appLabel} describes it (its words — not part of what you sign)</dt><dd style={metaDd}>{request.appDescription}</dd></div>
        )}
      </dl>
    </div>
  );
}

const textBoxStyle: React.CSSProperties = {
  background: 'var(--c-g50, #f8fafc)', border: '1px solid var(--c-g200, #e2e8f0)',
  borderRadius: 12, padding: '1.25rem 1.5rem', maxHeight: 420, overflow: 'auto',
};
const textHeadStyle: React.CSSProperties = { color: 'var(--c-g900, #0f172a)', fontSize: '1.15rem', margin: 0 };
const metaStyle: React.CSSProperties = { marginTop: '1rem', display: 'flex', flexDirection: 'column', gap: '.5rem' };
const metaRow: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: '.15rem' };
const metaDt: React.CSSProperties = { fontSize: '.72rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.04em', color: 'var(--c-g500, #64748b)' };
const metaDd: React.CSSProperties = { margin: 0, fontSize: '.85rem', color: 'var(--c-g800, #1e293b)', wordBreak: 'break-all' };
