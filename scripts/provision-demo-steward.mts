/**
 * PROVISION A DEVELOPMENT ESTATE'S DEMO STEWARD — ONE COMMAND PER ESTATE, idempotent: run it until it says done.
 * (aims-w2 H12 × owner rule 2026-12-02: "live sites are dev estates; no security fix may cost a demo persona a flow there";
 * review B1/F2.)
 *
 *   npx tsx scripts/provision-demo-steward.mts --estate <id> [--days 30] [--project <vercel project>] [--write]
 *
 * Without `--write` (the default) it is a DRY RUN: it reads the estate declaration, the chain record and the Home's public
 * roster (`GET /connect/demo-personas`), and prints every step it would take — the exact grant (delegator, delegate,
 * caveats, lifetime) and what that grant still allows — and changes nothing: no sign-in, no chain write, no Vercel write.
 *
 * With `--write` it does the next steps that are possible now, then says what remains:
 *   1. refuses unless the estate is declared `development`;
 *   2. THE STEWARD PERSONA — when the Home lists no `steward`, makes one: `demo-people.mts --steward-only` deploys its
 *      Smart Agent (a CHAIN WRITE, paid by FUNDER_PRIVATE_KEY) and writes its key to the Home's own
 *      `DEMO_PERSONA_KEYS_STEWARD` secret (Vercel; needs RPC_URL, FUNDER_PRIVATE_KEY, VERCEL_TOKEN[, VERCEL_TEAM_ID]);
 *   3. THE DECLARATION — `runtimeSettings.DEMO_APPROVAL_STEWARD` in estates/<id>.estate.json, the runtime var it derives
 *      (with ESTATE_STAGE) in apps/agent-runtime/wrangler.toml, and the Home's ESTATE_STAGE + DEMO_APPROVAL_STEWARD
 *      (Vercel, plain; written by `demo-people.mts`, which reads them from the declaration);
 *   — the Home and the runtime must be DEPLOYED with these before step 4 (one merge deploys every Home; the runtime by
 *     `wrangler deploy --env <id>`); the command stops and says so;
 *   4. THE GRANTS — for each demo person (the declaration's `residents`, else the Home's roster; never the steward or a
 *      system-role persona): signs in as her, mints her → steward grant (`buildDemoStewardGrant`: the narrowest stewardship
 *      fact that exists — see `DEMO_STEWARD_GRANT_DAYS` in estate-shape.mts), signs it with HER key through persona-sign
 *      (ERC-1271, no transaction) and records it as the steward's link to her (`POST /connect/related-orgs` under the
 *      steward's session). Every run records the grant again (a merge into her link, so a grant whose vault write once failed is repaired); `--keep-held` keeps one with more than 7 days left instead.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { toHex, type Address, type Hex } from 'viem';
import { decodeTimestampTerms } from '@agenticprimitives/delegation';
import { ESTATES_DIR, deploymentRecord, homeProjectOf, deriveVars, demoStewardGrantDays, runtimeSettingFindings, setWranglerVar, type EstateDeclaration } from './estate-shape.mts';
import { buildDemoStewardGrant, type ChainRecord } from './demo-steward-grant.mts';

const arg = (k: string): string | undefined => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const fail = (m: string): never => { console.error(`\n✗ ${m}`); process.exit(1); };
const ESTATE = arg('estate') ?? fail('--estate <id> is required');
const WRITE = process.argv.includes('--write');
const KEEP_HELD = process.argv.includes('--keep-held');
let DAYS = 0;
try { DAYS = demoStewardGrantDays(arg('days')); } catch (e) { fail((e as Error).message); }
const RENEW_WITHIN_S = 7 * 86_400;

const declFile = join(ESTATES_DIR, `${ESTATE}.estate.json`);
let decl = JSON.parse(readFileSync(declFile, 'utf8')) as EstateDeclaration;
const PROJECT = arg('project') ?? homeProjectOf(decl); // the declaration's Vercel project, never a guess
if (decl.stage !== 'development') fail(`${ESTATE} is declared ${JSON.stringify(decl.stage ?? null)} — a demo steward is provisioned on a development estate only`);
const { file: recordFile, record } = deploymentRecord(decl);
if (!record) fail(`no chain record ${recordFile} in the pinned contracts release`);
const R = record as unknown as ChainRecord & Record<string, string>;
const HOME = `https://${decl.homeHost}`;
const say = (m: string) => console.log(m);
const would = (m: string) => console.log(`${WRITE ? '→' : '· would'} ${m}`);
say(`${ESTATE} (${HOME}, eip155:${R.chainId}) — demo steward provisioning${WRITE ? '' : '  [DRY RUN: nothing is signed, written or deployed]'}`);

type Persona = { handle: string; sa: string; systemRole?: boolean };
async function roster(): Promise<Persona[]> {
  const r = await fetch(`${HOME}/connect/demo-personas`);
  const b = (await r.json().catch(() => ({}))) as { personas?: Persona[]; error?: string };
  if (!r.ok || !Array.isArray(b.personas)) fail(`${HOME} lists no demo people (${r.status} ${b.error ?? ''}) — is the Home deployed with DEMO_PERSONAS_ENABLED?`);
  return b.personas!;
}
const demoPeople = (extra: string[]) => execFileSync('npx', ['tsx', 'scripts/estate-oneclick/demo-people.mts', '--estate', ESTATE, '--project', PROJECT, '--steward-only', ...extra], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

// ── 2. the steward persona ────────────────────────────────────────────────────────────────────────────────────────────
const people = await roster();
let steward = people.find((p) => p.handle === 'steward')?.sa?.toLowerCase() as Address | undefined;
const declared = decl.runtimeSettings?.DEMO_APPROVAL_STEWARD?.toLowerCase();
let homeLagging = false;
if (!steward) {
  if (declared) { say(`· the declaration names the steward ${declared}, and ${HOME} does not list it yet — the Home has not been deployed with it`); steward = declared as Address; homeLagging = true; }
  else if (!WRITE) { would(`create the steward persona: deploy its Smart Agent on eip155:${R.chainId} (chain write, paid by FUNDER_PRIVATE_KEY) and write its key to ${PROJECT}'s DEMO_PERSONA_KEYS_STEWARD (Vercel secret)`); }
  else {
    for (const k of ['RPC_URL', 'FUNDER_PRIVATE_KEY', decl.homeProvider === 'cloudflare' ? 'CLOUDFLARE_API_TOKEN' : 'VERCEL_TOKEN']) if (!process.env[k]) fail(`${k} is required to create the steward persona`);
    const out = demoPeople([]);
    const sa = /demo steward:\s+(0x[0-9a-fA-F]{40})/.exec(out)?.[1];
    if (!sa) fail(`${PROJECT} already holds a DEMO_PERSONA_KEYS_STEWARD that ${HOME} does not list — deploy the Home, then run this again`);
    steward = sa!.toLowerCase() as Address;
    homeLagging = true;
    say(`✓ steward persona ${steward} (its key is in ${PROJECT}'s DEMO_PERSONA_KEYS_STEWARD)`);
  }
}

// ── 3. the declaration, the runtime var, the Home vars ───────────────────────────────────────────────────────────────
if (steward && declared !== steward) {
  const next = { ...decl, runtimeSettings: { ...(decl.runtimeSettings ?? {}), DEMO_APPROVAL_STEWARD: steward } } as EstateDeclaration;
  const findings = runtimeSettingFindings(next);
  if (findings.length) fail(`the declaration would not check green: ${JSON.stringify(findings)}`);
  would(`declare runtimeSettings.DEMO_APPROVAL_STEWARD = ${steward} in ${declFile}, write DEMO_APPROVAL_STEWARD + ESTATE_STAGE into [env.${ESTATE}.vars] of apps/agent-runtime/wrangler.toml, and ESTATE_STAGE + DEMO_APPROVAL_STEWARD on ${PROJECT} (Vercel, plain)`);
  if (WRITE) {
    writeFileSync(declFile, `${JSON.stringify(next, null, 2)}\n`);
    decl = next;
    const toml = join('apps', 'agent-runtime', 'wrangler.toml');
    const v = deriveVars(next);
    for (const k of ['DEMO_APPROVAL_STEWARD', 'ESTATE_STAGE'] as const) setWranglerVar(toml, ESTATE, k, v[k]!);
    for (const k of ['RPC_URL', 'FUNDER_PRIVATE_KEY', decl.homeProvider === 'cloudflare' ? 'CLOUDFLARE_API_TOKEN' : 'VERCEL_TOKEN']) if (!process.env[k]) fail(`${k} is required to write the Home's settings (demo-people.mts)`);
    demoPeople([]); // keeps the steward, writes the declaration's Home settings (deriveHomeEstateVars)
    homeLagging = true;
    say(`✓ declared; the runtime and the Home must be deployed with it`);
  }
}
// ── 4. the grants ────────────────────────────────────────────────────────────────────────────────────────────────────
const nowS = Math.floor(Date.now() / 1000);
const residents = (decl.residents?.length ? decl.residents : people.filter((p) => !p.systemRole).map((p) => p.handle)).filter((h) => h !== 'steward');
const shape = buildDemoStewardGrant({ her: ('0x' + '0'.repeat(39) + '1') as Address, steward: (steward ?? '0x' + '0'.repeat(40)) as Address, record: R, nowS, days: DAYS, salt: 0n });
const describeGrant = () => {
say(`\nThe grant each demo person (${residents.join(', ') || 'none listed'}) gives the steward (her → ${steward ?? '<the steward persona, once made>'}), unsigned until --write:`);
say(`  lifetime     ${DAYS} days (validUntil ${new Date(shape.validUntil * 1000).toISOString()}); renewed by re-running when under 7 days remain`);
say(`  caveats      timestamp [now-60s, +${DAYS}d] · value = 0 · allowedTargets = AgentRelationship ${shape.targets[0]}, AgentNameRegistry ${shape.targets[1]}`);
say(`  narrower?    no: the recogniser (OVERSIGHT_DELEGATION / chainStewardshipCheck) refuses any other caveat or fewer targets`);
say(`  still allows a usable ERC-7710 delegation: the steward may redeem it to call those two contracts AS HER (value 0) until it lapses;`);
say(`               it makes the steward a verified steward of her wherever stewardship is read; one hop, of an agent she chartered`);
say(`               once the steward's own record holds that charter's wire. On a development estate all of it is open to anyone via demo-signin as her.`);
};
describeGrant();
if (homeLagging || !steward) {
  say(`\nNext: deploy the Home (one merge deploys every Home) and the runtime (wrangler deploy --env ${ESTATE}), then run this same command again to record the grants.`);
  process.exit(0);
}

const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { _raw: t.slice(0, 250), _status: r.status }; } };
async function signIn(handle: string): Promise<{ session: string; sa: Address }> {
  const si = await j(await fetch(`${HOME}/connect/demo-signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, client_id: 'demo-web' }) }));
  const sa = String(si.agent ?? '').toLowerCase();
  if (!si.homeSession || !/^0x[0-9a-f]{40}$/.test(sa)) fail(`${handle} is not a demo person of ${HOME}: ${JSON.stringify(si).slice(0, 200)}`);
  return { session: String(si.homeSession), sa: sa as Address };
}
async function personaSign(session: string, digest: Hex): Promise<Hex> {
  const b = await j(await fetch(`${HOME}/connect/persona-sign`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` }, body: JSON.stringify({ digest }) }));
  if (!b.signature) fail(`persona-sign refused: ${JSON.stringify(b).slice(0, 200)}`);
  return b.signature as Hex;
}

const stewardSession = WRITE ? await signIn('steward') : null;
if (stewardSession && stewardSession.sa !== steward) fail(`the Home's "steward" persona is ${stewardSession.sa}, the declaration names ${steward} — they must be the same account`);

// ── 4a. THE STEWARD'S VAULT STORAGE — its link records are vault records, so without a vault-key binding every grant below
// fails closed `vault_key_unauthorized` (review F10). Done by the SAME code the Home's create ceremony and
// `provision-all-demo-planes.mts` use (`bind-vault-key.mts`: provision → the custodian-signed VaultKeyAuthorization → bind).
// Idempotent: an agent already bound is left alone.
const isBound = async (sa: string) => ((await j(await fetch(`${HOME}/mcp-bind/custody/vault-key/is-bound?owner=${sa}`))) as { bound?: boolean }).bound === true;
if (stewardSession) {
  if (await isBound(steward!)) say(`= steward ${steward}: vault storage already enabled`);
  else {
    say(`→ steward ${steward}: enabling vault storage (vault-key binding)`);
    try { execFileSync('npx', ['tsx', 'scripts/bind-vault-key.mts', 'steward', steward!], { encoding: 'utf8', stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, HOME_URL: HOME, NEXT_PUBLIC_CHAIN_ID: String(R.chainId), NEXT_PUBLIC_CONTRACTS_JSON: JSON.stringify(record) } }); }
    catch { fail(`could not enable the steward's vault storage on ${HOME} — grants cannot be recorded without it`); }
    if (!(await isBound(steward!))) fail(`the steward ${steward} is still not bound after bind-vault-key.mts`);
    say(`✓ steward vault storage enabled`);
  }
} else if (steward) {
  would(`check the steward's vault storage (${HOME}/mcp-bind/custody/vault-key/is-bound) and enable it with scripts/bind-vault-key.mts when absent — before any grant is recorded`);
  say(`  steward storage now: ${(await isBound(steward)) ? 'enabled' : 'NOT enabled'}`);
}
// The steward's current links (its own Home record), to keep a grant that still has time on it.
const held = new Map<string, number>();
if (stewardSession) {
  const links = await j(await fetch(`${HOME}/connect/related-orgs`, { headers: { authorization: `Bearer ${stewardSession.session}` } }));
  for (const o of (links.orgs ?? []) as Array<{ orgAgent?: string; stewardshipDelegation?: { caveats?: Array<{ enforcer: string; terms: Hex }> } | null }>) {
    const ts = o.stewardshipDelegation?.caveats?.find((c) => c.enforcer.toLowerCase() === R.timestampEnforcer.toLowerCase());
    if (o.orgAgent && ts) { try { held.set(o.orgAgent.toLowerCase(), Number(decodeTimestampTerms(ts.terms).validUntil)); } catch { /* unreadable: re-mint */ } }
  }
}
for (const handle of residents) {
  const sa = people.find((p) => p.handle === handle)?.sa?.toLowerCase();
  if (!WRITE) { would(`sign in as ${handle} (${sa ?? 'not on the roster'}), mint her → steward grant, sign it with HER key (persona-sign), and record it as the steward's link to her`); continue; }
  const her = await signIn(handle);
  if (her.sa === steward) fail(`${handle} and the steward are the same account — a steward is a distinct persona`);
  const until = held.get(her.sa);
  // The Home's list is a PROJECTION: a link can sit there with its vault write refused (the steward had no storage — review F10),
  // so a held grant is trusted only when asked for (`--keep-held`); by default every run records the grant again, which is a merge.
  if (KEEP_HELD && until && until - nowS > RENEW_WITHIN_S) { say(`= ${handle} ${her.sa}: grant held until ${new Date(until * 1000).toISOString()} — kept`); continue; }
  const { grant, digest } = buildDemoStewardGrant({ her: her.sa, steward: steward!, record: R, nowS, days: DAYS, salt: BigInt(toHex(crypto.getRandomValues(new Uint8Array(16)))) });
  grant.signature = await personaSign(her.session, digest); // HER key: her account validates it (ERC-1271), no transaction
  const r = await j(await fetch(`${HOME}/connect/related-orgs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${stewardSession!.session}` }, body: JSON.stringify({
    person: steward, orgAgent: her.sa, orgName: handle, purpose: 'demo-steward', requestedBy: 'provision-demo-steward',
    kind: 'person', parent: steward, relationship: 'steward', stewardshipDelegation: { ...grant, salt: grant.salt.toString() },
  }) }));
  const ok = r.ok === true || !!r.link || !!r.orgAgent;
  say(`${ok ? '✓' : '✗'} ${handle} ${her.sa} → steward: ${ok ? `granted for ${DAYS} days` : JSON.stringify(r).slice(0, 200)}`);
  if (!ok) process.exitCode = 1;
}
say(WRITE ? `\nDone. Smoke: npx tsx scripts/smoke-demo-steward.mts --estate ${ESTATE} --by <persona>` : `\nRun again with --write to do the above.`);
