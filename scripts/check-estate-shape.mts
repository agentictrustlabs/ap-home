// GATE — EVERY ESTATE IS THE SAME SHAPE (spec 441 D8, wave W1).
//
// Reads each `estates/*.estate.json`, derives what that estate's deployment should be, and diffs it against what is
// actually deployed: vars from the wrangler.toml the deploy reads, secrets by NAME from `wrangler secret list`, and
// the KMS callers from the CVM when asked. Drift is a FAILURE, because the only reason spec 441 exists is that
// nothing was measuring — the federation record spent a day describing a configuration neither estate had.
//
// W1 is deliberately read-only. It changes nothing and is expected to be RED on first run; what it prints is the
// convergence list of spec 441 §5.
//
//   pnpm check:estate-shape                 # vars + secrets, both estates
//   pnpm check:estate-shape -- --no-secrets # vars only (no wrangler auth needed)
//   pnpm check:estate-shape -- --kms        # also read the callers off the CVM (needs az)
//   pnpm check:estate-shape -- <id> --home https://www.example.me   # also compare THAT deployed Home's demo settings
import { execFileSync } from 'node:child_process';
import {
  evidencePlaintextForbidden, FORBIDDEN_SECRETS, POSTURE, demoSettingFindings, runtimeSettingFindings, REQUIRED_KEY_IDS, REQUIRED_SECRETS,
  deploymentRecord, deriveVars, isTownBaseline, textBindingFinding, rawWranglerVars, readDeclarations, sameList, townVarsFromDeployment, wranglerVars,
  deployedHomeSettingFindings, vaultSettingFindings, deriveVaultVars, deriveVaultStage, VAULT_DECLARED_SETTINGS,
  auditArchiveFindings, deriveAuditRetentionVar, wranglerR2Bucket, AUDIT_ARCHIVE_BINDING,
  runtimeAuditArchiveFindings, wranglerEnvHas, RUNTIME_AUDIT_CHAIN_BINDING, RUNTIME_AUDIT_RETENTION_CRON,
  aimsDeclarationFindings, releaseBindingFindings, wranglerServices,
} from './estate-shape.mts';

const argv = process.argv.slice(2);
const WANT_SECRETS = !argv.includes('--no-secrets');
const WANT_KMS = argv.includes('--kms');
const HOME_URL = ((i) => (i >= 0 ? argv[i + 1] : undefined))(argv.indexOf('--home'));
const only = argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--home');

type Finding = { estate: string; kind: string; what: string; detail: string };
const findings: Finding[] = [];
const add = (estate: string, kind: string, what: string, detail: string) => findings.push({ estate, kind, what, detail });

const RUNTIME_TOML = 'apps/agent-runtime/wrangler.toml';
const VAULT_TOML = 'apps/vault/wrangler.toml';

const decls = readDeclarations().filter((d) => !only || d.id === only);
if (!decls.length) { console.error(`no estate declaration${only ? ` for ${only}` : 's'} in estates/`); process.exit(2); }
console.log(`spec 441 — ${decls.length} estate(s) declared: ${decls.map((d) => d.id).join(', ')}\n`);

// ── the town's baseline: two estates of one town must agree ───────────────────────────────────────────
// Estates are compared by the DEPLOYMENT they declare, not by the chain alone: a chain whose contracts were replaced in
// place carries two account cores while its estates move one at a time (Ring 0 spec 447).
const byTown = new Map<string, string[]>();
for (const d of decls) { const on = d.deployment ? `${d.town}/${d.deployment}` : d.town; byTown.set(on, [...(byTown.get(on) ?? []), d.id]); }
for (const [town, ids] of byTown) {
  if (ids.length < 2) continue;
  const envs = ids.map((id) => ({ id, vars: wranglerVars(RUNTIME_TOML, id) }));
  // A key an estate DECLARED as an extra is that estate's product choice, never the town's, so it is not
  // compared here even when its name looks baseline-shaped.
  const declaredExtras = new Set(decls.flatMap((x) => Object.keys(x.extras ?? {})));
  const keys = [...new Set(envs.flatMap((e) => Object.keys(e.vars)))].filter((k) => isTownBaseline(k) && !declaredExtras.has(k));
  for (const k of keys) {
    const vals = envs.map((e) => e.vars[k]);
    if (new Set(vals).size > 1) {
      add(town, 'town-baseline', k, envs.map((e, i) => `${e.id}=${vals[i] ?? '<unset>'}`).join(' · '));
    }
  }
  console.log(`✓ town ${town}: ${keys.length} baseline var(s) compared across ${ids.join(', ')}`);
}

// ── per estate ────────────────────────────────────────────────────────────────────────────────────────
for (const d of decls) {
  // The demo settings are the declaration's own (spec 448 §D): read before anything deployed, so an estate that is
  // not deployed yet still fails for declaring demo people on production.
  for (const f of demoSettingFindings(d)) add(d.id, 'demo-settings', f.what, f.detail);
  for (const f of runtimeSettingFindings(d)) add(d.id, 'runtime-settings', f.what, f.detail);
  // spec 450 §10 — the AIMS section: the registry agent (required on production) and declared absences only.
  for (const f of aimsDeclarationFindings(d)) add(d.id, 'aims', f.what, f.detail);
  for (const f of releaseBindingFindings(d)) add(d.id, 'release-bindings', f.what, f.detail);
  if (!d.agents?.registry && d.stage !== 'production') console.warn(`! ${d.id}: declares no agents.registry — no AIMS conformance statement can be generated for it (a development estate may; a production one may not)`);
  // A declaration is not a deployment: with --home, the deployed Home's own report of the two settings is compared too.
  if (HOME_URL) {
    if (decls.length !== 1) { console.error('--home compares ONE estate: name it (pnpm check:estate-shape -- <id> --home <url>)'); process.exit(2); }
    const r = await fetch(`${HOME_URL.replace(/\/$/, '')}/connect/demo-personas`).catch((e: unknown) => ({ ok: false, status: 0, json: async () => ({ error: String(e) }) }) as unknown as Response);
    const body = (await r.json().catch(() => ({}))) as { settings?: Record<string, string> };
    for (const f of deployedHomeSettingFindings(d, body.settings, HOME_URL)) add(d.id, 'demo-settings', f.what, f.detail);
    if (body.settings) console.log(`✓ ${d.id}: deployed Home ${HOME_URL} reports ${JSON.stringify(body.settings)}`);
  }
  const runtime = wranglerVars(RUNTIME_TOML, d.id);
  const vault = wranglerVars(VAULT_TOML, d.id);
  if (!Object.keys(runtime).length) { add(d.id, 'not-deployed', `[env.${d.id}.vars]`, `absent from ${RUNTIME_TOML}`); continue; }

  const forbiddenEvidence = [...new Set([...Object.keys(runtime), ...Object.keys(vault), ...Object.keys(d.extras ?? {})])]
    .filter(evidencePlaintextForbidden);
  if (forbiddenEvidence.length) {
    for (const k of forbiddenEvidence) add(d.id, 'FORBIDDEN-SECRET', k, 'use the external credential authority and its secret binding');
    continue; // Never print the value in a drift diagnostic.
  }

  // derived — the shape computed it; the deployment must match
  for (const [k, want] of Object.entries(deriveVars(d))) {
    const got = runtime[k];
    const isList = k === 'ALLOWED_ORIGINS' || k === 'A2A_PUBLIC_BASE_DOMAIN';
    const ok = got !== undefined && (isList ? sameList(got, want) : got === want);
    if (ok) continue;
    if (isList && got !== undefined) {
      // A list mismatch printed as two 300-character strings is unreadable, and unreadable output is how drift
      // survives a gate. Print only what each side has that the other does not.
      const set = (v: string) => new Set(v.split(',').map((x) => x.trim()).filter(Boolean));
      const [w, g] = [set(want), set(got)];
      const missing = [...w].filter((x) => !g.has(x));
      const extra = [...g].filter((x) => !w.has(x));
      add(d.id, 'derived', k, [missing.length ? `deployment is MISSING ${missing.join(' ')}` : '', extra.length ? `deployment has UNDECLARED ${extra.join(' ')}` : ''].filter(Boolean).join(' · '));
    } else {
      add(d.id, 'derived', k, `want ${want.slice(0, 90)}${want.length > 90 ? '…' : ''} · got ${got ?? '<unset>'}`);
    }
  }

  // the chain record — CHAIN_ID, CONTRACTS_GENERATION and every contract address are the deployment record's, never a
  // number somebody remembered (one-click trap 10: generation 1 declared on a generation-3 chain fails every redemption
  // with `BadArgsLength`). A pin that does not carry the chain's record yet is SAID, not passed.
  const { file, record } = deploymentRecord(d);
  if (!record) {
    console.warn(`! ${d.id}: ${file} is missing from the deployment records — CHAIN_ID ${runtime.CHAIN_ID ?? '<unset>'} / CONTRACTS_GENERATION ${runtime.CONTRACTS_GENERATION ?? '<unset>'} are UNVERIFIED (supply the verified town record)`);
  } else {
    const { vars: fromRecord } = townVarsFromDeployment(record);
    for (const k of ['CHAIN_ID', 'CONTRACTS_GENERATION'] as const) {
      if (runtime[k] !== fromRecord[k]) add(d.id, 'chain-record', k, `record says ${fromRecord[k]} · deployed ${runtime[k] ?? '<unset>'} (${file})`);
    }
    for (const [k, want] of Object.entries(fromRecord)) {
      if (k === 'CHAIN_ID' || k === 'CONTRACTS_GENERATION' || k === 'PERMISSIONLESS_SUBREGISTRIES' || k === 'PRICED_SUBREGISTRIES') continue;
      const got = runtime[k];
      if (got !== undefined && got.toLowerCase() !== want.toLowerCase()) add(d.id, 'chain-record', k, `record says ${want} · deployed ${got} (${file})`);
    }
    // THE VAULT READS THE SAME RECORD (spec 447 §3.5). It verifies every delegation and every vault-key authorization
    // against DELEGATION_MANAGER — the EIP-712 domain the Home signed under. A vault on another manager than the record
    // the Home bundles answers every bind and read with a bare 401 (the July 2026 incident). Every contract address the
    // vault declares must be the record's, and it must declare the manager.
    if (!vault.DELEGATION_MANAGER) add(d.id, 'vault', 'DELEGATION_MANAGER', `absent — the vault cannot verify a delegation (record says ${fromRecord.DELEGATION_MANAGER})`);
    for (const [k, want] of Object.entries(fromRecord)) {
      if (k === 'CHAIN_ID' || k === 'CONTRACTS_GENERATION' || k === 'PERMISSIONLESS_SUBREGISTRIES' || k === 'PRICED_SUBREGISTRIES') continue;
      const got = vault[k];
      if (got !== undefined && got.toLowerCase() !== want.toLowerCase()) add(d.id, 'vault', k, `record says ${want} · vault declares ${got} (${file})`);
    }
    if (vault.CHAIN_ID !== undefined && vault.CHAIN_ID !== fromRecord.CHAIN_ID) add(d.id, 'vault', 'CHAIN_ID', `record says ${fromRecord.CHAIN_ID} · vault declares ${vault.CHAIN_ID} (${file})`);
  }

  // vault settings — the declaration's (spec 448): a production estate never allows pre-reset vault-key bindings, and the
  // vault's wrangler.toml carries exactly what is declared (an undeclared allowance in the vault is drift, not a choice).
  for (const f of vaultSettingFindings(d, record ? townVarsFromDeployment(record).vars.DELEGATION_MANAGER : undefined)) add(d.id, 'vault-settings', f.what, f.detail);
  const wantVault = deriveVaultVars(d);
  for (const k of VAULT_DECLARED_SETTINGS) {
    if ((vault[k] ?? undefined) !== wantVault[k]) add(d.id, 'vault-settings', k, `declared ${wantVault[k] ?? '<absent>'} · vault has ${vault[k] ?? '<absent>'} (${VAULT_TOML})`);
  }
  // audit retention (2026-12-03) — the declaration names the vault's archive bucket; the vault's wrangler.toml binds exactly
  // that bucket (an undeclared bucket, or a different one, is drift), and a production estate must declare one.
  for (const f of auditArchiveFindings(d)) add(d.id, 'audit-archive', f.what, f.detail);
  {
    const wantBucket = d.auditArchive?.bucket;
    const gotBucket = wranglerR2Bucket(VAULT_TOML, d.id, AUDIT_ARCHIVE_BINDING);
    if (wantBucket !== gotBucket) add(d.id, 'audit-archive', AUDIT_ARCHIVE_BINDING, `declared ${wantBucket ?? '<none>'} · vault binds ${gotBucket ?? '<none>'} (${VAULT_TOML})`);
    if (!wantBucket && d.stage !== 'production') console.warn(`! ${d.id}: declares no auditArchive — its vault will NOT prune audit_events (a development estate may; a production one may not)`);
    const wantDays = deriveAuditRetentionVar(d).AUDIT_RETENTION_DAYS;
    if ((vault.AUDIT_RETENTION_DAYS ?? undefined) !== wantDays) add(d.id, 'audit-archive', 'AUDIT_RETENTION_DAYS', `declared ${wantDays ?? '<default>'} · vault has ${vault.AUDIT_RETENTION_DAYS ?? '<absent>'} (${VAULT_TOML})`);
  }
  // aims-w2 H10 — the runtime's REQUIRED audit store and its retention: the declaration names the runtime's own archive
  // bucket; the runtime's wrangler.toml binds exactly that bucket, binds the chain writer, runs the retention cron, and
  // carries no AUDIT_RETENTION_DAYS (it is at the text-binding limit; the window is the shared default).
  for (const f of runtimeAuditArchiveFindings(d)) add(d.id, 'runtime-audit', f.what, f.detail);
  {
    const want = d.runtimeAuditArchive?.bucket;
    const got = wranglerR2Bucket(RUNTIME_TOML, d.id, AUDIT_ARCHIVE_BINDING);
    if (want !== got) add(d.id, 'runtime-audit', AUDIT_ARCHIVE_BINDING, `declared ${want ?? '<none>'} · runtime binds ${got ?? '<none>'} (${RUNTIME_TOML})`);
    if (!want && d.stage !== 'production') console.warn(`! ${d.id}: declares no runtimeAuditArchive — its runtime will NOT prune its audit_events`);
    const has = wranglerEnvHas(RUNTIME_TOML, d.id);
    if (!has.durableObject(RUNTIME_AUDIT_CHAIN_BINDING)) add(d.id, 'runtime-audit', RUNTIME_AUDIT_CHAIN_BINDING, `the runtime binds no audit chain writer — every act would be refused (${RUNTIME_TOML})`);
    if (want && !has.cron(RUNTIME_AUDIT_RETENTION_CRON)) add(d.id, 'runtime-audit', 'triggers', `no "${RUNTIME_AUDIT_RETENTION_CRON}" cron — the runtime archive is declared but retention never runs (${RUNTIME_TOML})`);
    if (runtime.AUDIT_RETENTION_DAYS !== undefined) add(d.id, 'runtime-audit', 'AUDIT_RETENTION_DAYS', `the runtime takes no AUDIT_RETENTION_DAYS (text-binding limit) — remove it (${RUNTIME_TOML})`);
  }
  // w2 defect 1 — the vault reads its own stage (a pre-reset account is served only by a development vault).
  const wantStage = deriveVaultStage(d).ESTATE_STAGE;
  if (vault.ESTATE_STAGE !== wantStage) add(d.id, 'vault-settings', 'ESTATE_STAGE', `declared ${wantStage} · vault has ${vault.ESTATE_STAGE ?? '<absent>'} (${VAULT_TOML})`);

  // posture — identical on every estate, and each one a security claim
  for (const [k, { value: shared, perEstate, why }] of Object.entries(POSTURE)) {
    const value = perEstate?.[d.id] ?? shared;
    if (runtime[k] !== value) add(d.id, 'posture', k, `want ${value} · got ${runtime[k] ?? '<unset>'} — ${why}`);
  }
  for (const k of REQUIRED_KEY_IDS) {
    if (!runtime[k]) add(d.id, 'posture', k, 'absent — the estate holds no pointer to this key, so something local is signing (441 D3)');
  }
  // the vault needs the same two AKCS declarations
  for (const k of ['AKCS_TENANT_ID', 'AKCS_ACCEPTED_PROTECTION_LEVELS'] as const) {
    const want = k === 'AKCS_TENANT_ID' ? (d.kmsTenant ?? d.id) : POSTURE.AKCS_ACCEPTED_PROTECTION_LEVELS.value;
    if (vault[k] !== want) add(d.id, 'vault', k, `want ${want} · got ${vault[k] ?? '<unset>'}`);
  }

  // extras — real, kept, and declared. An undeclared extra is a setting nobody classified.
  // release bindings: what an approved credential release bound, declared. The runtime's block carries exactly them.
  const releaseVars = d.releaseBindings?.runtime?.vars ?? {};
  for (const [k, want] of Object.entries(releaseVars)) {
    if (runtime[k] !== want) add(d.id, 'release-bindings', k, `declared (${String(want).length} characters) · the runtime's block has ${runtime[k] === undefined ? '<unset>' : `another value (${runtime[k]!.length} characters)`} — run the builder with --only release-bindings`);
  }
  {
    const bound = wranglerServices(RUNTIME_TOML, d.id);
    for (const [k, want] of Object.entries(d.releaseBindings?.runtime?.services ?? {})) {
      if (bound[k] !== want) add(d.id, 'release-bindings', k, `declared → ${want} · the runtime's block binds ${bound[k] ?? '<nothing>'} — run the builder with --only release-bindings`);
    }
  }
  // An estate that declares an issuer carries the runtime sender's pins (public; written by the issuer-host step).
  // Without a declared issuer the same row is a setting nobody classified.
  const issuerVars = (d as { issuer?: unknown }).issuer ? ['ISSUER_SENDER', 'ESTATE_NAME'] : [];
  if (issuerVars.length && vault.ESTATE_ISSUER_HOST) {
    const name = runtime.ESTATE_NAME ?? d.id;
    let approvedName: unknown;
    try { approvedName = JSON.parse(vault.ESTATE_ISSUER_HOST).estateName; } catch { /* report drift without printing the pins */ }
    if (!name || name.trim() !== name || name !== approvedName)
      add(d.id, 'derived', 'ESTATE_NAME', 'the runtime and vault would build different membership badges. Check the issuer-host configuration');
  }
  if (issuerVars.length && !runtime.ISSUER_SENDER) add(d.id, 'derived', 'ISSUER_SENDER', 'the estate declares an issuer and the runtime has no sender pins: run the builder with --only issuer-host');
  const known = new Set([...Object.keys(deriveVars(d)), ...Object.keys(POSTURE), ...REQUIRED_KEY_IDS, ...Object.keys(d.extras ?? {}), ...Object.keys(releaseVars), ...issuerVars]);
  for (const k of Object.keys(runtime)) {
    if (known.has(k) || isTownBaseline(k)) continue;
    add(d.id, 'unclassified', k, `= ${String(runtime[k]).slice(0, 60)} — neither derived, posture, nor a declared extra (441 D2)`);
  }
  for (const [k, want] of Object.entries(d.extras ?? {})) {
    if (runtime[k] !== want) add(d.id, 'extra', k, `declared ${String(want).slice(0, 60)} · deployed ${runtime[k] ?? '<unset>'}`);
  }

  console.log(`✓ ${d.id}: ${Object.keys(runtime).length} runtime var(s) + ${Object.keys(vault).length} vault var(s) read`);

  // secrets — by NAME only; a value is never read, printed or compared
  let secretNames: string[] | null = null;
  if (WANT_SECRETS) {
    let names: string[] | null = null;
    try {
      const out = execFileSync('npx', ['wrangler', 'secret', 'list', '--env', d.id], { cwd: 'apps/agent-runtime', encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      names = (JSON.parse(out) as { name: string }[]).map((x) => x.name);
    } catch {
      // NOT a silent fallback (ADR-0013): a check that could not run says so and fails, rather than passing quietly.
      add(d.id, 'secrets-unreadable', 'wrangler secret list', 'could not be read — this says nothing about the estate; re-run with wrangler auth, or --no-secrets to skip deliberately');
    }
    secretNames = names;
    if (names) {
      for (const [k, why] of Object.entries(FORBIDDEN_SECRETS)) {
        if (names.includes(k)) add(d.id, 'FORBIDDEN-SECRET', k, `present — ${why} (441 D3)`);
      }
      for (const k of REQUIRED_SECRETS) if (!names.includes(k)) add(d.id, 'secret-missing', k, 'every estate holds this one');
      console.log(`  ${names.length} secret(s) present by name`);
    }
  }
  // Cloudflare's 128 text bindings, vars and secrets together — counted exactly when the secrets were read.
  {
    const vars = Object.keys(rawWranglerVars(RUNTIME_TOML, d.id)).length, secrets = secretNames?.length ?? REQUIRED_SECRETS.length;
    const f = textBindingFinding(vars, secrets, !!secretNames);
    if (!f) console.log(`  text bindings: ${vars} var(s) + ${secrets} secret(s)${secretNames ? '' : ' (required only)'} = ${vars + secrets} of 128`);
    else if (f.level === 'warn') console.warn(`! ${d.id}: text bindings WARN — ${f.detail}`);
    else add(d.id, 'text-bindings', f.what, f.detail);
  }
}

// ── the KMS callers, when asked ───────────────────────────────────────────────────────────────────────
if (WANT_KMS) {
  // REDUCE ON THE VM, AND REDUCE HARD. `az vm run-command invoke` truncates its message from the FRONT, so even a
  // trimmed copy of the operator's status loses its opening brace and parses as garbage. The VM emits one short
  // line per tenant — the two things this gate judges, already judged.
  // ONE LINE, chr(10) NOT "\n": the script is handed to bash inside double quotes, where a literal backslash-n
  // reaches python as two characters and the reduction dies silently several layers away.
  const PY = 'import json,sys;d=json.load(sys.stdin);D={"key-rotate","key-disable","key-schedule-destruction"};'
    + 'A=lambda t:[c for c in t["callers"] if c["status"]=="ACTIVE"];'
    + 'print(chr(10).join("|".join([t["tenantId"],str(len(A(t))),str(len(t["callers"])),'
    + '",".join(c["subject"] for c in A(t) if "*" in c["operations"]),'
    + '",".join(c["subject"] for c in A(t) if D&set(c["operations"]))]) for t in d["tenants"]))';
  const SCRIPT = `set -a; . /etc/akcs/env 2>/dev/null; set +a\nakcs operator --config /etc/akcs/config.toml status 2>/dev/null | python3 -c ${JSON.stringify(PY)}`;
  let rows: string[] | null = null;
  try {
    const out = execFileSync('az', ['vm', 'run-command', 'invoke', '-g', 'RG-AKCS-PILOT-WESTUS', '-n', 'vm-akcs-pilot-0',
      '--command-id', 'RunShellScript', '--scripts', SCRIPT, '--query', 'value[0].message', '-o', 'tsv'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 24 });
    rows = out.split('\n').map((l) => l.trim()).filter((l) => /^[a-z0-9-]+\|\d+\|\d+\|/.test(l));
    if (!rows.length) throw new Error(`no tenant line in the operator's reply: ${out.trim().slice(-140)}`);
  } catch (e) {
    rows = null; // a half-assigned list is not a read (ADR-0013): the check says it could not run
    const err = (e as { stderr?: string }).stderr?.trim().split('\n')[0] ?? String(e).split('\n')[0];
    add('—', 'kms-unreadable', 'akcs operator status', `${err.slice(0, 160)} — needs az logged in as the operator`);
  }
  if (rows) {
    const byTenant = new Map(rows.map((l) => { const [t, act, all, wild, dest] = l.split('|'); return [t, { act, all, wild, dest }] as const; }));
    for (const d of decls) {
      const tenant = d.kmsTenant ?? d.id;
      const r = byTenant.get(tenant);
      if (!r) { add(d.id, 'kms', 'tenant', `no tenant ${tenant} on the operator`); continue; }
      if (r.wild) add(d.id, 'kms', 'wildcard caller', `${r.wild} holds operations ["*"] — one credential for everything the tenant can do`);
      if (r.dest) add(d.id, 'kms', 'destructive grant', `${r.dest} can rotate, disable or destroy a key (441 §4: no estate profile carries those)`);
      console.log(`✓ ${d.id}: tenant ${tenant}, ${r.act} active caller(s) of ${r.all}`);
    }
  }
}

// ── verdict ───────────────────────────────────────────────────────────────────────────────────────────
if (!findings.length) {
  console.log(`\nESTATE SHAPE GREEN · ${decls.length} estate(s), one shape`);
  process.exit(0);
}
console.log(`\n${findings.length} drift(s) — spec 441 §5 is this list:\n`);
const order = ['FORBIDDEN-SECRET', 'text-bindings', 'release-bindings', 'demo-settings', 'vault-settings', 'audit-archive', 'chain-record', 'posture', 'vault', 'derived', 'town-baseline', 'secret-missing', 'unclassified', 'extra'];
for (const f of [...findings].sort((a, b) => (order.indexOf(a.kind) + 99 * +(order.indexOf(a.kind) < 0)) - (order.indexOf(b.kind) + 99 * +(order.indexOf(b.kind) < 0)))) {
  console.log(`✗ [${f.estate}] ${f.kind} ${f.what}\n    ${f.detail}`);
}
console.log(`\nESTATE SHAPE RED · ${findings.length} drift(s) across ${decls.length} estate(s)`);
process.exit(1);
