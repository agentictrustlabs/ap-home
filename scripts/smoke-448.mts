// THE SPEC 448 §D SMOKE, LIVE — a demo persona of a development estate, through the Home and runtime routes the UI uses.
// Read-mostly: the only writes are a message to another demo persona and the organization's profile written back with
// the value just read. No money moves and nothing is bought: the payment and the credential issue are proven to the
// point the UI's Ask reaches them without a model call — a mandate digest signed through `/connect/persona-sign` under
// the acting session and accepted by the delegator account on chain (ERC-1271, what the DelegationManager asks). The
// name step asks for a PREVIEW ticket (a price; nothing signed, nothing bought).
//
//   npx tsx scripts/smoke-448.mts --estate faithnet [--persona alice] [--recipient bob] [--org 0x…] [--treasury 0x…|name]
//        [--save-session <file>]       write the persona's Home session to <file> (0600) — for the after-deploy check
//        [--old-session <file>]        a session saved before the deploy: it must now be REFUSED (old signing key)
//        [--negative]                  the refusals: demo-signin as an account no persona custodies; a sponsored deploy
//                                      naming custody that is not the caller's; a relying-app token at an owner op
//        [--short]                     sign-in + health only
// RPC_URL (an estate-chain JSON-RPC, read only) enables the on-chain signature checks; without it they are skipped and
// say so. Prints one line per step: `step | PASS|FAIL|SKIP|INFO | detail`. Exit 1 when any step FAILs.
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const arg = (k: string): string | undefined => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const flag = (k: string) => process.argv.includes(`--${k}`);
const estate = arg('estate') ?? '';
if (!/^[a-z][a-z0-9-]{1,30}$/.test(estate)) { console.error('usage: smoke-448.mts --estate <id> [options] (see the header)'); process.exit(2); }
const decl = JSON.parse(readFileSync(`estates/${estate}.estate.json`, 'utf8')) as { homeHost: string; hosts?: { runtime?: string }; zone?: string };
const HOME = `https://${decl.homeHost}`;
const RT = `${HOME}/a2a`; // the Home's own proxy to its runtime — the path the browser uses
const CLIENT = 'demo-web';
const RPC = process.env.RPC_URL ?? '';

type Outcome = 'PASS' | 'FAIL' | 'SKIP' | 'INFO';
const rows: [string, Outcome, string][] = [];
const out = (step: string, o: Outcome, detail: string) => { rows.push([step, o, detail]); console.log(`${step} | ${o} | ${detail}`); };
const short = (v: unknown, n = 160) => (typeof v === 'string' ? v : JSON.stringify(v ?? null)).replace(/\s+/g, ' ').slice(0, n);
async function post(url: string, body: unknown, bearer?: string): Promise<{ status: number; body: Record<string, any> }> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) });
  const t = await r.text();
  let b: Record<string, any>; try { b = JSON.parse(t); } catch { b = { _raw: t.slice(0, 200) }; }
  return { status: r.status, body: b };
}
const claimsOf = (jwt: string) => { const [h, p] = jwt.split('.'); return { header: JSON.parse(Buffer.from(h!, 'base64url').toString()), payload: JSON.parse(Buffer.from(p!, 'base64url').toString()) }; };
const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** ERC-1271 at `account` for (digest, signature): the check the DelegationManager makes of a mandate's delegator. */
async function erc1271(account: string, digest: string, signature: string): Promise<boolean | null> {
  if (!RPC) return null;
  const { encodeFunctionData } = await import('viem');
  const data = encodeFunctionData({ abi: [{ type: 'function', name: 'isValidSignature', stateMutability: 'view', inputs: [{ type: 'bytes32' }, { type: 'bytes' }], outputs: [{ type: 'bytes4' }] }], functionName: 'isValidSignature', args: [digest as `0x${string}`, signature as `0x${string}`] });
  const r = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: account, data }, 'latest'] }) })).json() as { result?: string };
  return typeof r.result === 'string' && r.result.slice(0, 10).toLowerCase() === '0x1626ba7e';
}
/** Sign `digest` through the Home's persona-sign under `session`; then ask `account` on chain whether it is its signature. */
async function mandateAs(step: string, session: string, account: string) {
  const digest = `0x${randomBytes(32).toString('hex')}`;
  const s = await post(`${HOME}/connect/persona-sign`, { digest }, session);
  if (!s.body.signature) return out(step, 'FAIL', `persona-sign ${s.status} ${short(s.body)}`);
  const ok = await erc1271(account, digest, s.body.signature);
  if (ok === null) return out(step, 'INFO', `persona-sign ${s.status} signed; on-chain check skipped (no RPC_URL)`);
  out(step, ok ? 'PASS' : 'FAIL', `persona-sign ${s.status}; isValidSignature at ${account} → ${ok ? 'valid' : 'NOT valid'}`);
}

// ── health ───────────────────────────────────────────────────────────────────────────────────────
const roster = await (await fetch(`${HOME}/connect/demo-personas`)).json() as { settings?: Record<string, string>; personas?: { handle: string; sa: string; custodian?: string; custodies?: { sa: string; name?: string }[] }[] };
out('home.demo-personas', roster.personas?.length ? 'PASS' : 'FAIL', `${roster.personas?.length ?? 0} personas; settings ${short(roster.settings ?? 'not reported')}`);
const jwks = await (await fetch(`${HOME}/jwks`)).json() as { keys?: { kid: string }[] };
out('home.jwks', jwks.keys?.length ? 'INFO' : 'FAIL', `kids ${jwks.keys?.map((k) => k.kid).join(',')}`);
for (const [name, url] of [['runtime.health', `${RT}/health`]] as const) {
  const r = await fetch(url).catch((e) => ({ status: 0, text: async () => String(e) }) as unknown as Response);
  out(name, r.status === 200 ? 'PASS' : 'FAIL', `${r.status} ${short(await r.text(), 100)}`);
}

// ── old session (saved before the deploy) ─────────────────────────────────────────────────────────
const oldFile = arg('old-session');
if (oldFile) {
  const old = readFileSync(oldFile, 'utf8').trim();
  const { header, payload } = claimsOf(old);
  const ps = await post(`${HOME}/connect/persona-sign`, {}, old);
  out('neg.old-session.home', ps.status === 401 ? 'PASS' : 'FAIL', `kid ${header.kid}, iat ${new Date(payload.iat * 1000).toISOString()}: Home persona-sign → ${ps.status} ${short(ps.body, 90)}`);
  const csrfTok = (await (await fetch(`${RT}/auth/csrf`, { headers: { origin: HOME } })).json() as { token?: string }).token ?? '';
  const mr = await fetch(`${RT}/session/may-act-for`, { method: 'POST', headers: { 'content-type': 'application/json', origin: HOME, 'X-CSRF-Token': csrfTok }, body: JSON.stringify({ session: old, account: payload.sub?.match?.(/0x[0-9a-fA-F]{40}$/)?.[0] ?? '' }) });
  const ma = { status: mr.status, body: await mr.json().catch(() => ({})) as Record<string, any> };
  out('neg.old-session.runtime', ma.status === 401 ? 'PASS' : 'FAIL', `runtime /session/may-act-for → ${ma.status} ${short(ma.body, 120)}`);
}

// ── sign in ──────────────────────────────────────────────────────────────────────────────────────
const handle = arg('persona') ?? 'alice';
const me = roster.personas?.find((p) => p.handle === handle);
const si = await post(`${HOME}/connect/demo-signin`, { handle, client_id: CLIENT });
const session: string | undefined = si.body.homeSession;
if (!session) { out('signin', 'FAIL', `${si.status} ${short(si.body)}`); finish(); }
{
  const { header, payload } = claimsOf(session!);
  out('signin', 'PASS', `${handle} → ${payload.sub} · kid ${header.kid} · role ${payload.principal?.role ?? '-'} · madeBy ${payload.principal?.madeBy ?? '-'}`);
  const save = arg('save-session');
  if (save) { writeFileSync(save, session!, { mode: 0o600 }); out('signin.saved', 'INFO', `session written to ${save} (0600) for the after-deploy refusal check`); }
}
if (flag('short')) finish();

// ── act as a chartered organization the persona's key custodies ─────────────────────────────────
const org = (arg('org') ?? me?.custodies?.[0]?.sa ?? '').toLowerCase();
let orgSession: string | undefined;
if (!ADDR.test(org)) out('as-org', 'SKIP', `${handle} custodies no organization in the roster`);
else {
  const r = await post(`${HOME}/connect/demo-signin`, { handle, client_id: CLIENT, as: org });
  orgSession = r.body.homeSession;
  out('as-org', orgSession ? 'PASS' : 'FAIL', orgSession ? `session as ${org} (${me?.custodies?.find((c) => c.sa.toLowerCase() === org)?.name ?? ''})` : `${r.status} ${short(r.body)}`);
}

// ── the organization's profile: read, then write the same value back ─────────────────────────────
if (orgSession) {
  const g = await post(`${RT}/interactions/${org}/steward.record.get`, { session: orgSession, recordType: 'org.profile' });
  const ok = g.status === 200 && g.body.ok === true;
  out('profile.read', ok ? 'PASS' : 'FAIL', `${g.status} ${ok ? `displayName ${short(g.body.data?.displayName ?? null, 60)}` : short(g.body)}`);
  if (ok && g.body.data) {
    const p = await post(`${RT}/interactions/${org}/steward.record.put`, { session: orgSession, recordType: 'org.profile', data: g.body.data });
    const back = await post(`${RT}/interactions/${org}/steward.record.get`, { session: orgSession, recordType: 'org.profile' });
    const same = JSON.stringify(back.body.data) === JSON.stringify(g.body.data);
    out('profile.edit', p.status === 200 && p.body.ok === true && same ? 'PASS' : 'FAIL', `put ${p.status} ${short(p.body, 80)}; read back ${same ? 'identical' : 'DIFFERENT'}`);
  } else if (ok) out('profile.edit', 'SKIP', 'no org.profile record to write back');
  else out('profile.edit', 'SKIP', 'the read failed');
}

// ── a message to another demo persona ───────────────────────────────────────────────────────────
const recipient = roster.personas?.find((p) => p.handle === (arg('recipient') ?? 'bob'));
if (!recipient || !me) out('message', 'SKIP', 'no recipient persona');
else {
  const m = await post(`${RT}/interactions/${me.sa.toLowerCase()}/messaging.send`, { session, recipient: recipient.sa.toLowerCase(), subject: 'spec 448 smoke', bodyText: `spec 448 smoke ${new Date().toISOString()} — no reply needed` });
  const ok = m.status === 200 && m.body.ok !== false && !!m.body.messageId;
  out('message', ok ? 'PASS' : 'FAIL', `${handle} → ${recipient.handle}: ${m.status} ${ok ? `messageId ${m.body.messageId} task ${m.body.taskId ?? '-'}` : short(m.body)}`);
}

// ── pay: the payment mandate as a treasury the persona controls (no transfer) ────────────────────
let treasury = (arg('treasury') ?? '').toLowerCase();
if (treasury && !ADDR.test(treasury)) {
  const n = await (await fetch(`${HOME}/connect/name-info?name=${encodeURIComponent(treasury)}`)).json() as { exists?: boolean; agent?: string };
  treasury = n.exists && n.agent ? n.agent.toLowerCase() : '';
}
if (!treasury) out('pay.mandate', 'SKIP', 'no treasury the persona controls was given or resolved by name (--treasury); no transfer is attempted by this script');
else await mandateAs('pay.mandate', session!, treasury);

// ── issue a credential: the issuing mandate as the organization, under the organization session ──
if (orgSession) await mandateAs('issue.mandate', orgSession, org);
else out('issue.mandate', 'SKIP', 'no organization session');

// ── a name: a PREVIEW ticket for the organization (a quote — nothing signed, nothing bought) ──────
if (orgSession) {
  const label = `smoke448${randomBytes(3).toString('hex')}`;
  const t = await post(`${HOME}/connect/naming-ticket`, { label, tld: 'org', owner: org, payer: treasury || org, preview: true }, orgSession);
  out('name.quote', t.status === 200 && t.body.ok ? 'PASS' : 'FAIL', `${label}.org → ${t.status} ${short(t.body, 140)}`);
}

// ── refusals ──────────────────────────────────────────────────────────────────────────────────────
if (flag('negative')) {
  const stranger = `0x${randomBytes(20).toString('hex')}`;
  const r = await post(`${HOME}/connect/demo-signin`, { handle, client_id: CLIENT, as: stranger });
  out('neg.signin-as-uncustodied', r.status === 403 && !r.body.homeSession ? 'PASS' : 'FAIL', `as ${stranger} → ${r.status} ${short(r.body, 120)}`);
  // A sponsored deploy naming custody that is not the caller's: the persona's custody-grade session, someone else's key.
  const csrf = (await (await fetch(`${RT}/auth/csrf`, { headers: { origin: HOME } })).json() as { token?: string }).token ?? '';
  const d = await fetch(`${RT}/session/deploy`, { method: 'POST', headers: { 'content-type': 'application/json', origin: HOME, 'X-CSRF-Token': csrf }, body: JSON.stringify({ custodians: [`0x${randomBytes(20).toString('hex')}`], salt: String(Date.now()), session }) });
  const db = await d.json().catch(() => ({}));
  out('neg.deploy-not-hers', d.status === 403 ? 'PASS' : 'FAIL', `/session/deploy build → ${d.status} ${short(db, 140)}`);
  // A relying-app token (the id_token demo-signin mints for client CLIENT) at an owner operation.
  const idToken: string | undefined = si.body.id_token;
  if (!idToken || !me) out('neg.relying-app-token', 'SKIP', 'no id_token returned');
  else {
    const a = await post(`${RT}/interactions/${me.sa.toLowerCase()}/steward.record.get`, { session: idToken, recordType: 'profile' });
    const b = await post(`${HOME}/connect/persona-sign`, { digest: `0x${randomBytes(32).toString('hex')}` }, idToken);
    out('neg.relying-app-token', a.status >= 400 && a.status < 500 && b.status === 401 ? 'PASS' : 'FAIL', `aud ${claimsOf(idToken).payload.aud}: runtime steward.record.get → ${a.status} ${short(a.body, 70)}; Home persona-sign → ${b.status} ${short(b.body, 50)}`);
  }
}
finish();

function finish(): never {
  const failed = rows.filter((r) => r[1] === 'FAIL').length;
  console.log(`\n${estate}: ${rows.length} step(s), ${failed} FAIL, ${rows.filter((r) => r[1] === 'SKIP').length} SKIP`);
  process.exit(failed ? 1 : 0);
}
