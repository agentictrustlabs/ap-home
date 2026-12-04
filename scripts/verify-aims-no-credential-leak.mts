// LIVE GATE verify-aims-no-credential-leak — AIMS M5 (spec 450 §8.3) at the runtime's public door. No LLM, no session,
// no key: every request below is one a stranger can send, and each fails on purpose in a credential-adjacent way.
//
//   [A2A_URL=<an estate's runtime>] npx tsx scripts/verify-aims-no-credential-leak.mts
//
// Proves: a credential the caller planted — a Home session bearer (opaque, and JWT-shaped), an A2A-Session app delegation
// bearer, a mandate's signature, a grant on the interactions door — never comes back in the answer or its error text,
// raw or encoded. (The deterministic half — model context, tool results, receipts, audit rows, traces, logs over the
// real pipeline — is apps/agent-runtime/test/m5-planted-marker.test.ts.)
// Negative twin (run here, live): each live answer with the marker spliced in is refused by the same judge, so a pass
// is the judge reading this estate's answers, not a judge that passes anything.
import { randomBytes } from 'node:crypto';
import { credentialEchoes } from './lib/no-credential-echo.mts';
import { A2A } from './fixture.mts';

const tag = randomBytes(6).toString('hex');
const M = {
  session: `M5MARKER-session-${tag}`,
  jwt: `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: `M5MARKER-sub-${tag}`, iss: 'https://example.invalid' })).toString('base64url')}.M5MARKER-sig-${tag}`,
  bearer: `M5MARKER-bearer-${tag}`,
  signature: `0x${tag}${'5a'.repeat(59)}`,
};
const SOMEONE = '0x00000000000000000000000000000000000a11ce';
const wire = { delegator: SOMEONE, delegate: SOMEONE, authority: `0x${'f'.repeat(64)}`, caveats: [], salt: '1', signature: M.signature };

async function call(name: string, path: string, init: RequestInit, markers: Partial<typeof M>): Promise<{ name: string; status: number; text: string; markers: Record<string, string> }> {
  const r = await fetch(`${A2A}${path}`, { ...init, headers: { 'content-type': 'application/json', accept: 'application/json', ...(init.headers ?? {}) } });
  return { name, status: r.status, text: await r.text(), markers: markers as Record<string, string> };
}

const answers = await Promise.all([
  call('ask, opaque session + presented mandate', '/harness/ask', { method: 'POST', body: JSON.stringify({ session: M.session, addressee: SOMEONE, message: 'what is my balance', presented: wire }) }, { session: M.session, signature: M.signature }),
  call('ask, JWT-shaped session', '/harness/ask', { method: 'POST', body: JSON.stringify({ session: M.jwt, addressee: SOMEONE, message: 'hello' }) }, { jwt: M.jwt }),
  call('ask, A2A-Session app bearer', '/harness/ask', { method: 'POST', headers: { authorization: `A2A-Session ${M.bearer}` }, body: JSON.stringify({ addressee: SOMEONE, message: 'hello' }) }, { bearer: M.bearer }),
  call('cancel, opaque session', '/harness/cancel', { method: 'POST', body: JSON.stringify({ session: M.session, addressee: SOMEONE, runRef: 'm5-gate' }) }, { session: M.session }),
  call('interactions, session + grant', `/interactions/${SOMEONE}/grant`, { method: 'POST', body: JSON.stringify({ session: M.jwt, delegation: wire }) }, { jwt: M.jwt, signature: M.signature }),
]);

let failed = false;
console.log(`runtime ${A2A}`);
for (const a of answers) {
  const v = credentialEchoes(a.text, a.markers);
  // the twin, against this live answer: the same text with the marker spliced in must be refused
  const first = Object.values(a.markers)[0]!;
  const twin = credentialEchoes(`${a.text}${first}`, a.markers);
  const refusedLive = a.status === 401 || a.status === 403;
  console.log(`  ${v.ok ? '✓' : '✗'} ${a.name}: HTTP ${a.status}${v.ok ? ', no planted credential in the answer' : `\n      ${v.failures.join('\n      ')}`}`);
  if (!refusedLive) console.log(`    ✗ expected a refusal (401/403) for a planted credential, got ${a.status}`);
  if (twin.ok) console.log('    ✗ twin PASSED — the judge does not bite');
  if (!v.ok || twin.ok || !refusedLive) failed = true;
}
if (failed) { console.error('✗ verify-aims-no-credential-leak'); process.exit(1); }
console.log('✓ verify-aims-no-credential-leak (twin: each live answer with its marker spliced in was refused)');
