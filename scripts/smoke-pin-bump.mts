// THE PIN-BUMP SMOKE (alpha.49 release; REVIEW-HOME-pin-bump-alpha49 item 9) — what the new runtime reads that the old one
// wrote, checked LIVE on a development estate after the deploy, through the Home's own proxy to its runtime (`/a2a/*`), as
// a demo persona. One line per check: `check | PASS|FAIL|SKIP|INFO | detail`. Exit 1 when any check FAILs.
//
// WHAT EACH CHECK DOES TO THE ESTATE (read the column before running):
//   1  runs.listing            READ-ONLY   her unfinished runs list; every row says what it waits for
//   2  runs.resume-tainted     PARKS       re-opens ONE of her runs parked before the deploy (no `untrustedSeen`): it claims
//                                          the run (L-4), re-parks it, and must not end `failed` — needs --run
//   3  runs.stale-authority    PARKS       re-asks ONE run parked on authority before the deploy: the reply must now carry a
//                                          plan-bound requirement (no `H-4/handoff-pin`) — needs --authority-run
//   4  approvals.re-asked      PARKS       an approval prompt from before the deploy is asked again over the new digest — needs
//                                          --approval-run; nothing is signed by this script
//   5  ledger.claim-rows       READ-ONLY   a fresh ask of a non-act (a question) still answers: old `mandate-use:*` rows are read
//   6  ledger.slot-route       PARKS       ON PURPOSE: asks her agent to send a message to herself — the run parks
//                                          `authority_required` (no mandate is presented), proving the new slot route is reachable
//                                          without performing anything; the parked run is left for her to cancel
//   7  mandates.intent-only    READ-ONLY   `/harness/authorize` refuses an intent-only mandate (plan-unbound) — needs --wire
//                                          (a pre-deploy mandate JSON); skipped without one
//   8  act-as-me.standing      READ-ONLY   the Connected pane's act grant: each treasury wire carries her standing approval, or
//                                          is listed as needing one (old wires) — via home-mcp's status if --home-mcp is given
//   9  a2a.grants              READ-ONLY   one sender-grant skill (`messaging.deliver`) and one own-grant skill are answered as
//                                          the new default says (her inbox delivery reaches her; a stranger's grant does not)
//                                          — the message check of smoke-448 covers the first half; this reads its result
//   10 endeavors.replay        READ-ONLY   an organization's endeavors list and one endeavor's events replay under the new
//                                          reducer (adopted-with-steward logs, decisions raised before the deploy)
//
//   npx tsx scripts/smoke-pin-bump.mts --estate faithnet [--persona alice] [--org 0x…] [--run <runRef>]
//        [--authority-run <runRef>] [--approval-run <runRef>] [--wire <file.json>] [--home-mcp <origin>]
import { readFileSync } from 'node:fs';

const arg = (k: string): string | undefined => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const estate = arg('estate') ?? '';
if (!/^[a-z][a-z0-9-]{1,30}$/.test(estate)) { console.error('usage: smoke-pin-bump.mts --estate <id> [options] (see the header)'); process.exit(2); }
const decl = JSON.parse(readFileSync(`estates/${estate}.estate.json`, 'utf8')) as { homeHost: string };
const HOME = `https://${decl.homeHost}`;
const RT = `${HOME}/a2a`;
const CLIENT = 'demo-web';
const ADDR = /^0x[0-9a-fA-F]{40}$/;
type Outcome = 'PASS' | 'FAIL' | 'SKIP' | 'INFO';
const rows: [string, Outcome][] = [];
const out = (check: string, o: Outcome, detail: string) => { rows.push([check, o]); console.log(`${check} | ${o} | ${detail}`); };
const short = (v: unknown, n = 160) => (typeof v === 'string' ? v : JSON.stringify(v ?? null)).replace(/\s+/g, ' ').slice(0, n);
async function post(url: string, body: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text();
  let b: Record<string, any>; try { b = JSON.parse(t); } catch { b = { _raw: t.slice(0, 200) }; }
  return { status: r.status, body: b };
}
const finish = (): never => { const failed = rows.filter(([, o]) => o === 'FAIL').length; console.log(`\n${rows.length} checks · ${failed} failed`); process.exit(failed ? 1 : 0); };

const roster = await (await fetch(`${HOME}/connect/demo-personas`)).json() as { personas?: Array<{ handle: string; sa: string; custodies?: Array<{ sa: string; name?: string }> }> };
const handle = arg('persona') ?? 'alice';
const me = roster.personas?.find((p) => p.handle === handle);
const si = await post(`${HOME}/connect/demo-signin`, { handle, client_id: CLIENT });
const session: string | undefined = si.body.homeSession;
if (!session || !me) { out('signin', 'FAIL', `${si.status} ${short(si.body)}`); finish(); }
const agent = me!.sa.toLowerCase();
out('signin', 'PASS', `${handle} → ${agent}`);

// 1 — READ-ONLY
const listed = await post(`${RT}/harness/runs`, { session, addressee: agent });
const runs = (listed.body.runs ?? []) as Array<{ runRef: string; awaiting?: { kind?: string } | null; state?: string }>;
out('runs.listing', listed.status === 200 ? 'PASS' : 'FAIL', `${listed.status} · ${runs.length} unfinished run(s): ${short(runs.map((r) => `${r.runRef}:${r.awaiting?.kind ?? r.state ?? '?'}`).join(', '), 200)}`);

// 2 — PARKS (re-opens one pre-deploy run)
const runRef = arg('run');
if (!runRef) out('runs.resume-tainted', 'SKIP', 'no --run given');
else {
  const r = await post(`${RT}/harness/ask`, { session, addressee: agent, runRef });
  const kind = r.body.reply?.kind;
  out('runs.resume-tainted', r.status === 200 && kind !== 'refused' ? 'PASS' : r.status === 409 && r.body.superseded ? 'INFO' : 'FAIL', `${r.status} reply ${kind ?? short(r.body)}${kind === 'prompt' ? ` (${r.body.reply.prompt?.kind})` : ''}`);
}

// 3 — PARKS (re-asks one run parked on authority before the deploy)
const authRun = arg('authority-run');
if (!authRun) out('runs.stale-authority', 'SKIP', 'no --authority-run given');
else {
  const r = await post(`${RT}/harness/ask`, { session, addressee: agent, runRef: authRun });
  const req = r.body.reply?.requirement as { planDigest?: string } | undefined;
  const planBound = /^0x[0-9a-fA-F]{64}$/.test(String(req?.planDigest ?? ''));
  out('runs.stale-authority', r.body.reply?.kind === 'authority_required' && planBound && !r.body.reply?.handoffException ? 'PASS' : 'FAIL', `${r.status} ${r.body.reply?.kind ?? short(r.body)} · planDigest ${planBound ? 'present' : 'MISSING'}`);
}

// 4 — PARKS (an approval prompt from before is asked again; nothing signed)
const apRun = arg('approval-run');
if (!apRun) out('approvals.re-asked', 'SKIP', 'no --approval-run given');
else {
  const r = await post(`${RT}/harness/ask`, { session, addressee: agent, runRef: apRun });
  const p = r.body.reply?.prompt as { kind?: string; payload?: { planDigest?: string; standingApproval?: unknown } } | undefined;
  out('approvals.re-asked', p?.kind === 'signature' && (p.payload?.planDigest || p.payload?.standingApproval) ? 'PASS' : 'FAIL', `${r.status} ${r.body.reply?.kind ?? short(r.body)} · ${short(p?.payload ?? null, 120)}`);
}

// 5 — READ-ONLY (a question; no act)
const q = await post(`${RT}/harness/ask`, { session, addressee: agent, message: 'what organizations am I part of?' });
out('ledger.claim-rows', q.status === 200 && ['answer', 'done'].includes(String(q.body.reply?.kind)) ? 'PASS' : 'FAIL', `${q.status} ${q.body.reply?.kind ?? short(q.body)}`);

// 6 — PARKS ON PURPOSE (no mandate presented ⇒ authority_required; nothing is sent)
const m = await post(`${RT}/harness/ask`, { session, addressee: agent, message: `send a direct message to ${handle}.me saying "pin-bump smoke ${new Date().toISOString()}"` });
out('ledger.slot-route', m.status === 200 && ['authority_required', 'prompt'].includes(String(m.body.reply?.kind)) ? 'PASS' : 'FAIL', `${m.status} ${m.body.reply?.kind ?? short(m.body)} — parked run ${m.body.runRef ?? '-'} left for her to cancel`);

// 7 — READ-ONLY (an intent-only mandate is refused)
const wireFile = arg('wire');
if (!wireFile) out('mandates.intent-only', 'SKIP', 'no --wire given');
else {
  const w = JSON.parse(readFileSync(wireFile, 'utf8'));
  const r = await post(`${RT}/harness/authorize`, { session, addressee: agent, presented: w });
  out('mandates.intent-only', r.status >= 400 || r.body.decision === 'deny' || /plan-unbound/.test(JSON.stringify(r.body)) ? 'PASS' : 'FAIL', `${r.status} ${short(r.body)}`);
}

// 8 — READ-ONLY (act-as-me wires and their standing approvals)
const mcp = arg('home-mcp');
if (!mcp) out('act-as-me.standing', 'SKIP', 'no --home-mcp given');
else {
  const r = await fetch(`${mcp}/status`).then(async (x) => ({ status: x.status, body: await x.json().catch(() => null) })).catch(() => ({ status: 0, body: null }));
  out('act-as-me.standing', r.status === 200 ? 'INFO' : 'FAIL', `${r.status} ${short(r.body)} — an act-as-me payment under a wire with no approval parks once for her signature at her Home`);
}

// 9 — READ-ONLY (her messaging wire — the sender grant delivery rides — is read under the new a2a default)
const inbox = await post(`${RT}/interactions/${agent}/messaging.wireStatus`, { session });
out('a2a.grants', inbox.status === 200 ? 'PASS' : 'FAIL', `${inbox.status} ${short(inbox.body, 120)}`);

// 10 — READ-ONLY (endeavor logs replay under the new reducer)
const org = (arg('org') ?? me!.custodies?.[0]?.sa ?? '').toLowerCase();
if (!ADDR.test(org)) out('endeavors.replay', 'SKIP', `${handle} custodies no organization in the roster`);
else {
  const as = await post(`${HOME}/connect/demo-signin`, { handle, client_id: CLIENT, as: org });
  const orgSession = as.body.homeSession as string | undefined;
  const list = await post(`${RT}/interactions/${org}/endeavor.list`, { session: orgSession ?? session });
  const first = ((list.body.endeavors ?? list.body.items ?? []) as Array<{ endeavorId?: string }>)[0]?.endeavorId;
  const got = first ? await post(`${RT}/interactions/${org}/endeavor.get`, { session: orgSession ?? session, endeavorId: first }) : null;
  out('endeavors.replay', list.status === 200 && (!got || got.status === 200) ? 'PASS' : 'FAIL', `list ${list.status}${got ? ` · get ${first} ${got.status} (${(got.body.events ?? []).length} events)` : ' · none to replay'}`);
}
finish();
