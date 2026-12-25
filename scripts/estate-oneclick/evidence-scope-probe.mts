#!/usr/bin/env -S pnpm tsx
// THE NEGATIVE TEST of an evidence key's tenant scope (faithkms ADR-0014 `key_tenants`), run by the operator against
// the live key service. IT SIGNS NOTHING: it asks for a signature by a key id that does not exist, as a caller of a
// tenant the release signer's evidence key is NOT listed for, with evidence the release signer wrote for one of its
// own estates. The key service decides in this order: the caller's signing purpose, the evidence (signature, then
// the key's tenants, then the claims), and only then the key. So the fixed error code says where it stopped:
//
//   AUTHORITY_EVIDENCE_TENANT_NOT_ALLOWED   the key verified and is not accepted for this tenant        SCOPED
//   KEY_NOT_FOUND                           the evidence passed for a tenant outside its list            NOT SCOPED
//   anything else                           the probe did not reach the scope check                      INCONCLUSIVE
//
// It needs: a probe token from the release process (`release-server.mjs --probe <estate>` on the operator's host,
// good for five minutes), and a caller in ANOTHER tenant bound to ES256_ISSUE_SHA256 with evidence required, over a
// key purpose no key has. Both are read from files; neither is printed. The verdict is one line.
//
//   AKCS_BASE_URL=https://… PROBE_TENANT=<the other tenant> PROBE_CALLER_TOKEN_FILE=… PROBE_EVIDENCE_TOKEN_FILE=… \
//     pnpm tsx scripts/estate-oneclick/evidence-scope-probe.mts
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { RELEASE_PROBE_MESSAGE } from '../../apps/agent-runtime/src/evidence/release-signer.ts';

export type ScopeVerdict = 'scoped' | 'not-scoped' | 'inconclusive';
/** The verdict for the key service's answer. A signature (no error at all) cannot happen: the key does not exist. */
export function scopeVerdict(code: string | undefined): { verdict: ScopeVerdict; why: string } {
  if (code === 'AUTHORITY_EVIDENCE_TENANT_NOT_ALLOWED') return { verdict: 'scoped', why: 'the key service verified the evidence key and refused it for this tenant' };
  if (code === 'KEY_NOT_FOUND') return { verdict: 'not-scoped', why: 'the evidence was accepted for a tenant outside the key\'s list: the key is unlisted (accepted everywhere) or this tenant is in its list' };
  if (code === undefined) return { verdict: 'not-scoped', why: 'the key service answered without an error for a key that should not exist: stop and review' };
  const hint = code === 'SIGNING_PURPOSE_NOT_ALLOWED' ? 'the probe caller is not bound to ES256_ISSUE_SHA256'
    : code.startsWith('AUTHORITY_EVIDENCE') ? 'the evidence itself was not accepted (expired probe token, or the key is not in the key service\'s JWKS file)'
      : code === 'UNAUTHENTICATED' || code === 'UNAUTHORIZED' ? 'the probe caller\'s token was not accepted' : 'the probe stopped before the scope check';
  return { verdict: 'inconclusive', why: hint };
}

/** One request to the key service. `send` is for tests. Returns the fixed error code, or undefined for an answer. */
export async function probeScope(input: { baseUrl: string; tenantId: string; callerToken: string; evidenceToken: string; audience: string }, send?: typeof fetch): Promise<string | undefined> {
  if (!/^https:\/\/[^/]+$/.test(input.baseUrl) || !/^[a-z][a-z0-9-]{1,62}$/.test(input.tenantId) || !/^[\w.-]{32,4096}$/.test(input.callerToken) ||
    !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(input.evidenceToken) || !/^[A-Za-z0-9._:-]{1,160}$/.test(input.audience)) throw Error('probe_not_configured');
  const { AkcsEs256Signer, AgenticKmsError, staticTokenProvider, loadSecret } = await import('@agenticprimitives/key-custody');
  // A key id nobody holds, and a public key that is no key's: the signer is never asked to verify an answer.
  const { x, y } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const signer = new AkcsEs256Signer({ baseUrl: input.baseUrl, tenantId: input.tenantId, tokenProvider: staticTokenProvider(loadSecret<'akcs-token'>(input.callerToken)),
    acceptedProtectionLevels: ['CVM_WRAPPED', 'CVM_DERIVED'], maxRetries: 0, timeoutMs: 10_000, ...(send ? { fetch: send } : {}) } as never,
  { keyId: randomUUID(), jwk: { kty: 'EC', crv: 'P-256', x, y } as never, signingPurpose: 'ES256_ISSUE_SHA256',
    evidence: async () => ({ evidenceToken: input.evidenceToken, audience: input.audience }) });
  try { await signer.sign(new TextEncoder().encode(RELEASE_PROBE_MESSAGE)); return undefined; }
  catch (e) { if (e instanceof AgenticKmsError) return e.code; throw Error('probe_unavailable'); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const env = (k: string) => { const v = process.env[k]?.trim(); if (!v) { console.error(`set ${k}`); process.exit(2); } return v; };
  const file = (k: string) => readFileSync(env(k), 'utf8').trim();
  const code = await probeScope({ baseUrl: env('AKCS_BASE_URL'), tenantId: env('PROBE_TENANT'), callerToken: file('PROBE_CALLER_TOKEN_FILE'), evidenceToken: file('PROBE_EVIDENCE_TOKEN_FILE'), audience: env('PROBE_AUDIENCE') });
  const { verdict, why } = scopeVerdict(code);
  console.log(`${verdict.toUpperCase()}: ${code ?? 'no error'} (${why}). Nothing was signed.`);
  process.exit(verdict === 'scoped' ? 0 : verdict === 'not-scoped' ? 1 : 3);
}
