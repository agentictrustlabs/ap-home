// Review F5 (2026-12-04) — a presented mandate's signature is scrubbed from ERROR WORDS only. A tool may legitimately
// return that wire (a grants listing a later step reads); stripping it there would break the step. The harness composes
// `scrubErrorWords(scrubDeep(v, deploymentSecrets), signatureNeedles)` (harness-run.ts `scrubOut`).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { credentialNeedles, scrubDeep, scrubErrorWords } from '../src/secret-scrub.js';

const SIG = `0x${'ab'.repeat(65)}`;
const SECRET = 'sk-live-DEPLOYMENT-SECRET-1234567890';
const scrubOut = <T>(v: T): T => scrubErrorWords(scrubDeep(v, credentialNeedles([SECRET])), credentialNeedles([SIG]));

describe('review F5 — the signature needle reaches error words only', () => {
  it('a result that returns the wire keeps its signature', () => {
    const out = scrubOut({ grants: [{ delegator: '0x1', signature: SIG }] });
    expect(JSON.stringify(out)).toContain(SIG);
  });
  it('TWIN: an error, a refusal reason or a thrown Error carrying it loses it', () => {
    const out = scrubOut({ ok: false, error: `bad wire ${SIG}`, nested: { reason: `refused ${SIG}` } });
    expect(JSON.stringify(out)).not.toContain(SIG);
    expect(scrubErrorWords(new Error(`echo ${SIG}`), credentialNeedles([SIG])).message).not.toContain(SIG);
  });
  it('a deployment secret is scrubbed everywhere, result fields included', () => {
    expect(JSON.stringify(scrubOut({ grants: [{ note: SECRET }] }))).not.toContain(SECRET);
  });
  it('the harness composes it this way (session + secrets everywhere, signatures in error words)', () => {
    const src = readFileSync(new URL('../src/harness-run.ts', import.meta.url), 'utf8');
    expect(src).toContain('const scrubOut = <T>(v: T): T => scrubErrorWords(scrubDeep(v, runSecrets), signatureNeedles);');
    expect(src).not.toMatch(/runSecrets = \[[^\n]*presentedList/);
  });
});

describe('review F6 — an echoed Google refresh token is scrubbed too', () => {
  const REFRESH = '1//M5MARKER-google-refresh-token-0123456789';
  const echo = (async () => new Response(JSON.stringify({ error: { message: `invalid_grant for ${REFRESH}` } }), { status: 401 })) as unknown as typeof fetch;
  it('googleApi with the call\'s credential (access + refresh) drops the refresh token from the error', async () => {
    const { googleApi } = await import('../src/connectors/google-token.js');
    const e = await googleApi({ access: 'ya29.M5MARKER-access-0123456789', refresh: REFRESH }, 'https://example.test', { method: 'GET' }, echo, 'Gmail').catch((x: Error) => x);
    expect(String((e as Error).message)).not.toContain(REFRESH);
  });
  it('TWIN: given the access token alone, the echo survives (the scrub is what removes it)', async () => {
    const { googleApi } = await import('../src/connectors/google-token.js');
    const e = await googleApi('ya29.M5MARKER-access-0123456789', 'https://example.test', { method: 'GET' }, echo, 'Gmail').catch((x: Error) => x);
    expect(String((e as Error).message)).toContain(REFRESH);
  });
});
