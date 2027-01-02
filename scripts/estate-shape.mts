// THE ESTATE'S SHAPE — spec 441. One estate, one configuration, stamped a hundred times.
//
// Spec 436 says what an estate IS. Nothing said what an estate is CONFIGURED like, so the two we run drifted apart
// by accident: 30 of 86 runtime vars differed, one estate kept two raw private keys in Worker secrets and the other
// did not, and the one holding keys in the KMS was the one not declaring which protection levels it accepts back.
// This module is the answer to "what should this estate's deployment look like", and it is the ONLY place the
// derived settings exist. `check-estate-shape.mts` compares it to what is deployed.
//
// Every estate setting is exactly one of three kinds (441 D2). A setting that is none of them is a bug in the spec:
//
//   input    — what a human says. FIVE, and the builder asks for nothing else.
//   derived  — computed here from the inputs. Never typed twice, never edited in wrangler.toml.
//   extra    — product or town. Declared per estate under `extras`, absent by default, never required.
//
// plus TOWN_BASELINE: the settings that belong to the TOWN an estate stands in (its chain's contracts, its shared
// services, the harness defaults it runs). Identical across every estate of the same town, which is why a
// difference between two estates of one town is drift rather than a choice.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseHarnessSettings } from '../apps/agent-runtime/src/harness-settings.ts';

/** The Vercel project of an estate's Home: the declaration's `homeProject`, else the label of a `*.vercel.app` homeHost,
 *  else `<id>-home` (the builder's naming). A script's own default is never the answer. */
export const homeProjectOf = (d: Pick<EstateDeclaration, 'id' | 'homeHost' | 'homeProject'>): string =>
  d.homeProject ?? (d.homeHost.endsWith('.vercel.app') ? d.homeHost.slice(0, -'.vercel.app'.length) : `${d.id}-home`);

export type EstateDeclaration = {
  id: string;
  homeHost: string;
  homeProvider?: 'cloudflare' | 'vercel';
  /** The Vercel project that serves the Home, when it is not `<id>-home` (impact-agent's is `imb-home`). Scripts that write
   *  the Home's settings take the project from here (`homeProjectOf`), never from a guess. */
  homeProject?: string;
  zone: string;
  /** Publish only the three named infrastructure accounts under this estate's canonical zone (spec 450 §5.1). */
  publishWorkloadIdentities?: boolean;
  town: string;
  /** The chain's deployment record in the pinned `@agenticprimitives/contracts` (`deployments-<deployment>.json`) when it is
   *  not named like the town (hopenet's chain is `hopechain`). The record is where CHAIN_ID, CONTRACTS_GENERATION and every
   *  contract address come from — a generation somebody remembered cost a day of `BadArgsLength` (one-click trap 10). */
  deployment?: string;
  kmsTenant?: string;
  /** The caller subjects this estate actually holds; the builder's convention is `<id>-vault` / `<id>-runtime`. */
  callerSubjects?: { vault?: string; runtime?: string };
  /** DEMO personas whose keys this Home holds — never a roster of residents. */
  residents?: string[];
  altZones?: string[];
  extraOrigins?: string[];
  /** OUTPUTS of the build. `registry` (spec 450 §10, aims-w2 D5): the estate's REGISTRY AGENT — the Smart Agent its AIMS
   *  conformance statement is about and signed by (`estate`: `eip155:<chainId>:<registry>`). Required on a production
   *  estate; an estate without one gets no statement at all (`scripts/aims-statement.mts` refuses), never one about
   *  another agent. */
  agents?: { harness?: string; interactions?: string; estate?: string; registry?: string };
  /** OUTPUT of the build's `issuer` step (spec 461 §8.2): the estate's issuer — its agent, its anchored facet
   *  documents and their anchors (`ap.estate-issuer.v1`, apps/shared/src/estate-issuer.ts). Public data only: the keys
   *  stay in the key vault. The runtime serves the issuer's DID document and status lists from the derived `ISSUER`. */
  issuer?: { type: 'ap.estate-issuer.v1'; statusMode: 'bootstrap' | 'vault'; agent: string; chainId: number; attestationRegistry: string; facets: unknown[] };
  /** Public revision pin and digest of the estate-specific private publisher installation. */
  issuerPublication?: {
    service:string; installation:string;
    revision:{keyId:string; akcsKeyId:string; publicKeyJwk:{kty:'EC';crv:'P-256';x:string;y:string}};
  };
  /** Spec 450 §2 / §10 — what this estate DECLARES for its AIMS conformance statement. Only absences: an input whose
   *  producer does not exist yet is declared `{ available: false, reason }` here (the generator lets the estate
   *  declaration declare an absence and NEVER a clearing value — an absence holds its condition's blocker). */
  aims?: { absent?: Partial<Record<AimsAbsentInput, string>> };
  extras?: Record<string, string>;
  /** The name people see in the Home and in its mail (sign-in codes, invitations), when it is not the estate's own
   *  name. The estate's registered name does not change. */
  brandName?: string;
  /** What the Home calls the people this estate serves ("Sign in as you in the …"), and its one-line tagline. */
  brandCommunity?: string;
  brandTagline?: string;
  /** Studio workspaces registered as clients of this estate's Home: each one's name and its public delegate address.
   *  The Home's build is handed them as NEXT_PUBLIC_AP_WORKSPACES (apps/home/src/whitelabel/studio-workspaces.ts). */
  /** `personRecords`: record types of the workspace's `domain` it keeps in each PERSON's own vault, under a grant the
   *  person gives at sign-in. `personPages`: this workspace's people have a public page at `<label>.<homeHost>`; one
   *  workspace at most (the Home's build is handed its client id as NEXT_PUBLIC_PERSON_PAGES_CLIENT). `profileName`:
   *  the workspace is told the name the person goes by at sign-in, and the sign-in sheet says so. */
  workspaces?: { name: string; delegate: string; site?: string; domain?: string; personRecords?: string[]; personPages?: boolean; profileName?: boolean }[];
  /** Where each Worker answers when the estate has NO zone of its own (the one-click estate, on workers.dev hosts):
   *  there is no `mcp.<zone>` or `edge.<zone>` to derive, so the builder records the four hosts it deployed to. */
  hosts?: { runtime: string; vault: string; edge: string; homeMcp: string };
  /** What this estate is FOR (spec 448 §D). `development` estates carry demo people; a `production` estate holds
   *  real people and never runs a demo persona route. Required: an estate that does not say is not checked green. */
  stage?: EstateStage;
  /** The Home settings the declaration decides (spec 448 §D) — the builder writes them to the Home, never a hand. */
  homeSettings?: Partial<Record<DemoSetting, string>>;
  /** Runtime settings the declaration decides (spec 448 CR-5): derived into `[env.<id>.vars]` by `deriveVars`, so the
   *  builder writes them and the next `wrangler deploy` keeps them; `check:estate-shape` compares the deployment. */
  runtimeSettings?: Partial<Record<RuntimeDeclaredSetting, string>>;
  /** Vault settings the declaration decides: derived into the VAULT's `[env.<id>.vars]` by `deriveVaultVars`;
   *  `check:estate-shape` compares the vault's wrangler.toml and fails a production estate that allows legacy bindings. */
  vaultSettings?: Partial<Record<VaultDeclaredSetting, string>>;
  /** Where this estate's vault archives `audit_events` before pruning it (2026-12-03: faithnet's vault D1 hit the 10 GB cap
   *  on 9.6M append-only audit rows). `bucket` is an R2 bucket created with a lock rule on prefix `audit_events/`; the vault's
   *  hourly cron archives rows older than `retentionDays` (default 30, minimum 7) to it, verifies them by reading them back,
   *  and only then deletes them. An estate with no bucket does not prune at all; a PRODUCTION estate must declare one. */
  auditArchive?: { bucket: string; retentionDays?: number };
  /** Where this estate's AGENT RUNTIME archives its own `audit_events` (aims-w2 H10: the runtime's authority events are
   *  REQUIRED and hash-chained, in its `OPS` D1). A bucket of its own — never the vault's — created with a lock rule on
   *  prefix `audit_events/`; the runtime's hourly cron (:17) archives rows older than 30 days, verifies them by reading them
   *  back AND as one stretch of the chain, and only then deletes them. No `retentionDays`: the runtime Worker is at the
   *  text-binding limit and takes no `AUDIT_RETENTION_DAYS` (the shared default, 30, applies). */
  runtimeAuditArchive?: { bucket: string };
  /** Spec 460 — what the estate pays for its people, on a town that joined the federation coin. The one-click build's
   *  `federation` step reads it (scripts/estate-oneclick/federation.mts); absent, the estate pays nothing: a daily cap
   *  of 1000 APrim on first configuration, the allowance left at 0, no rules. Amounts are whole APrim; `rules` are the
   *  Home's estate-services rules ({ id, badge, limit, kinds }). Absent amounts are left as they are on chain. */
  estateServices?: { dailyCap?: string; limit?: string; rules?: unknown[] };
  /** What an approved credential release bound on this estate's Workers, declared so every builder deploy carries it
   *  (`releaseBindingFindings`). The builder writes it into the estate's own settings (`--only release-bindings`, and the
   *  Home's generated config); `check:estate-shape` holds the settings to it. Public values and Worker names only. */
  releaseBindings?: ReleaseBindings;
};

/**
 * RELEASE BINDINGS. A credential release (Email Verified, Name Registered, Estate Member) binds private Workers and
 * public pins on an estate's runtime and Home. `env-blocks.mts` never copies them from a sibling estate, so before this
 * declaration they existed only on the live Workers, and a plain `wrangler deploy` of the estate's block removed them
 * (ap1-estate, 2026-12-25: ten runtime bindings and one Home variable). Declared here, they are the estate's own:
 *   runtime.vars       plain variables of `[env.<id>.vars]`
 *   runtime.services   `[[env.<id>.services]]` bindings, binding name to Worker name (no entrypoint)
 *   home.vars          plain variables of the Cloudflare Home's generated config
 *   home.services      private Workers for that Home (default export only)
 * The names are a closed list: this is not a second `extras`.
 */
export type ReleaseBindings = { runtime?: { vars?: Record<string, string>; services?: Record<string, string> }; home?: { vars?: Record<string, string>; services?: Record<string, string> } };
export const RELEASE_RUNTIME_VAR = /^FEDERATED_(HOME_ORIGIN|PROTECTED_NAMING|CREDENTIALS_PROFILE(?:_\d+)?)$/;
export const RELEASE_RUNTIME_SERVICE = /^(FEDERATED_(HOLDER|ISSUERS|RECEIPTS|TRUST|SPONSOR|NAME_HOLDER|NAME_ISSUERS)|HOLDER_HOME_AUTH)$/;
export const RELEASE_HOME_VAR = /^(FEDERATED_PROTECTED_NAMING|ESTATE_EMAIL_CREDENTIAL|ESTATE_ACCOUNT_EMAIL|AP_PRIVATE_AGENT_REQUIRED)$/;
const secretShaped = (text: string) => /"d"\s*:|Bearer |eyJ[A-Za-z0-9_-]{10,}\./.test(text);
/** What is wrong with a declaration's release bindings. Empty when it declares none. */
export const releaseBindingFindings = (d: Pick<EstateDeclaration, 'id' | 'homeHost' | 'homeProvider' | 'releaseBindings' | 'extras'>): { what: string; detail: string }[] => {
  const out: { what: string; detail: string }[] = [];
  const r = d.releaseBindings;
  if (r === undefined) return out;
  const bad = (what: string, detail: string) => out.push({ what: `releaseBindings.${what}`, detail });
  if (!r || typeof r !== 'object' || Object.keys(r).some((k) => k !== 'runtime' && k !== 'home')) { bad('', 'takes runtime and home, nothing else'); return out; }
  if (Object.keys(r.runtime ?? {}).some((k) => k !== 'vars' && k !== 'services') || Object.keys(r.home ?? {}).some((k) => k !== 'vars' && k !== 'services')) bad('', 'runtime and home take vars and services');
  const text = (where: string, k: string, v: unknown) => {
    if (typeof v !== 'string' || !v || /[\n\r]/.test(v) || (v.includes("'") && v.includes('"')) || /\s#/.test(v)) bad(`${where}.${k}`, 'must be one line of text that a TOML string can hold (no line break, not both quote kinds, no " #")');
    else if (secretShaped(v)) bad(`${where}.${k}`, 'holds something shaped like a secret: a declaration is public');
  };
  for (const [k, v] of Object.entries(r.runtime?.vars ?? {})) {
    if (!RELEASE_RUNTIME_VAR.test(k)) bad(`runtime.vars.${k}`, 'is not a release variable of the runtime (an estate\'s own product choice is an extra)');
    else if (k in (d.extras ?? {})) bad(`runtime.vars.${k}`, 'is also declared as an extra: declare it once');
    else text('runtime.vars', k, v);
  }
  for (const [k, v] of Object.entries(r.runtime?.services ?? {})) {
    if (k === 'TOWN_FINALITY') {
      if (d.id !== 'ap3-estate' || d.homeHost !== 'ap3.agenticprimitives.net' || v !== 'hn-town-finality')
        bad('runtime.services.TOWN_FINALITY', 'must match the pinned AP3 private account reader');
    } else if (!RELEASE_RUNTIME_SERVICE.test(k)) bad(`runtime.services.${k}`, 'is not a release service binding of the runtime');
    else if (typeof v !== 'string' || !/^[a-z0-9-]{1,63}$/.test(v) || v === `${d.id}-runtime`) bad(`runtime.services.${k}`, 'must name a Worker other than this estate\'s runtime');
  }
  for (const [k, v] of Object.entries(r.home?.vars ?? {})) {
    if (!RELEASE_HOME_VAR.test(k)) bad(`home.vars.${k}`, 'is not a release variable of the Home');
    else if (d.homeProvider !== 'cloudflare') bad(`home.vars.${k}`, 'only a Cloudflare Home has a generated config to carry it');
    else text('home.vars', k, v);
  }
  const services = r.home?.services;
  if (services !== undefined && (!services || typeof services !== 'object' || Array.isArray(services))) bad('home.services', 'must be a map of binding names to Workers');
  for (const [key, service] of Object.entries(services ?? {})) {
    if (key !== 'PRIVATE_AGENT_GATE') bad(`home.services.${key}`, 'is not a release service binding of the Home');
    else if (d.homeProvider !== 'cloudflare' || service !== `${d.id}-private-agent`) bad('home.services.PRIVATE_AGENT_GATE', 'must name the private agent service of this Cloudflare estate');
  }
  const required = r.home?.vars?.AP_PRIVATE_AGENT_REQUIRED;
  if ((required !== undefined || services?.PRIVATE_AGENT_GATE !== undefined) && (required !== '1' || !services?.PRIVATE_AGENT_GATE))
    bad('home.vars.AP_PRIVATE_AGENT_REQUIRED', 'declare 1 together with PRIVATE_AGENT_GATE');
  for (const [where, vars] of [['runtime', r.runtime?.vars], ['home', r.home?.vars]] as const) {
    const v = vars?.FEDERATED_PROTECTED_NAMING;
    if (v !== undefined && v !== 'true' && v !== 'false') bad(`${where}.vars.FEDERATED_PROTECTED_NAMING`, 'is true or false');
  }
  const [rn, hn] = [r.runtime?.vars?.FEDERATED_PROTECTED_NAMING, r.home?.vars?.FEDERATED_PROTECTED_NAMING];
  if (rn !== undefined && hn !== undefined && rn !== hn) bad('home.vars.FEDERATED_PROTECTED_NAMING', `the Home says ${hn} and the runtime says ${rn}: one switch, one value`);
  const origin = r.runtime?.vars?.FEDERATED_HOME_ORIGIN;
  if (origin !== undefined && origin !== `https://${d.homeHost}`) bad('runtime.vars.FEDERATED_HOME_ORIGIN', `must be this estate's Home, https://${d.homeHost}`);
  const email = r.home?.vars?.ESTATE_EMAIL_CREDENTIAL;
  if (email !== undefined && email !== 'true' && email !== 'false') bad('home.vars.ESTATE_EMAIL_CREDENTIAL', 'is true or false');
  const accountEmail = r.home?.vars?.ESTATE_ACCOUNT_EMAIL;   // docs/runbooks/account-only-email.md
  if (accountEmail !== undefined && accountEmail !== 'true' && accountEmail !== 'false') bad('home.vars.ESTATE_ACCOUNT_EMAIL', 'is true or false');
  return out;
};
/** One env's `[[env.<name>.services]]` bindings out of a wrangler.toml: binding name to `service` or `service#entrypoint`. */
export const wranglerServices = (tomlPath: string, env: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const section of readFileSync(tomlPath, 'utf8').split(/(?=^\s*\[)/m)) {
    if (!section.trimStart().startsWith(`[[env.${env}.services]]`)) continue;
    const field = (k: string) => new RegExp(`^\\s*${k}\\s*=\\s*["']([^"']+)["']`, 'm').exec(section)?.[1];
    const binding = field('binding'), service = field('service'), entrypoint = field('entrypoint');
    if (binding && service) out[binding] = service + (entrypoint ? `#${entrypoint}` : '');
  }
  return out;
};

/** The binding name the vault reads (`env.AUDIT_ARCHIVE`) and the floor its code enforces (src/audit-retention.ts). */
export const AUDIT_ARCHIVE_BINDING = 'AUDIT_ARCHIVE';
export const AUDIT_RETENTION_MIN_DAYS = 7;
/** The builder's convention: one bucket per estate. */
export const auditArchiveBucketFor = (id: string): string => `${id}-vault-audit-archive`;

/** What is wrong with a declaration's audit archive. Absent is a finding only for a production estate (a development
 *  estate that declares none simply never prunes, and says so every run). */
export const auditArchiveFindings = (d: EstateDeclaration): { what: string; detail: string }[] => {
  const a = d.auditArchive;
  if (!a) return d.stage === 'production'
    ? [{ what: 'auditArchive', detail: 'absent on an estate declared production — its vault would never prune audit_events and the D1 database fills to its 10 GB cap (declare auditArchive.bucket)' }]
    : [];
  const out: { what: string; detail: string }[] = [];
  if (typeof a.bucket !== 'string' || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(a.bucket)) out.push({ what: 'auditArchive.bucket', detail: `${JSON.stringify(a.bucket)} is not an R2 bucket name (3-63 lowercase letters, digits, hyphens)` });
  if (a.retentionDays !== undefined && (!Number.isInteger(a.retentionDays) || a.retentionDays < AUDIT_RETENTION_MIN_DAYS)) out.push({ what: 'auditArchive.retentionDays', detail: `${JSON.stringify(a.retentionDays)} — a whole number of days, at least ${AUDIT_RETENTION_MIN_DAYS} (the vault refuses less)` });
  return out;
};

/** The vault's `[env.<id>.vars]` entry the archive declaration decides (only when a window is declared; absent = the code's default). */
export const deriveAuditRetentionVar = (d: EstateDeclaration): { AUDIT_RETENTION_DAYS?: string } =>
  d.auditArchive?.retentionDays !== undefined ? { AUDIT_RETENTION_DAYS: String(d.auditArchive.retentionDays) } : {};

/** The builder's convention for the runtime's archive: one bucket per estate, never the vault's. */
export const runtimeAuditArchiveBucketFor = (id: string): string => `${id}-runtime-audit-archive`;
/** The runtime's audit chain writer binding and its retention cron (apps/agent-runtime/src/audit-chain.ts). */
export const RUNTIME_AUDIT_CHAIN_BINDING = 'AUDIT_CHAIN';
export const RUNTIME_AUDIT_RETENTION_CRON = '17 * * * *';

/** What is wrong with a declaration's RUNTIME audit archive (aims-w2 H10). Absent is a finding only for a production
 *  estate; a window is refused (the runtime takes no text variable for it); sharing the vault's bucket is refused (two
 *  archives of different formats under one lock prefix). */
export const runtimeAuditArchiveFindings = (d: EstateDeclaration): { what: string; detail: string }[] => {
  const a = d.runtimeAuditArchive as ({ bucket?: unknown } & Record<string, unknown>) | undefined;
  if (!a) return d.stage === 'production'
    ? [{ what: 'runtimeAuditArchive', detail: 'absent on an estate declared production — its runtime would never prune audit_events and its OPS D1 fills to the 10 GB cap, after which every act is refused (declare runtimeAuditArchive.bucket)' }]
    : [];
  const out: { what: string; detail: string }[] = [];
  if (typeof a.bucket !== 'string' || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(a.bucket)) out.push({ what: 'runtimeAuditArchive.bucket', detail: `${JSON.stringify(a.bucket)} is not an R2 bucket name (3-63 lowercase letters, digits, hyphens)` });
  else if (a.bucket === d.auditArchive?.bucket) out.push({ what: 'runtimeAuditArchive.bucket', detail: `${a.bucket} is the vault's archive bucket — the runtime's chain is archived in its own bucket` });
  for (const k of Object.keys(a)) if (k !== 'bucket') out.push({ what: `runtimeAuditArchive.${k}`, detail: k === 'retentionDays' ? 'the runtime takes no AUDIT_RETENTION_DAYS (it is at the text-binding limit); its window is the shared default, 30 days' : 'not a runtime archive setting' });
  return out;
};

/** Does `[env.<env>.durable_objects]` bind `name`, and does `[env.<env>.triggers]` carry `cron`? Line-level reads of the toml. */
export const wranglerEnvHas = (tomlPath: string, env: string): { durableObject: (name: string) => boolean; cron: (cron: string) => boolean } => {
  const lines = readFileSync(tomlPath, 'utf8').split('\n');
  const section = (header: string): string => {
    const i = lines.findIndex((l) => l.trim() === header);
    if (i < 0) return '';
    const j = lines.findIndex((l, k) => k > i && /^\s*\[/.test(l) && !/^\s*\[\s*$/.test(l) && !l.trim().startsWith('{'));
    return lines.slice(i + 1, j < 0 ? undefined : j).filter((l) => !l.trim().startsWith('#')).join('\n');
  };
  return {
    durableObject: (name) => new RegExp(`name\\s*=\\s*"${name}"`).test(section(`[env.${env}.durable_objects]`)),
    cron: (cron) => section(`[env.${env}.triggers]`).includes(`"${cron}"`),
  };
};

/** The `bucket_name` of `[[env.<env>.r2_buckets]]` whose binding is `binding`, or undefined. */
export const wranglerR2Bucket = (tomlPath: string, env: string, binding: string): string | undefined => {
  const blocks: { binding?: string; bucket?: string }[] = [];
  let cur: { binding?: string; bucket?: string } | null = null;
  for (const line of readFileSync(tomlPath, 'utf8').split('\n')) {
    const t = line.trim();
    if (t.startsWith('[')) { cur = t === `[[env.${env}.r2_buckets]]` ? {} : null; if (cur) blocks.push(cur); continue; }
    if (!cur || !t || t.startsWith('#')) continue;
    const m = /^(binding|bucket_name)\s*=\s*"([^"]*)"/.exec(t);
    if (m) { if (m[1] === 'binding') cur.binding = m[2]; else cur.bucket = m[2]; }
  }
  return blocks.find((x) => x.binding === binding)?.bucket;
};

/** PRE-RESET VAULT-KEY BINDINGS (spec 448, second live defect). `LEGACY_VAULT_KEY_BINDINGS = "allow-until-rebind"` lets the
 *  vault serve a stored vault-key binding signed under a previous contract generation — only while it verifies, now, for
 *  the owner's account under one of `LEGACY_VAULT_KEY_DELEGATION_MANAGERS` (that generation's DelegationManager on the
 *  estate's chain) — until the owner re-binds. A development estate's allowance; never a production estate's. */
export const VAULT_DECLARED_SETTINGS = ['LEGACY_VAULT_KEY_BINDINGS', 'LEGACY_VAULT_KEY_DELEGATION_MANAGERS'] as const;
export type VaultDeclaredSetting = (typeof VAULT_DECLARED_SETTINGS)[number];
export const LEGACY_VAULT_KEY_ALLOW = 'allow-until-rebind';

/** What is wrong with a declaration's vault settings. `currentManager` is the chain record's DelegationManager, when known:
 *  a "previous" manager equal to it would make every current binding look legacy. */
export const vaultSettingFindings = (d: EstateDeclaration, currentManager?: string): { what: string; detail: string }[] => {
  const out: { what: string; detail: string }[] = [];
  const allow = d.vaultSettings?.LEGACY_VAULT_KEY_BINDINGS;
  const managers = d.vaultSettings?.LEGACY_VAULT_KEY_DELEGATION_MANAGERS;
  if (allow === undefined) {
    if (managers !== undefined) out.push({ what: 'vaultSettings.LEGACY_VAULT_KEY_DELEGATION_MANAGERS', detail: 'declared without LEGACY_VAULT_KEY_BINDINGS — it does nothing; remove it' });
    return out;
  }
  if (allow !== LEGACY_VAULT_KEY_ALLOW) { out.push({ what: 'vaultSettings.LEGACY_VAULT_KEY_BINDINGS', detail: `declared ${JSON.stringify(allow)} — must be exactly "${LEGACY_VAULT_KEY_ALLOW}" or absent` }); return out; }
  if (d.stage === 'production') out.push({ what: 'vaultSettings.LEGACY_VAULT_KEY_BINDINGS', detail: 'allows pre-reset vault-key bindings on an estate declared production — a production vault serves only authorizations that verify against its current contracts (spec 448)' });
  const list = (managers ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!list.length) out.push({ what: 'vaultSettings.LEGACY_VAULT_KEY_DELEGATION_MANAGERS', detail: 'absent — an allowance with no previous DelegationManager declared serves nothing' });
  for (const m of list) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(m) || /^0x0{40}$/.test(m)) out.push({ what: 'vaultSettings.LEGACY_VAULT_KEY_DELEGATION_MANAGERS', detail: `${JSON.stringify(m)} is not a contract address` });
    else if (currentManager && m.toLowerCase() === currentManager.toLowerCase()) out.push({ what: 'vaultSettings.LEGACY_VAULT_KEY_DELEGATION_MANAGERS', detail: `${m} is the CURRENT DelegationManager, not a previous one` });
  }
  return out;
};

/** The vault vars the declaration decides — only what it declares; an undeclared setting must be absent from the vault. */
export const deriveVaultVars = (d: EstateDeclaration): Partial<Record<VaultDeclaredSetting, string>> => {
  const vars: Partial<Record<VaultDeclaredSetting, string>> = {};
  for (const k of VAULT_DECLARED_SETTINGS) { const v = d.vaultSettings?.[k]; if (v !== undefined) vars[k] = v; }
  return vars;
};

/** The vault's own STAGE (w2 defect 1): the vault serves an account with no custody epoch only when it is itself a
 *  `development` vault AND its estate declares the pre-reset allowance (`@ap-home/shared/epochless-accounts`) — the same
 *  defence in depth the runtime's stage gives its demo steward (review F5). Always derived; `undeclared` is never
 *  `development`. */
export const deriveVaultStage = (d: EstateDeclaration): { ESTATE_STAGE: string } => ({ ESTATE_STAGE: d.stage ?? 'undeclared' });

/** The pre-reset allowance, as every OTHER reader of the chain receives it (w2 defect 1). The runtime's and the Home's
 *  authority reads key verdicts by the account's custody epoch exactly as the vault does, so the one declaration that
 *  lets the vault serve a pre-reset account (`vaultSettings.LEGACY_VAULT_KEY_BINDINGS`) is derived into them too — for a
 *  DEVELOPMENT estate that declares it, and for nobody else. */
export const derivePreResetAllowance = (d: EstateDeclaration): { LEGACY_VAULT_KEY_BINDINGS?: string } =>
  d.stage === 'development' && d.vaultSettings?.LEGACY_VAULT_KEY_BINDINGS === LEGACY_VAULT_KEY_ALLOW
    ? { LEGACY_VAULT_KEY_BINDINGS: LEGACY_VAULT_KEY_ALLOW } : {};

/** `SESSION_PROVENANCE_CUTOVER` — unix seconds. A Home session with no provenance claim issued before it is refused by the
 *  runtime (`predatesProvenance`, apps/agent-runtime/src/custody-oidc.ts). A value the runtime cannot parse refuses EVERY
 *  such session — every real person signed out — so the declaration takes only whole unix seconds. */
/** `SESSION_DEPLOY_DAILY_CAP` — sponsored deploys one verified person makes under her own custody credential (an
 *  organization, team, treasury) per UTC day (spec 448 §0 owner decision; the runtime's `sessionDeployCapRefusal`). The
 *  runtime uses 50 when the estate declares none. */
export const SESSION_DEPLOY_DAILY_CAP_DEFAULT = '50';
/** `DEMO_APPROVAL_STEWARD` — a DEVELOPMENT estate's demo steward (aims-w2 H12 × owner rule 2026-12-02): the Smart Agent
 *  of a distinct demo persona the runtime ASKS to approve a passkey-less demo persona's own high-risk act, which her own
 *  voice cannot (spec 448 §0). Its approval counts only through a stewardship grant from her that verifies on chain
 *  (`scripts/provision-demo-steward.mts` records them). Never declared on a production estate; derived only for a
 *  development one. */
export const RUNTIME_DECLARED_SETTINGS = ['SESSION_PROVENANCE_CUTOVER', 'SESSION_DEPLOY_DAILY_CAP', 'DEMO_APPROVAL_STEWARD'] as const;
export type RuntimeDeclaredSetting = (typeof RUNTIME_DECLARED_SETTINGS)[number];

/** What is wrong with a declaration's runtime settings: the cut-over, when declared, is whole unix seconds; the per-person
 *  deploy cap, when declared, is a positive whole number (anything else the runtime would silently read as its default). */
export const runtimeSettingFindings = (d: EstateDeclaration): { what: string; detail: string }[] => {
  const out: { what: string; detail: string }[] = [];
  const v = d.runtimeSettings?.SESSION_PROVENANCE_CUTOVER;
  if (v !== undefined && !/^\d{10}$/.test(v)) out.push({ what: 'runtimeSettings.SESSION_PROVENANCE_CUTOVER', detail: `declared ${JSON.stringify(v)} — must be whole unix seconds (a value the runtime cannot parse signs every person out)` });
  const cap = d.runtimeSettings?.SESSION_DEPLOY_DAILY_CAP;
  if (cap !== undefined && !/^[1-9]\d{0,5}$/.test(cap)) out.push({ what: 'runtimeSettings.SESSION_DEPLOY_DAILY_CAP', detail: `declared ${JSON.stringify(cap)} — must be a positive whole number of deploys per person per day (the runtime would read anything else as ${SESSION_DEPLOY_DAILY_CAP_DEFAULT})` });
  const steward = d.runtimeSettings?.DEMO_APPROVAL_STEWARD;
  if (steward !== undefined) {
    if (d.stage !== 'development') out.push({ what: 'runtimeSettings.DEMO_APPROVAL_STEWARD', detail: `declared on an estate whose stage is ${JSON.stringify(d.stage ?? null)} — a demo steward approves for demo people only, and demo people never live where real people do (spec 448 §P)` });
    else if (!/^0x[0-9a-fA-F]{40}$/.test(steward)) out.push({ what: 'runtimeSettings.DEMO_APPROVAL_STEWARD', detail: `declared ${JSON.stringify(steward)} — must be the demo steward persona's Smart Agent address (provision it: npx tsx scripts/provision-demo-steward.mts --estate ${d.id})` });
  }
  return out;
};

/**
 * Write one var into a wrangler.toml's `[env.<id>.vars]` — replaced where it is, appended to the table where it is not.
 * The table must exist (an estate not yet stamped is the builder's to create, not this). Returns what changed.
 */
export const setWranglerVar = (tomlPath: string, env: string, key: string, value: string): { before: string | undefined; changed: boolean } => {
  const lines = readFileSync(tomlPath, 'utf8').split('\n');
  const start = lines.findIndex((l) => l.trim() === `[env.${env}.vars]`);
  if (start < 0) throw new Error(`${tomlPath} has no [env.${env}.vars] — stamp the estate first`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (lines[i]!.trim().startsWith('[')) { end = i; break; }
  const want = `${key} = ${value.includes('"') ? `'${value}'` : `"${value}"`}`;
  const before = wranglerVars(tomlPath, env)[key];
  const folded = rawWranglerVars(tomlPath, env).HARNESS_SETTINGS;
  if (key !== 'HARNESS_SETTINGS' && folded && key in JSON.parse(folded)) {
    return { before, changed: setWranglerVar(tomlPath, env, 'HARNESS_SETTINGS', JSON.stringify({ ...JSON.parse(folded), [key]: value })).changed };
  }
  const at = lines.slice(start + 1, end).findIndex((l) => new RegExp(`^${key}\\s*=`).test(l.trim()));
  if (at >= 0) {
    if (lines[start + 1 + at]!.trim() === want) return { before, changed: false };
    lines[start + 1 + at] = want;
  } else {
    let last = end - 1;
    while (last > start && !lines[last]!.trim()) last--;
    lines.splice(last + 1, 0, want);
  }
  writeFileSync(tomlPath, lines.join('\n'));
  return { before, changed: true };
};

/** The statement inputs that may be declared absent (registry-kit/conformance `MAYBE_AVAILABLE`) — each holds its blocker. */
export const AIMS_ABSENT_INPUTS = ['keyService', 'contracts', 'durableResume', 'missingAdapters', 'httpSignatureProfile'] as const;
export type AimsAbsentInput = (typeof AIMS_ABSENT_INPUTS)[number];
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
/** A new estate inherits these absences from the builder. Remove an input only when the estate's statement
 *  reads it from its producer. */
export const AIMS_DEFAULT_ABSENCES: Readonly<Record<AimsAbsentInput, string>> = {
  keyService: "the key service's signed caller policy (faithkms GET /v1/policy, served by the estate runtime at /key-service/policy) is not read yet: the absence is removed once the key service that publishes it runs, its policy signer is pinned (town profile kms.policySigner) and the estate's runtime caller holds no RAW_32_BYTE_DIGEST or EIP7702_AUTHORIZATION (spec 441 W6)",
  contracts: "Home lacks a trusted source of automated audit ledger evidence for the deployed contract generation. A separate run must verify closure of applicable findings and passing gates after the production switches are set (ADR-0064).",
  durableResume: "the agent runtime parks runs and resumes them across turns (approvals, act-as-me), and durable resume across turns is PREVIEW until spec 451 (aims-w2 D12)",
  missingAdapters: "the adapter census (verify-aims-adapter-census) is not green for this estate yet: the pinned playbooks load under missingAdapter 'report' until the ~/skills adapter declarations are republished, recompiled by the corpus service and re-pinned (aims-w2 H14); aims-statement --census replaces this absence once a green census exists",
  httpSignatureProfile: "no door of this estate verifies RFC 9421 signatures: the estate's A2A door admits on agent assertions and the federation doors on request proofs and DPoP (aims-w2 F2, D7)",
};

/** What is wrong with a declaration's AIMS section (spec 450 §2/§10). A production estate must name its registry agent
 *  (no statement can be made about, or signed by, an estate that has none); an absence names a known input and says
 *  why in words; nothing else may appear (a positive value is the input's own producer's to state, never this file's). */
export const aimsDeclarationFindings = (d: EstateDeclaration): { what: string; detail: string }[] => {
  const out: { what: string; detail: string }[] = [];
  const reg = d.agents?.registry;
  if (reg === undefined) {
    if (d.stage === 'production') out.push({ what: 'agents.registry', detail: 'absent on an estate declared production — its AIMS conformance statement has no subject and no signer (charter the estate\'s registry agent and declare it here)' });
  } else if (typeof reg !== 'string' || !ADDRESS_RE.test(reg)) out.push({ what: 'agents.registry', detail: `${JSON.stringify(reg)} is not a Smart Agent address` });
  const a = d.aims as Record<string, unknown> | undefined;
  if (a === undefined) return out;
  for (const k of Object.keys(a)) if (k !== 'absent') out.push({ what: `aims.${k}`, detail: 'not an AIMS declaration field (the declaration declares absences only; a value is its producer\'s)' });
  const absent = (a.absent ?? {}) as Record<string, unknown>;
  for (const [k, why] of Object.entries(absent)) {
    if (!(AIMS_ABSENT_INPUTS as readonly string[]).includes(k)) out.push({ what: `aims.absent.${k}`, detail: `not an input that may be declared absent (${AIMS_ABSENT_INPUTS.join(', ')})` });
    else if (typeof why !== 'string' || why.trim().length < 12) out.push({ what: `aims.absent.${k}`, detail: 'an absence says WHY in words (it is printed in the statement\'s blockedDetail)' });
  }
  return out;
};

export type EstateStage = 'development' | 'production';

/** The two Home settings that turn demo people on. Each is read by the Home as exactly `"true"` — any other value,
 *  `" true "` and `"TRUE"` included, is off (apps/home/server/_lib/demo-custody.ts). */
export const DEMO_SETTINGS = ['DEMO_PERSONAS_ENABLED', 'DEMO_PERSONA_SYSTEM_SIGNING'] as const;
export type DemoSetting = (typeof DEMO_SETTINGS)[number];

/** A new estate can be internet-facing from its first build. Keep demo identities off. */
export const DEVELOPMENT_HOME_SETTINGS: Record<DemoSetting, 'false'> = { DEMO_PERSONAS_ENABLED: 'false', DEMO_PERSONA_SYSTEM_SIGNING: 'false' };

/** The Home's demo settings, as the declaration decides them. A production estate is off whatever it says (and
 *  `demoSettingFindings` fails it for saying otherwise); a development estate gets exactly what it declares. */
export const deriveHomeVars = (d: EstateDeclaration): Record<DemoSetting, 'true' | 'false'> => {
  const on = (k: DemoSetting) => (d.stage === 'development' && d.homeSettings?.[k] === 'true' ? 'true' : 'false');
  return { DEMO_PERSONAS_ENABLED: on('DEMO_PERSONAS_ENABLED'), DEMO_PERSONA_SYSTEM_SIGNING: on('DEMO_PERSONA_SYSTEM_SIGNING') };
};

/** The Home's estate facts the declaration decides (aims-w2 review B1): the STAGE, always, and — on a development estate
 *  that declares one — the DEMO STEWARD. Read only server-side by /connect/demo-steward-approve, which signs nothing
 *  unless the stage is exactly `development`. A production estate's Home never receives a steward. */
export const deriveHomeEstateVars = (d: EstateDeclaration): { ESTATE_STAGE: string; DEMO_APPROVAL_STEWARD?: string; LEGACY_VAULT_KEY_BINDINGS?: string } => {
  const steward = d.runtimeSettings?.DEMO_APPROVAL_STEWARD;
  return {
    ESTATE_STAGE: d.stage ?? 'undeclared',
    ...(d.stage === 'development' && typeof steward === 'string' && /^0x[0-9a-fA-F]{40}$/.test(steward) ? { DEMO_APPROVAL_STEWARD: steward.toLowerCase() } : {}),
    // w2 defect 1 — the Home's delegation checks read the delegator's custody epoch too (server/_lib/verify-delegation.ts).
    ...derivePreResetAllowance(d),
  };
};

/**
 * THE DEMO STEWARD'S GRANT FROM EACH DEMO PERSON (aims-w2 review F2) — the NARROWEST shape the on-chain stewardship fact
 * can take with what exists. The runtime and the Home recognise stewardship only as the ontology's oversight delegation
 * (`OVERSIGHT_DELEGATION`, `chainStewardshipCheck`): EVERY caveat is allowedTargets · timestamp · value; allowedTargets
 * names EVERY governance contract of the estate and nothing else; the timestamp is REQUIRED and current; value is zero.
 * Any other caveat (allowedMethods, a record scope, a "never redeem" enforcer) and it is not stewardship. So:
 *   · lifetime — `DEMO_STEWARD_GRANT_DAYS` (30) by default, `DEMO_STEWARD_GRANT_MAX_DAYS` (90) at most, re-minted by the
 *     same command before it lapses;
 *   · targets — exactly the governance contracts the recogniser requires (no others, no treasury, no asset);
 *   · value — zero.
 * What it STILL allows (it cannot be narrowed to "approve her own acts" with what exists): it is a usable ERC-7710
 * delegation — the steward can redeem it to call AgentRelationship / AgentNameRegistry AS HER (value 0) inside the
 * window; it makes the steward a verified steward of her everywhere stewardship is read (`mayActFor`, `deriveStanding`
 * → `canGrant`); and, one hop, of an agent she chartered once the steward's own record holds that charter's wire. On a
 * development estate every one of those is already open to anyone through demo-signin as her.
 */
export const DEMO_STEWARD_GRANT_DAYS = 30;
export const DEMO_STEWARD_GRANT_MAX_DAYS = 90;
export const demoStewardGrantDays = (asked: string | undefined): number => {
  const n = asked === undefined ? DEMO_STEWARD_GRANT_DAYS : Number(asked);
  if (!Number.isInteger(n) || n < 1 || n > DEMO_STEWARD_GRANT_MAX_DAYS) throw new Error(`--days must be a whole number from 1 to ${DEMO_STEWARD_GRANT_MAX_DAYS} (a demo steward's grant is short-lived; re-run to renew)`);
  return n;
};
/** The governance targets the stewardship recogniser REQUIRES for a chain record, and no more: AgentRelationship and
 *  AgentNameRegistry (`oversightGovernanceTargets`). The legacy subregistry a wire MAY also name is left out — narrower
 *  than the 10-year grant this replaces, which named it too. */
export const demoStewardGrantTargets = (record: Record<string, unknown>): string[] =>
  [record.agentRelationship, record.agentNameRegistry]
    .filter((a): a is string => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/i.test(a));

/** What is wrong with a declaration's demo settings (spec 448 §D / §P): a stage must be declared; each demo setting is
 *  declared as exactly "true" or "false"; a production estate declares both "false". Static — reads only the file. */
export const demoSettingFindings = (d: EstateDeclaration): { what: string; detail: string }[] => {
  const out: { what: string; detail: string }[] = [];
  if (d.stage !== 'development' && d.stage !== 'production') out.push({ what: 'stage', detail: `declared ${JSON.stringify(d.stage ?? null)} — must be "development" or "production"` });
  for (const k of DEMO_SETTINGS) {
    const v = d.homeSettings?.[k];
    if (v !== 'true' && v !== 'false') out.push({ what: `homeSettings.${k}`, detail: `declared ${JSON.stringify(v ?? null)} — must be exactly "true" or "false"` });
    else if (d.stage === 'production' && v === 'true') out.push({ what: `homeSettings.${k}`, detail: 'is "true" on an estate declared production — demo persona routes never run where real people live (spec 448 §P)' });
  }
  return out;
};

/** The exact command that writes an estate's declared demo settings to its Home and redeploys it (spec 448 §D). */
export const demoSettingsWriteCommand = (d: Pick<EstateDeclaration, 'id'>): string => `npx tsx scripts/estate-oneclick/demo-people.mts --estate ${d.id} --redeploy`;

/** What differs between the settings a DEPLOYED Home reports (`GET /connect/demo-personas` → `settings`) and what the
 *  estate declares (`deriveHomeVars`) — each with the command that writes the declared value. A Home that reports no
 *  settings predates the report and is itself a finding: the declaration cannot be checked against it. */
export const deployedHomeSettingFindings = (d: EstateDeclaration, reported: Record<string, string> | undefined, home: string): { what: string; detail: string }[] => {
  const fix = `write them: ${demoSettingsWriteCommand(d)}`;
  if (!reported) return [{ what: 'deployed Home settings', detail: `${home} reports no demo settings (a Home deployed before it reported them, or unreachable) — deploy the current Home, then ${fix}` }];
  const want = deriveHomeVars(d);
  return DEMO_SETTINGS.filter((k) => reported[k] !== want[k]).map((k) => ({ what: `deployed ${k}`, detail: `${home} runs ${reported[k] ?? '<unset>'} · the estate declares ${want[k]} — ${fix}` }));
};

export const ESTATES_DIR = 'estates';

/**
 * The chain's deployment record for an estate, from the pinned contracts release — or null when that release does not
 * carry it yet (a NEW chain's record ships in the release after its deployment; 1.0.0-alpha.35 was cut twenty minutes
 * before hopechain's landed). Null is "unverified", never "fine": the caller says so.
 */
export const deploymentRecord = (d: EstateDeclaration): { file: string; record: Deployment | null } => {
  const name = d.deployment ?? d.town;
  // A town that publishes a descriptor: its record is the one the build checked against the town's signature
  // (scripts/estate-oneclick/town.mts sets DEPLOYMENT and DEPLOYMENT_FILE), not one shipped in the npm package.
  const own = process.env.DEPLOYMENT_FILE && process.env.DEPLOYMENT === name ? process.env.DEPLOYMENT_FILE : null;
  const file = own ?? join('deployments', 'json', `${name}.json`);
  try { return { file, record: JSON.parse(readFileSync(file, 'utf8')) as Deployment }; } catch { return { file, record: null }; }
};

export const readDeclarations = (dir = ESTATES_DIR): EstateDeclaration[] =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.estate.json'))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as EstateDeclaration)
    .sort((a, b) => a.id.localeCompare(b.id));

/** The localhost origins every estate's Home admits in development. Part of the shape, not a per-estate taste. */
const DEV_ORIGINS = ['http://localhost:5175', 'http://127.0.0.1:5175', 'http://localhost:8795'];

/**
 * THE DERIVED SETTINGS (441 D2). Ten vars from five inputs. Each one was typed by hand per estate before this
 * existed, which is how `BROKER_ISS` and `MCP_URL` could ever have disagreed with the host the passkeys are bound
 * to. `agents.*` are OUTPUTS of the build — the estate charters its own and the builder writes them back — so they
 * are derived from the declaration, not from the inputs.
 */
export const deriveVars = (d: EstateDeclaration): Record<string, string> => {
  const home = `https://${d.homeHost}`;
  const apex = d.homeHost.replace(/^www\./, '');
  const zones = [...(d.altZones ?? []), d.zone];
  const origins = [home, `https://${apex}`, `https://*.${apex}`, ...(d.extraOrigins ?? []), ...DEV_ORIGINS];
  const vars: Record<string, string> = {
    ESTATE_ID: d.id,
    ...(deriveHomeVars(d).DEMO_PERSONAS_ENABLED === 'true' ? { DEMO_PERSONAS_ENABLED: 'true' } : {}),
    // What the estate is FOR (spec 448 §D): the runtime reads its own stage (review F5) — a demo steward does nothing on a
    // runtime that does not say `development`. Absent from the declaration ⇒ derived as `undeclared`, which is never
    // `development`.
    ESTATE_STAGE: d.stage ?? 'undeclared',
    AKCS_TENANT_ID: d.kmsTenant ?? d.id,
    BROKER_ISS: home,
    BROKER_JWKS_URL: `${home}/jwks`,
    MCP_URL: d.hosts?.vault ?? `https://mcp.${d.zone}`,
    DEMO_EDGE_URL: d.hosts?.edge ?? `https://edge.${d.zone}`,
    A2A_PUBLIC_BASE_DOMAIN: zones.join(','),
    ALLOWED_ORIGINS: [...new Set(origins)].join(','),
  };
  if (d.publishWorkloadIdentities) {
    vars.WIMSE_TRUST_DOMAIN = d.zone;
    if (d.agents?.registry) vars.WIMSE_REGISTRY_SA = d.agents.registry;
  }
  if (d.agents?.harness) vars.HARNESS_AGENT_SA = d.agents.harness;
  if (d.agents?.interactions) vars.INTERACTIONS_SERVICE_SA = d.agents.interactions;
  // Spec 461 §8.2 — the issuer the `issuer` step published (compact JSON: a wrangler var is one line).
  if (d.issuer) vars.ISSUER = JSON.stringify(d.issuer);
  if (d.issuerPublication) vars.ISSUER_PUBLICATION_PINS=JSON.stringify(d.issuerPublication);
  for (const k of RUNTIME_DECLARED_SETTINGS) {
    const v = d.runtimeSettings?.[k];
    if (v === undefined) continue;
    // A demo steward is derived for a development estate only — a production declaration that names one is a finding,
    // and is never written into its runtime.
    if (k === 'DEMO_APPROVAL_STEWARD' && d.stage !== 'development') continue;
    vars[k] = v;
  }
  // w2 defect 1 — the runtime's act and private reads serve an account with no custody epoch only under the same
  // declaration as the vault (a development estate that allows pre-reset accounts); never derived for production.
  Object.assign(vars, derivePreResetAllowance(d));
  return vars;
};


/**
 * THE TOWN'S CHAIN ADDRESSES, read from that chain's deployment file rather than copied from a sibling
 * estate. This is what makes a town's FIRST estate possible — there is no sibling to copy from — and what
 * makes moving an estate between towns a declaration edit instead of 22 hand-edited addresses.
 *
 * The map was DERIVED, not typed: every address-valued var in the live estate was matched against the
 * deployment file by value, so it reflects what the deployment actually wires rather than what someone
 * believed it wired. Three address-valued vars are deliberately absent — PAYMASTER_VERIFYING_SIGNER is an
 * EOA the town operates, and the two service agents are OUTPUTS of the estate's own build (D2).
 */
export const CHAIN_VAR_BY_DEPLOYMENT_KEY: Record<string, string> = {
  agentAccountFactory: 'AGENT_ACCOUNT_FACTORY',
  agentNameRegistry: 'AGENT_NAME_REGISTRY',
  agentNameUniversalResolver: 'AGENT_NAME_UNIVERSAL_RESOLVER',
  agentProfileResolver: 'PROFILE_RESOLVER',
  agentRelationship: 'AGENT_RELATIONSHIP',
  allowedMethodsEnforcer: 'ALLOWED_METHODS_ENFORCER',
  allowedTargetsEnforcer: 'ALLOWED_TARGETS_ENFORCER',
  approvedHashRegistry: 'APPROVED_HASH_REGISTRY',
  custodyPolicy: 'CUSTODY_POLICY',
  delegationManager: 'DELEGATION_MANAGER',
  digestBindingEnforcer: 'DIGEST_BINDING_ENFORCER',
  entryPoint: 'ENTRY_POINT',
  mockUsdc: 'MOCK_USDC',
  ontologyTermRegistry: 'ONTOLOGY_TERM_REGISTRY',
  paymentEnforcer: 'PAYMENT_ENFORCER',
  // Generation 3 (spec 410; hopechain) — absent from a generation-1 record and then SKIPPED, never emitted empty.
  payloadClassesEnforcer: 'PAYLOAD_CLASSES_ENFORCER',
  permissionlessSubregistry: 'PERMISSIONLESS_SUBREGISTRY',
  quorumEnforcer: 'QUORUM_ENFORCER',
  receiptAnchorRegistry: 'RECEIPT_ANCHOR_REGISTRY',
  smartAgentPaymaster: 'PAYMASTER',
  timestampEnforcer: 'TIMESTAMP_ENFORCER',
  treasurySpendPolicy: 'TREASURY_SPEND_POLICY',
  universalSignatureValidator: 'UNIVERSAL_SIGNATURE_VALIDATOR',
  valueEnforcer: 'VALUE_ENFORCER',
};

/** The two maps that are objects rather than addresses. */
const CHAIN_JSON_VARS: Record<string, string> = {
  permissionlessSubregistries: 'PERMISSIONLESS_SUBREGISTRIES',
  pricedSubregistries: 'PRICED_SUBREGISTRIES',
};

export type Deployment = Record<string, unknown>;

/**
 * THE TOWN'S PAYMASTER SERVICE, as its record says. A generation-5 town whose record names a paymaster
 * `verifyingSigner` (AP Studio `town operational-keys` writes it, after the town's chain gateway signs with that key —
 * ap-town chain-gateway `pm_getPaymasterData`) sponsors only operations its gateway signed once dev mode is off, so its
 * estates ask the gateway: "chain-gateway". No verifying signer in the record: null, and nothing asks (a dev-mode
 * paymaster). The record is the setting — the build never probes the gateway or the chain to decide (ADR-0013).
 */
export const paymasterServiceForDeployment = (dep: Deployment): 'chain-gateway' | null => {
  const v = dep.verifyingSigner;
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v) || /^0x0{40}$/.test(v)) return null;
  // The gateway computes the generation-5 preimage; a record of another generation is not a town it signs for.
  if (Number(dep.contractsGeneration) !== 5) return null;
  return 'chain-gateway';
};

/**
 * The chain vars an estate on this deployment must carry. A key the deployment does not have is SKIPPED and
 * reported, never emitted empty: a contract address that is present but blank is worse than one that is
 * absent, because the absent one fails at boot and the blank one fails at the first call.
 */
export const townVarsFromDeployment = (dep: Deployment): { vars: Record<string, string>; missing: string[] } => {
  const vars: Record<string, string> = {};
  const missing: string[] = [];
  if (typeof dep.chainId === 'number') vars.CHAIN_ID = String(dep.chainId);
  // The record's generation, or 1 for a record written before the field existed (faithchain, base-sepolia).
  vars.CONTRACTS_GENERATION = String(dep.contractsGeneration ?? 1);
  for (const [key, name] of Object.entries(CHAIN_VAR_BY_DEPLOYMENT_KEY)) {
    const v = dep[key];
    if (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v)) vars[name] = v;
    else missing.push(`${name} (${key})`);
  }
  for (const [key, name] of Object.entries(CHAIN_JSON_VARS)) {
    const v = dep[key];
    if (v && typeof v === 'object') vars[name] = JSON.stringify(v);
    else missing.push(`${name} (${key})`);
  }
  // The account core this deployment replaced in place (Ring 0 spec 447): accounts its factory made keep their addresses.
  const before = (dep.previousGeneration as Record<string, unknown> | undefined)?.agentAccountFactory;
  if (typeof before === 'string' && /^0x[0-9a-fA-F]{40}$/.test(before)) vars.PREVIOUS_ACCOUNT_FACTORIES = before;
  // Present only when the town's paymaster verifies signatures; absent is a setting too (no service), never "missing".
  const pm = paymasterServiceForDeployment(dep);
  if (pm) vars.PAYMASTER_SERVICE = pm;
  return { vars, missing };
};

/**
 * THE POSTURE (441 D3/D4). Identical on every estate, and the half of the shape that is a security claim rather
 * than a convenience. Each entry says WHY, because a flag whose reason is unwritten is a flag the next estate
 * copies wrongly.
 */
export const POSTURE: Record<string, { value: string; perEstate?: Record<string, string>; why: string }> = {
  A2A_KMS_BACKEND: {
    value: 'agentic-kms',
    why: 'the vault\'s per-person KEKs come from the estate\'s own tenant; a local KEK cannot work in a deployed Worker',
  },
  A2A_CUSTODY_KMS_BACKEND: {
    value: 'local-aes',
    why: '441 D4 — custody derivation stays local on EVERY estate. Moving it into the tenant would make the KMS operator a custodian of every resident of every estate (ap-federation 440 §A4), a cost no estate has agreed to pay',
  },
  A2A_RELAYER_KMS_BACKEND: {
    value: 'agentic-kms',
    why: '441 D3 — the relayer\'s key is an AKCS key id, never a Worker secret. A Worker secret is readable by anyone who can deploy that Worker',
  },
  AKCS_ACCEPTED_PROTECTION_LEVELS: {
    value: 'CVM_WRAPPED,CVM_DERIVED',
    // Checked rather than assumed: `akcs.ts` already defaults to these two, so an estate that never said is not
    // accepting AZURE_HSM_DIRECT today. The reason to declare it is that a code default is not an estate's
    // statement — change the default and every estate that never said changes with it, silently.
    why: 'the estate STATES which protection levels it accepts back. The code default is the same two, so unset is not a hole today; it is an undeclared posture that a future change to that default would move without anyone deciding',
  },
  DEMO_REQUIRE_GATEWAY_ASSERTION: {
    value: 'true',
    why: 'an estate requires the edge\'s assertion; false admits a request that reached the runtime by another route',
  },
  A2A_ALLOW_LOCAL_MASTER_KEY: {
    value: 'true',
    // Faithnet runs the dedicated subject path (specs/faithnet-subject-custody.md): generic local signing is off, and each
    // person's own signature is audited before it is released. An estate joins this list once it is proved there too.
    perEstate: { faithnet: 'false' },
    // W1 wrote `false` here first, reasoning that with the relayer and the interactions key in the KMS nothing
    // local is left to sign. That was wrong, and the gate caught it before anything was deployed: custody IS
    // local on every estate (D4), key-custody's LocalSecp256k1Signer refuses NODE_ENV=production unless this
    // flag says otherwise, so `false` would have broken custody on both estates. This is the flag D4 pays for.
    why: '441 D4 — custody derivation is local on every estate, and a local signer refuses production unless this says so. It is the cost of D4 made visible, and the day custody moves into the tenant this flag goes with it',
  },
};

/**
 * THE KEYS AN ESTATE POINTS AT RATHER THAN HOLDS (441 D3). Required, per-estate values (each estate's own keys in
 * its own tenant), which is why the shape checks for PRESENCE and never for a value.
 */
export const REQUIRED_KEY_IDS = ['AKCS_RELAY_KEY_ID', 'AKCS_INTERACTIONS_KEY_ID'] as const;

/**
 * THE SECRETS NO ESTATE MAY HOLD (441 D3). Not "discouraged": a raw private key in a Worker secret is the one
 * divergence between our two estates where one side is simply worse, and the gate names it by name.
 */
export const evidencePlaintextForbidden = (name: string) =>
  name === 'CREDENTIAL_EVIDENCE' || name === 'AKCS_CREDENTIAL_ISSUE_TOKEN' || /^(?:ISSUANCE|PRESENTATION)_EVIDENCE_(?:ES256_KEY|ISSUER|AUDIENCE)$/.test(name);

export const FORBIDDEN_SECRETS: Record<string, string> = {
  ISSUANCE_EVIDENCE_ES256_KEY: 'only the isolated credential evidence authority may use the managed key',
  PRESENTATION_EVIDENCE_ES256_KEY: 'the holder prover requests an externally authorized device signature',
  A2A_MASTER_PRIVATE_KEY: 'the relayer\'s key belongs in the estate\'s tenant as AKCS_RELAY_KEY_ID',
  A2A_INTERACTIONS_SESSION_PRIVATE_KEY: 'the interactions session key belongs in the tenant as AKCS_INTERACTIONS_KEY_ID',
};

/** The secrets every estate must hold, by NAME only — the gate never reads a secret's value. */
export const REQUIRED_SECRETS = [
  'A2A_CUSTODY_BRIDGE_SECRET',
  'A2A_CUSTODY_ROOT_KEY',
  'A2A_INTERNAL_MARKER',
  'A2A_MAC_SECRET',
  'A2A_SESSION_SECRET',
  'AKCS_TOKEN',
  'CSRF_SECRET',
  'GATEWAY_ASSERTION_SECRET',
  'GEMINI_API_KEY',
  'INFERENCE_APP_KEY',
  'RPC_URL',
  'SESSION_JWT_SECRETS',
  'TOWN_HEARTBEAT_TOKEN',
] as const;

/**
 * CLOUDFLARE'S TEXT-BINDING LIMIT: a Worker may carry at most 128 plain-text vars and secrets together; one more and the
 * upload is refused (code 10055 — faithnet's runtime on the spec 448 rollout, 2026-12-02, at 90 vars + 38 secrets). An env
 * within TEXT_BINDING_WARN of the limit is WARNED (printed with its count; the shape stays green), and one within
 * TEXT_BINDING_FAIL fails the shape, so the next added setting is a decision, not a refused deploy.
 */
export const TEXT_BINDING_LIMIT = 128;
export const TEXT_BINDING_WARN = 8;
export const TEXT_BINDING_FAIL = 3;
export const textBindingFinding = (vars: number, secrets: number, secretsRead: boolean): { level: 'warn' | 'fail'; total: number; what: string; detail: string } | null => {
  const total = vars + secrets;
  if (total < TEXT_BINDING_LIMIT - TEXT_BINDING_WARN) return null;
  const level = total >= TEXT_BINDING_LIMIT - TEXT_BINDING_FAIL ? 'fail' : 'warn';
  return {
    level, total,
    what: 'text bindings',
    detail: `${vars} var(s) + ${secrets} secret(s)${secretsRead ? '' : ' (secrets not read: the required ones only, a lower bound)'} = ${total} of Cloudflare's ${TEXT_BINDING_LIMIT} (${TEXT_BINDING_LIMIT - total} left; warn within ${TEXT_BINDING_WARN}, fail within ${TEXT_BINDING_FAIL}). Remove a var that equals its code default or is unused, or a secret nothing reads, before adding one`,
  };
};

/**
 * The town's baseline: a var that is the TOWN's, so two estates of one town must agree on it. Listed as prefixes
 * and exact names rather than enumerated addresses, so adding a contract to the town does not edit this file.
 */
// ORCHESTRATION_* is deliberately NOT here: which model providers and models an estate pays for is a product
// choice (an extra), not something two estates of one town must agree on. Only the harness's routing SWITCHES
// are the town's, and those are named exactly below.
const TOWN_PREFIXES = ['AGENT_', 'ALLOWED_METHODS_', 'ALLOWED_TARGETS_', 'SKILL_', 'PLAN_', 'ASSISTANT_', 'NAMES_ROOT_'];
const TOWN_EXACT = new Set([
  'ADOPTED_ONTOLOGY_MANIFEST_DIGEST', 'AKCS_BASE_URL', 'ANSWER_STREAM_DEFAULT', 'APPROVED_HASH_REGISTRY',
  'AP_RUNTIME_AGENT', 'ARD_REGISTRY_ORIGIN', 'CHAIN_ID', 'COMPOSER_MAX_TOKENS', 'CONTRACTS_GENERATION',
  'CUSTODY_POLICY', 'DELEGATION_MANAGER', 'DEMO_SSO_AUD', 'DIGEST_BINDING_ENFORCER', 'ENTRY_POINT',
  'FEDERATION_DOORS', 'INFERENCE_URL', 'KB_RETRIEVAL', 'MOCK_USDC', 'ONTOLOGY_TERM_REGISTRY', 'PAYLOAD_CLASSES_ENFORCER', 'TREASURY_SPEND_POLICY',
  'OPS_RECORDS_DEFAULT', 'PAYMASTER', 'PREVIOUS_ACCOUNT_FACTORIES', 'PAYMASTER_SERVICE', 'PAYMASTER_VERIFYING_SIGNER', 'PAYMENT_ENFORCER',
  'PERMISSIONLESS_SUBREGISTRIES', 'PERMISSIONLESS_SUBREGISTRY', 'PRICED_SUBREGISTRIES', 'PROFILE_RESOLVER',
  'PUBLIC_GRAPH_URL', 'QUORUM_ENFORCER', 'RECEIPT_ANCHOR_REGISTRY', 'RESOLVE_CONTEXT_DEFAULT',
  'SA_BUDGET_LIMIT_UNITS', 'TIMESTAMP_ENFORCER', 'UNIVERSAL_SIGNATURE_VALIDATOR', 'VALUE_ENFORCER',
  'A2A_SERVES_UNPUBLISHED_NAMES', 'ORCHESTRATION_GATEWAY', 'ORCHESTRATION_ROUTE',
]);

export const isTownBaseline = (k: string): boolean =>
  TOWN_EXACT.has(k) || TOWN_PREFIXES.some((p) => k.startsWith(p) && !(k in POSTURE) && !k.startsWith('AKCS_'));

/**
 * Read one env's `vars` out of a wrangler.toml. A purpose-built scan rather than a TOML dependency: we need exactly
 * the `[env.<name>.vars]` tables, and adding a parser to this repo changes every other developer's install.
 */
export const wranglerVars = (tomlPath: string, env: string): Record<string, string> => {
  // A runtime near Cloudflare's limit carries its tuning values in one setting: read here under their own names.
  const { HARNESS_SETTINGS, ...own } = rawWranglerVars(tomlPath, env);
  return HARNESS_SETTINGS ? { ...own, ...parseHarnessSettings(HARNESS_SETTINGS, (name) => name in own) } : own;
};
/** The vars exactly as written: what Cloudflare counts. */
export const rawWranglerVars = (tomlPath: string, env: string): Record<string, string> => {
  const out: Record<string, string> = {};
  let inside = false;
  for (const line of readFileSync(tomlPath, 'utf8').split('\n')) {
    const t = line.trim();
    if (t.startsWith('[')) { inside = t === `[env.${env}.vars]`; continue; }
    if (!inside || !t || t.startsWith('#')) continue;
    const m = /^([A-Z_0-9]+)\s*=\s*(.+)$/.exec(t);
    if (!m) continue;
    // strip a trailing comment, then the quotes TOML requires around a string
    const raw = m[2]!.replace(/\s+#.*$/, '').trim();
    out[m[1]!] = /^(".*"|'.*')$/.test(raw) ? raw.slice(1, -1) : raw;
  }
  return out;
};

/** A set comparison that does not care which order a comma list was written in. */
export const sameList = (a: string, b: string): boolean => {
  const n = (s: string) => [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))].sort().join(',');
  return n(a) === n(b);
};
