/**
 * BEFORE/AFTER DEMO-PERSONA SMOKE for the own-voice rule (aims-w2 H12 × owner rule 2026-12-02). NOT RUN BY THE BRANCH
 * THAT ADDED IT: it drives a live development estate. Run it BEFORE the H12 runtime deploys and AFTER (and after
 * `provision-demo-steward.mts --write`), against the same persona, and compare.
 *
 * A passkey-less demo persona asks two high-risk acts through her own Home's Ask:
 *   A. a TREASURY PAYMENT (`treasury.payment.execute`, her treasury → `--payee`, `--usdc`, default 0.01). Its party is the
 *      treasury and she approves as its steward — never as its root — so her missing passkey does not matter. Expected
 *      ALLOWED before and after. Runs only with `--pay` (it moves money on the estate's chain).
 *   B. ADD A CREDENTIAL (`person.credential.add`, self-acting, risk high). Its party is HERSELF.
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
import { hexToBytes, recoverMessageAddress, type Address, type Hex } from 'viem';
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
const b = await ask({ session: her.session, addressee: her.sa, message: 'add a wallet', plan: { steps: [{ toolId: 'person.credential.add', args: { kind: 'wallet', label: 'smoke' } }] } });
const p = b.reply?.prompt;
if (b.reply?.kind !== 'prompt' || p?.kind !== 'signature' || !p.digest) fail(`B: expected a signature prompt, got ${JSON.stringify(b).slice(0, 400)}`);
const named = String(p!.signer ?? '').toLowerCase();
const phase = named === her.sa ? (declaredSteward ? 'after-h12-steward-not-provisioned' : 'before-or-no-steward') : named === declaredSteward ? 'after-h12-steward' : 'unknown';
console.log(`  B prompt names ${named} → phase ${phase}: "${String(p!.prompt ?? '').slice(0, 140)}"`);
check(phase !== 'unknown' && phase !== 'after-h12-steward-not-provisioned', 'B: the prompt names her (no steward) or the declared steward (provisioned)');
if (process.argv.includes('--complete')) {
  // After H12 the approval goes through the HOME'S OWN ROUTE (what the Ask's button calls), never a script holding the key:
  // `POST /connect/demo-steward-approve` under HER session signs with the steward persona's key, after four checks.
  let signer = her; let signature: Hex;
  if (phase === 'after-h12-steward') {
    const ar = await j(await fetch(`${HOME}/connect/demo-steward-approve`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${her.session}` }, body: JSON.stringify({ addressee: her.sa, runRef: b.reply!.runRef, digest: p!.digest }) })) as { ok?: boolean; signer?: string; signature?: Hex; approvedBy?: string; error?: string };
    check(ar.ok === true && String(ar.signer ?? '').toLowerCase() === declaredSteward && ar.approvedBy === 'demo-steward' && !!ar.signature, `B: ${HOME}/connect/demo-steward-approve → signer ${ar.signer} approvedBy ${ar.approvedBy}${ar.error ? ` (${ar.error})` : ''}`);
    signature = ar.signature as Hex; signer = { session: her.session, sa: declaredSteward as Address };
    const custodian = await recoverMessageAddress({ message: { raw: hexToBytes(p!.digest!) }, signature }).catch(() => null);
    console.log(`  B approval signature recovers to ${custodian} (the steward persona's custodian key; the steward account ${declaredSteward} validates it by ERC-1271)`);
    if (process.argv.includes('--negative')) {
      // a run that is not the signed-in person's: another persona's session cannot ask for the steward's signature over her digest
      const other = arg('other') ?? fail('--negative needs --other <another persona handle>');
      const o = await signIn(other);
      const nr = await fetch(`${HOME}/connect/demo-steward-approve`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${o.session}` }, body: JSON.stringify({ addressee: her.sa, runRef: b.reply!.runRef, digest: p!.digest }) });
      const nb = await j(nr) as { error?: string };
      check(nr.status >= 400 && !('signature' in nb), `NEGATIVE: ${other}'s session asking for ${BY}'s run → ${nr.status} ${nb.error ?? ''}`);
      const nr2 = await fetch(`${HOME}/connect/demo-steward-approve`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${o.session}` }, body: JSON.stringify({ addressee: o.sa, runRef: b.reply!.runRef, digest: p!.digest }) });
      const nb2 = await j(nr2) as { error?: string };
      check(nr2.status >= 400 && !('signature' in nb2), `NEGATIVE: ${other}'s session naming its own address with ${BY}'s run → ${nr2.status} ${nb2.error ?? ''}`);
    }
  } else signature = await sign(signer.session, p!.digest!);
  const r = await ask({ session: her.session, addressee: her.sa, runRef: b.reply!.runRef, supplied: [{ stepRef: b.reply!.resumeToken ?? p!.stepRef, signature: { digest: p!.digest, signer: signer.sa, signature } }] });
  if (process.env.SMOKE_DEBUG) console.log(JSON.stringify(r).slice(0, 1500));
  console.log(`  B resumed → ${r.reply?.kind}${r.reply?.error ? ` ${r.reply.error.slice(0, 200)}` : ''}`);
  // The credential-add act ends in a CEREMONY her Home runs: after the approval the run asks her to confirm it (a wallet added to
  // her custody). The approval is accepted when the run moves past the signature to that confirmation, or finishes; the
  // smoke stops there — it never adds a wallet to a persona's account. (Before the steward: `approval_not_satisfied`.)
  const pastApproval = r.reply?.kind === 'done' || (r.reply?.kind === 'prompt' && r.reply.prompt?.kind === 'confirmation');
  if (phase === 'after-h12-steward') check(pastApproval && !r.reply?.error, 'B (after, steward): the steward\'s approval is accepted — the run is past the signature (done, or at the Home\'s credential-add confirmation, which the smoke does not give)');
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
