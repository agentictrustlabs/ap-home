/**
 * BEFORE/AFTER DEMO-PERSONA SMOKE for the own-voice rule (aims-w2 H12 × owner rule 2026-12-02). NOT RUN BY THE BRANCH
 * THAT ADDED IT: it drives a live development estate. Run it BEFORE the H12 runtime deploys and AFTER (and after
 * `provision-demo-steward.mts --write`), against the same persona, and compare.
 *
 * A passkey-less demo persona asks two high-risk acts through her own Home's Ask:
 *   A. a TREASURY PAYMENT (`treasury.payment.execute`, her treasury → `--payee`, `--usdc`, default 0.01). Its party is the
 *      treasury and she approves as its steward — never as its root — so her missing passkey does not matter. Expected
 *      ALLOWED before and after. Runs only with `--pay` (it moves money on the estate's chain).
 *   B. ADD A CREDENTIAL (`security.credential.add`, self-acting, risk high). Its party is HERSELF.
 *      before H12: she is asked and her own signature discharges it;
 *      after H12, no steward: she is asked and her signature is REFUSED ("…passkey…") — the flow the owner rule forbids;
 *      after H12 + steward: the prompt names the DEMO STEWARD; with `--complete`, the steward signs through its own
 *      persona-sign session and the act runs (a credential is added to her account on chain).
 *   Without `--complete` B stops at the prompt and reports whom it names (one parked run; no chain transaction).
 *
 *   npx tsx scripts/smoke-demo-steward.mts --estate faithnet --by maya [--steward steward] [--complete] \
 *     [--pay --treasury 0x… --payee 0x… --usdc 0.01]
 *
 * Exit 0 when every leg that ran gave its expected answer for the phase it detected; 1 otherwise.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import { ESTATES_DIR, type EstateDeclaration } from './estate-shape.mts';

const arg = (k: string): string | undefined => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const fail = (m: string): never => { console.error(`\n✗ ${m}`); process.exit(1); };
const ESTATE = arg('estate') ?? fail('--estate <id> is required');
const BY = arg('by') ?? fail('--by <persona handle> is required');
const STEWARD = arg('steward') ?? 'steward';
const decl = JSON.parse(readFileSync(join(ESTATES_DIR, `${ESTATE}.estate.json`), 'utf8')) as EstateDeclaration;
if (decl.stage !== 'development') fail(`${ESTATE} is not a development estate`);
const HOME = `https://${decl.homeHost}`;
const declaredSteward = String(decl.runtimeSettings?.DEMO_APPROVAL_STEWARD ?? '').toLowerCase();

const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 250), _status: r.status }; } };
async function signIn(handle: string) {
  const si = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, client_id: 'demo-web' }) }));
  if (!si.homeSession) fail(`${handle} is not a demo person of ${HOME}`);
  return { session: String(si.homeSession), sa: String(si.agent).toLowerCase() as Address };
}
const sign = async (session: string, digest: Hex): Promise<Hex> => (await j(await fetch(`${HOME}/connect/persona-sign`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` }, body: JSON.stringify({ digest }) }))).signature as Hex;
const csrfRes = await fetch(`${HOME}/a2a/auth/csrf`, { headers: { origin: HOME } });
const H = { 'content-type': 'application/json', origin: HOME, cookie: (csrfRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '', 'x-csrf-token': ((await j(csrfRes)) as { token?: string }).token ?? '' };
const ask = async (body: unknown) => (await j(await fetch(`${HOME}/a2a/harness/ask`, { method: 'POST', headers: H, body: JSON.stringify(body) }))) as { reply?: { kind?: string; runRef?: string; error?: string; resumeToken?: string; prompt?: { kind?: string; signer?: string; digest?: Hex; stepRef?: string; prompt?: string } } };

const her = await signIn(BY);
let ok = true;
const check = (cond: boolean, what: string) => { console.log(`${cond ? '✓' : '✗'} ${what}`); ok &&= cond; };
console.log(`${ESTATE}: ${BY} ${her.sa}; declared demo steward ${declaredSteward || '(none)'}`);

// ── B: add a credential (her own high-risk act) ─────────────────────────────────────────────────────────────────────
const b = await ask({ session: her.session, addressee: her.sa, message: 'add a wallet', plan: { steps: [{ toolId: 'security.credential.add', args: { kind: 'wallet', label: 'smoke' } }] } });
const p = b.reply?.prompt;
if (b.reply?.kind !== 'prompt' || p?.kind !== 'signature' || !p.digest) fail(`B: expected a signature prompt, got ${JSON.stringify(b).slice(0, 400)}`);
const named = String(p!.signer ?? '').toLowerCase();
const phase = named === her.sa ? (declaredSteward ? 'after-h12-steward-not-provisioned' : 'before-or-no-steward') : named === declaredSteward ? 'after-h12-steward' : 'unknown';
console.log(`  B prompt names ${named} → phase ${phase}: "${String(p!.prompt ?? '').slice(0, 140)}"`);
check(phase !== 'unknown' && phase !== 'after-h12-steward-not-provisioned', 'B: the prompt names her (no steward) or the declared steward (provisioned)');
if (process.argv.includes('--complete')) {
  const signer = phase === 'after-h12-steward' ? await signIn(STEWARD) : her;
  const r = await ask({ session: her.session, addressee: her.sa, runRef: b.reply!.runRef, supplied: [{ stepRef: b.reply!.resumeToken ?? p!.stepRef, signature: { digest: p!.digest, signer: signer.sa, signature: await sign(signer.session, p!.digest!) } }] });
  console.log(`  B resumed → ${r.reply?.kind}${r.reply?.error ? ` ${r.reply.error.slice(0, 200)}` : ''}`);
  if (phase === 'after-h12-steward') check(r.reply?.kind === 'done', 'B (after, steward): the steward\'s approval runs her act');
  else check(r.reply?.kind === 'done' || /passkey/.test(String(r.reply?.error ?? '')), 'B (before: runs on her own signature | after, no steward: refused for want of a passkey — the gap the steward closes)');
}

// ── A: a treasury payment (her treasury; she approves as its steward) ───────────────────────────────────────────────
if (process.argv.includes('--pay')) {
  const treasury = arg('treasury') ?? fail('--pay needs --treasury');
  const payee = arg('payee') ?? fail('--pay needs --payee');
  console.log(`  A: run the payment through the full mandate path:\n     npx tsx scripts/run-act-via-home.mts --home ${HOME} --by ${BY} --roster <personas json> --deployment ${decl.deployment ?? decl.town} --tool treasury.payment.execute --addressee ${treasury} --args '${JSON.stringify({ payer: treasury, payee, usdc: arg('usdc') ?? '0.01' })}'`);
  console.log('     expected: done, before and after (she is the treasury\'s steward, not its root).');
}
process.exit(ok ? 0 : 1);
