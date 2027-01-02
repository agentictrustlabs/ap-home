#!/usr/bin/env -S npx tsx
// THE ONE-CLICK ESTATE BUILD — everything after "Approve", unattended.
//
// spec 441's builder (`scripts/estate-new.mts`) stops at two kinds of step because a human must decide them: OPERATOR
// steps on the KMS, and SIGNER steps that charter agents. The one-click flow moves that decision to ONE place — a town
// operator pressing Approve on the town's createestate site — and then runs every step, including those, as that
// decision. Nothing here charters an agent nobody decided to create: the request it builds is FETCHED from the site
// (signed), which returns one only for an estate a town operator approved — whatever the workflow was dispatched with.
//
// Two ways to host an estate (plan.mts):
//   HOSTED  --part all      one build in the town's GitHub, on the town's accounts
//   OWN     --part town     the town's GitHub: key vault tenant + caller tokens + chain token, sealed to the build key
//           --part estate   the OWNER's GitHub, on the owner's Cloudflare and Vercel: everything else
//           --part finish   the town's GitHub: the .estate name, the town listing, the naming gate
//
//   npx tsx scripts/estate-oneclick/run.mts --estate <id> [--request-id <req>] [--part all|town|estate|finish]
//   npx tsx scripts/estate-oneclick/run.mts --request request.json [--part …] --dry-run    (tests and local runs)
//
// Everything about the TOWN comes from towns/<town>.json (town.mts) — nothing here names faithnet.town.
//
// Resumable and idempotent like estate-new: progress is kept in `.estate-oneclick-<id>.json` (gitignored), a step
// that is done is skipped, and re-running the same request resumes where it stopped.
//
// It DRIVES the existing tools rather than restating them: bootstrap-estate.mts for the custody root and service
// agents; set-estate-secrets.sh for the secrets; rotate-custodian.mts for the harness agent's custody;
// add-estate-agent.mts for the estate agent; check-estate-shape.mts last. The key-vault ceremonies are kms.mts — the
// same commands estate-new runs, held to them by test/kms.test.mts.
//
// --dry-run runs every step against a RECORDING shell and HTTP client: files are written exactly as for real, cloud
// commands are recorded instead of run, and the plan they make is printed. It is how the build is tested.

import { cloudHomeChosen, expressHome, prepareCloudflare, deployCloudflare, checkHomeDeployment, installSettings, waitForHome, checkHomeBuildInputs, homeBuildFile, signInBuildInputs } from './cloudflare-home.mts';
import { declaredReleaseBindings, releaseBindingsMissing, stageReleaseBindings } from './release-bindings.mts';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes, createHash, generateKeyPairSync } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { buildDeclaration, workerNames, type Hosts } from './declaration.mts';
import { stampEnvBlock, appendBlock, fillPlaceholders, TOML_PATHS, commonRuntimeKeys, type App } from './env-blocks.mts';
import { townRow, townRowObject, addEstateRow } from './town-row.mts';
import { sealForOwner, openSealedWith, keyFingerprint } from './custody.mts';
import { reporter, type StepState } from './progress.mts';
import { sealState, openState, fetchCheckpoint, fetchApproved, signedGet, signedPost } from './checkpoint.mts';
import { ID_RE, RESERVED_IDS } from './declaration.mts';
import { existingEstate } from './existing-estate.mts';
import { acceptExistingTenantLabel } from './kms.mts';
import { deriveHomeVars, deriveVars, isTownBaseline, readDeclarations, townVarsFromDeployment, wranglerVars } from '../estate-shape.mts';
import { accreditation } from './accredit.mts';
import { loadTown, resolveTown } from './town.mts';
import { controlEnsure, controlOf, controlPublicationState, controlSignerState } from './kms-control-sync.mts';
import { estateProvisionRequest, provisionEstateSync } from './kms-control.mts';
import { azArgs, readStatus, hostedVault, ensureHomeGate, ensureIssuanceApprover, ensureIssuerVault, ensureKeyVault, issuanceApproverNames, estateTenantLabel, reviewedLegacyTenantLabel, mintEstateToken, retryWhileBusy, withEgress, ISSUER_KEY_SUFFIXES, type AzRun, type CvmRun, type IssuerVault } from './kms.mts';
import { facetValidFrom, issuerAgentOf, issuerOutcome, issuerWork, type FacetState } from './issuer.mts';
import { ESTATE_ISSUER_SUITES, estateIssuerKeyName, type EstateIssuerSuite } from '../../apps/shared/src/estate-issuer-names.ts';
import { ecSigner, parseBuildKey, type Signer } from './signer.mts';
import { stepsFor, type Hosting, type Part } from './plan.mts';
import { ensureNamingGate, ensurePaymentGate } from './naming-gate.mts';
import { DEFAULT_DAILY_CAP } from '../lib/estate-treasury.mts';
import { parseEstateServicesConfig } from '../../apps/home/src/lib/estate-services';
import { NOT_JOINED, type DeclaredEstateServices, estateServicesChoice, estateServicesDocument, parseFederationBlock, publishedFindings } from './federation.mts';
import { homeFederationEnv } from './env-blocks.mts';
import { paymasterServiceOf } from '../../apps/shared/src/paymaster-service.ts';
import { ESTATE_ISSUER_STEPS, ESTATE_ISSUER_STEP_EFFECTS, enrolOutcome, facetTypesWork, foundedOutcome, issuerHostPlan, operatorRequest, parseOperatorIssuerPins, type EstateIssuerStep, type OperatorAct } from './estate-issuer-steps.mts';
import { membershipTrustFile, membershipTrustWorkerConfig, stageIssuerHost, stageIssuerRuntime, stageMembershipBindings } from './estate-membership.mts';
import { ESTATE_ISSUANCE_STEPS, ESTATE_ISSUANCE_STEP_EFFECTS, ISSUANCE_CUSTODY, defaultMailboxAudience, issuanceRecordFile, issuanceWorkerConfigs, issuanceWorkerFiles, issuanceWorkerNames, listenerIssuerKeys, mailboxReceiptVars, mailboxWorkerConfig, emailCredentialDeclared, parseIssuanceRecord, stageServiceBinding, standingWork, stationAuthorityOf, stationCallerWindow, mailboxGatewayConfig, mailboxHomeDelta, typesExport, type EstateIssuanceRecord, type IssuanceFacts, type IssuanceTypeRow } from './estate-issuance-steps.mts';
import type { OperatorIssuerPins } from './estate-issuer-steps.mts';
import { DIRECT_CUSTODY, ESTATE_DIRECT_STEPS, ESTATE_DIRECT_STEP_EFFECTS, RELEASE_HOST_FILES, RELEASE_RECORD_FILE, SIGNER_SECRETS, keyServiceInstall, newReleaseRecord, parsePublicationKeyState, parseReleaseRecord, parseSignerKmsState, publicationKeyCommands, publicationKeyWork, releaseHostConfig, releaseRowOf, initialDirectRecord, routedRecord, sameReleaseSigner, withPublicationKeys, signerCallerCommands, signerCallerSpec, signerCallerPlan, signerCallerWork, signerConfigOf, signerNames, signerWorkerConfig, withReleaseRow, publicationKeyName, type ReleaseAuthority, type ReleaseSignerRecord } from './estate-direct-signing.mts';
import { issuerHostConfigured, routeIssuerPublication } from './estate-membership.mts';
import { routeAuthorityConfig } from './estate-issuance-steps.mts';
import { rulesFileOf, splitRules } from '../lib/estate-rules.mts';
import { mintToken } from './kms.mts';
import { CHAIN_POLL_MS } from '../lib/chain-poll.mts';

/** Chain reads a second an estate may make at its town's gateway (burst: twice that). One budget serves its Home, its
 *  runtime, its vault and everyone in it. It was 20, which one person opening one page used up: the vault then refused
 *  valid delegations as "signature check unavailable" (Ring 0 spec 466 L18). */
const ESTATE_READ_RPS = 200;
/** The same for one issuing Worker: two credentials at once ask for about 45 reads. */
const ISSUING_READ_RPS = 100;

// ── inputs ──────────────────────────────────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (k: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const DRY = argv.includes('--dry-run');
/** The estate was made before this builder: only its credential steps, by its own names (existing-estate.mts). */
const EXISTING = argv.includes('--existing');
const ONLY = arg('only');
const PART = (arg('part') ?? 'all') as Part;
if (!['all', 'town', 'estate', 'finish'].includes(PART)) { console.error(`--part must be all, town, estate or finish (not "${PART}")`); process.exit(2); }
// The site and the request come first (the site is the builder's own town's); the town the estate is FOR is then the
// request's — a town that publishes a descriptor is named in the approved request, never in the dispatch.
const BASE_TOWN = loadTown();
const SITE = process.env.CREATE_ESTATE_SITE || (DRY ? undefined : BASE_TOWN.site);
const CALLBACK = process.env.BUILD_CALLBACK_SECRET;

// The owner's build signs with its BUILD KEY (made in the owner's browser, kept in their GitHub secret); the town's
// parts sign with the town's shared callback secret.
const BUILD_KEY = PART === 'estate' ? parseBuildKey(process.env.ESTATE_BUILD_KEY ?? '') : undefined;
const AUTH: string | Signer | undefined = BUILD_KEY ? await ecSigner(BUILD_KEY.sig) : CALLBACK;

type Result = { homeOrigin: string; hosts: Record<string, string>; agents: Record<string, string>; namingGate?: string };
type Request = {
  requestId: string; id: string; name: string; requestedBy: string; ownerKey: JsonWebKey;
  hosting: Hosting; /** Vercel only when expressly chosen. */ homeProvider?: 'cloudflare' | 'vercel'; repo?: string; workersSubdomain?: string; buildKey?: { enc: JsonWebKey; sig: JsonWebKey };
  /** Finish only: what the owner's build reported at its handover. */
  result?: Result;
  /** Set once the town has delivered the sealed town package. */
  townPackage?: { gatewayTokenHash?: string } | null;
  /** The town the estate is for, when it is not the builder's own: its signed descriptor and the key that signs it. */
  town?: { descriptor: string; signer?: string };
  /** The town's registry writer token, handed to the site when the town joined it (`ap-studio town join --site`). */
  townRegistryToken?: string;
  /** What the estate pays for its people, chosen when it was requested (spec 460 §0d: nothing unless said). Written
   *  into its declaration; the `federation` step reads it from there. */
  estateServices?: DeclaredEstateServices;
};

async function loadRequest(): Promise<Request> {
  const file = arg('request');
  if (file) { const r = JSON.parse(readFileSync(file, 'utf8')) as Request; return { ...r, hosting: r.hosting ?? 'town' }; }
  const id = arg('estate');
  const requestId = arg('request-id');
  if (!id || !SITE || !AUTH) {
    console.error('--estate <id> [--request-id <req>], with the site and a signing key (BUILD_CALLBACK_SECRET, or ESTATE_BUILD_KEY for --part estate) — or --request <file>');
    process.exit(2);
  }
  if (!ID_RE.test(id)) { console.error(`"${id}" is not an estate id`); process.exit(2); }
  const a = await fetchApproved(SITE, id, AUTH) as unknown as Request & { approvedBy: { name: string; address: string }; estateName?: string };
  if (a.id !== id || (requestId && a.requestId !== requestId)) throw new Error(`the site's approved request is ${a.id}/${a.requestId}, not ${id}/${requestId}`);
  console.log(`approved by ${a.approvedBy.name} (${a.approvedBy.address})`);
  if (a.estateName && a.estateName !== `${a.id}.${BASE_TOWN.estateNameRoot}`) throw new Error(`the site's estate name ${a.estateName} does not match its short name ${a.id}`);
  return { ...a, hosting: a.hosting ?? 'town' };
}

const request = await loadRequest();
// A token from the site never shows in the build's log.
if (request.townRegistryToken && process.env.GITHUB_ACTIONS) console.log(`::add-mask::${request.townRegistryToken}`);
// Checked BEFORE anything uses it: the id becomes file names, Worker and Vercel names, and words in a script run on the
// KMS machine. A request that is not exactly this shape is not built.
const die = (msg: string): never => { console.error(msg); process.exit(2); };
if (typeof request.id !== 'string' || !ID_RE.test(request.id) || (RESERVED_IDS.has(request.id) && !EXISTING)) die(`"${request.id}" is not a usable estate id`);
if (!/^0x[0-9a-f]{40}$/.test(String(request.requestedBy))) die('requestedBy must be a lowercased Smart Agent address');
if (!/^req_[A-Za-z0-9]{6,40}$/.test(String(request.requestId))) die('requestId is malformed');
if (!EXISTING && (request.ownerKey?.kty !== 'RSA' || !request.ownerKey.n || (request.ownerKey as { d?: string }).d)) die('ownerKey must be an RSA public key');
if (request.town) {
  if (!/^https:\/\/[^\s]+$/.test(String(request.town.descriptor))) die('town.descriptor must be an https URL');
  if (request.town.signer !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(String(request.town.signer))) die('town.signer must be an address');
  process.env.TOWN_DESCRIPTOR_URL ??= request.town.descriptor;
  if (request.town.signer) process.env.TOWN_DESCRIPTOR_SIGNER ??= request.town.signer;
}
// The town: its profile file, or (TOWN_DESCRIPTOR_URL) its signed descriptor, checked — then every script reads the same.
const TOWN = await resolveTown();
const OWN = request.hosting === 'own';
/** The Home's gate is its vault key (ap-home #279) for a HOSTED estate on a town rooted at AP Commons. Elsewhere —
 *  an own-accounts estate, or a town whose names live on its own chain (the names step registers the gate there
 *  BEFORE the Home exists) — the legacy naming/payment gate keys remain, until those paths take the vault key too. */
function useVaultGate(): boolean { return !OWN && namesAtCommons(); }
// An estate built before the label was bound to its request holds a tenant named `<town>/<id>`. The operator who
// reviewed it says so on the command; anything but that exact name is refused (kms.mts `reviewedLegacyTenantLabel`).
const reviewedTenant = process.env.ESTATE_REVIEWED_LEGACY_TENANT;
const TOML_OF = (app: App) => readFileSync(TOML_PATHS[app], 'utf8');
const existing = !EXISTING ? null : (() => {
  try {
    return existingEstate({ id: request.id, town: TOWN.town, step: arg('only'), record: JSON.parse(readFileSync(`estates/${request.id}.estate.json`, 'utf8')),
      tomls: { runtime: TOML_OF('runtime'), vault: TOML_OF('vault'), edge: TOML_OF('edge'), homeMcp: TOML_OF('homeMcp') }, workersSubdomain: process.env.WORKERS_SUBDOMAIN || TOWN.hosted.workersSubdomain });
  } catch (e) { return die(e instanceof Error ? e.message : String(e)); }
})();
if (existing) { process.env.DEPLOYMENT = existing.deployment; acceptExistingTenantLabel(existing.tenant); }
const tenantLabel = existing ? existing.tenant : reviewedTenant ? reviewedLegacyTenantLabel(TOWN.town, request.id, reviewedTenant) : estateTenantLabel(TOWN.town, TOWN.chain.id, request);
if (reviewedTenant) console.log(`key service tenant: the operator-reviewed legacy label ${tenantLabel}; no tenant is created under it`);
if (!['town', 'own'].includes(request.hosting)) die(`hosting must be town or own, not ${request.hosting}`);
if (OWN && PART === 'all') die('this estate is on its owner\'s own accounts: run --part town, estate or finish');
if (!OWN && PART !== 'all') die('this estate is hosted by the town: run --part all');
if (OWN) {
  if (!/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(String(request.repo))) die('repo must be owner/name');
  if (!/^[a-z0-9-]{1,63}$/.test(String(request.workersSubdomain))) die('workersSubdomain must be a workers.dev subdomain');
  const bk = request.buildKey;
  if (bk?.enc?.kty !== 'RSA' || (bk.enc as { d?: string }).d || bk?.sig?.kty !== 'EC' || (bk.sig as { d?: string }).d) die('buildKey must be the two PUBLIC halves');
}
if (BUILD_KEY) {
  // The key in this GitHub must be the one the owner made for THIS estate.
  const same = (await keyFingerprint(BUILD_KEY.enc)) === (await keyFingerprint(request.buildKey!.enc)) && BUILD_KEY.sig.x === request.buildKey!.sig.x && BUILD_KEY.sig.y === request.buildKey!.sig.y;
  if (!same) die(`ESTATE_BUILD_KEY is not the build key of ${request.id} — paste ${request.id}-build-key.json from when you created it`);
}

const env = (k: string, required = !DRY): string => {
  const v = process.env[k] ?? '';
  if (!v && required) throw new Error(`${k} is not set — see oneclick/README.md "One-time setup"`);
  return v;
};

const AP_TOWN = process.env.AP_TOWN_DIR || '../ap-town';
const STATE_FILE = PART === 'all' || PART === 'estate' ? `.estate-oneclick-${request.id}.json` : `.estate-oneclick-${request.id}-${PART}.json`;
const LOCAL = `.estate-${request.id}.local`;
const GATEWAY = process.env.CHAIN_GATEWAY_URL || TOWN.chain.gateway;
const WORKERS_SUBDOMAIN = OWN ? request.workersSubdomain! : (process.env.WORKERS_SUBDOMAIN || TOWN.hosted.workersSubdomain);
const REPO = OWN ? request.repo! : (process.env.AP_HOME_REPO || TOWN.hosted.repo);

// ── the shell and HTTP the steps use: real, or recording ────────────────────────────────────────────────────
export interface Ctx {
  sh: (cmd: string, args: string[], o?: { cwd?: string; input?: string; env?: Record<string, string>; secret?: boolean }) => string;
  http: (url: string, init?: RequestInit) => Promise<{ status: number; ok?: boolean; json: () => Promise<any> }>;
  recorded: string[];
}

const fakeUuid = (seed: string) => { const h = createHash('sha256').update(seed).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`; };
const fakeAddr = (seed: string) => `0x${createHash('sha256').update(seed).digest('hex').slice(0, 40)}`;

function makeCtx(): Ctx {
  const recorded: string[] = [];
  if (!DRY) {
    return {
      recorded,
      sh: (cmd, args, o = {}) => {
        try {
          return execFileSync(cmd, args, { cwd: o.cwd, input: o.input, env: { ...process.env, ...(o.env ?? {}) }, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['pipe', 'pipe', o.secret || cmd === 'az' ? 'pipe' : 'inherit'] });
        } catch (e) {
          // stdout is captured, so a failing check (`pnpm check`, …) would say nothing. Show its tail — never a secret one's.
          // az's stderr is captured (retryWhileBusy reads Azure's Conflict from it); shown here unless the call is secret.
          if (cmd === 'az' && !o.secret) { const err = String((e as { stderr?: unknown }).stderr ?? '').trim(); if (err) process.stderr.write(`${err}\n`); }
          const out = String((e as { stdout?: unknown }).stdout ?? '');
          if (!o.secret && out.trim()) process.stderr.write(`--- last output of ${cmd} ${args[0] ?? ''} ---\n${out.trim().split('\n').slice(-80).join('\n')}\n---\n`);
          throw e;
        }
      },
      http: async (url, init) => { const r = await fetch(url, init); return { status: r.status, ok: r.ok, json: () => r.json() }; },
    };
  }
  // A key custody that remembers what the dry run created, so a re-status sees it.
  // An estate whose key vault a real build already made is read as made: its tenant, its three callers, its keys.
  const built = existsSync(`.estate-oneclick-${request.id}.json`) && (JSON.parse(readFileSync(`.estate-oneclick-${request.id}.json`, 'utf8')) as { done?: string[] }).done?.includes('key-vault') === true;
  const kms = { tenant: built, callers: new Set<string>(built ? ['vault', 'runtime', 'home'].map((r) => `${request.id}-${r}`) : []),
    keys: (built ? Object.fromEntries(['relay', 'interactions-session', 'home-gate'].map((n) => [`${request.id}-${n}`, fakeUuid(n)])) : {}) as Record<string, string> };
  const cvmOut = (s: string) => `Enable succeeded: \n[stdout]\n${s}\n\n[stderr]\n`;
  return {
    recorded,
    sh: (cmd, args, o = {}) => {
      const line = `${o.cwd ? `(cd ${o.cwd}) ` : ''}${cmd} ${args.join(' ')}${o.input !== undefined ? '  <<< [stdin]' : ''}`;
      recorded.push(line);
      const joined = args.join(' ');
      if (cmd === 'az') {
        const script = args[args.indexOf('--scripts') + 1] ?? '';
        if (/ status 2>/.test(script)) return cvmOut(`KMS ${JSON.stringify({ tenant: kms.tenant, label: kms.tenant ? tenantLabel : undefined, issuerPurposes: ['ES256_STATUS_SHA256'], approverPurposes: kms.callers.has(request.id + '-issuance-approver') ? ['EIP712'] : null, callers: [...kms.callers], keys: kms.keys, runtime: kms.callers.has(request.id+"-runtime") ? {callerId:fakeUuid("runtime"), signingPurposes:TOWN.kms.runtimeSigningPurposes.split(",")} : null })}`);
        if (script.includes('create-tenant')) kms.tenant = true;
        for (const m of script.matchAll(/bind-caller .*?--subject (\S+)/g)) kms.callers.add(m[1]);
        if (script.includes('create-key') && script.includes(`--name ${request.id}-issuance-approver`)) { kms.keys[`${request.id}-issuance-approver`] = fakeUuid('issuance-approver'); return cvmOut(''); }
        if (script.includes('create-key') && script.includes('--algorithm P256')) {
          for (const m of script.matchAll(/--name (\S+-issuer-\S+)/g)) kms.keys[m[1]] = fakeUuid(m[1]);
          return cvmOut('');
        }
        if (script.includes('AP_PROVISION_DONE')) {
          for (const purpose of ['relay','interactions-session','home-gate']) {
            if (script.includes('--purpose '+purpose)) kms.keys[request.id+'-'+purpose] = fakeUuid(purpose);
          }
          return cvmOut('AP_PROVISION_DONE');
        }
        if (script.includes('create-key')) {
          kms.keys[`${request.id}-relay`] = fakeUuid('relay');
          kms.keys[`${request.id}-interactions-session`] = fakeUuid('interactions');
          return cvmOut(`relay ${fakeUuid('relay')}\ninteractions-session ${fakeUuid('interactions')}`);
        }
        if (script.includes('mint-token')) return cvmOut('eyJhbGciOiJkcnkifQ.e30.dry');
        if (script.includes('EGRESS')) return cvmOut('EGRESS 404');
        return cvmOut('');
      }
      if (cmd === 'npx' && joined.includes('d1 create')) return `{"uuid": "${fakeUuid(joined)}"}\n database_id = "${fakeUuid(joined)}"`;
      if (cmd === 'npx' && joined.includes('kv namespace create')) return `id = "${createHash('sha256').update(joined).digest('hex').slice(0, 32)}"`;
      if (cmd === 'npx' && joined.includes('bootstrap-estate.mts')) {
        writeFileSync(LOCAL, [`ESTATE=${request.id}`, `RPC_URL=${GATEWAY}/?k=dry`, `A2A_MASTER_PRIVATE_KEY=0x${'1'.repeat(64)}`, `A2A_INTERACTIONS_SESSION_PRIVATE_KEY=0x${'2'.repeat(64)}`, `A2A_CUSTODY_ROOT_KEY=0x${'3'.repeat(64)}`, `INTERACTIONS_SERVICE_SA=${fakeAddr('i' + request.id)}`, `HARNESS_AGENT_SA=${fakeAddr('h' + request.id)}`].join('\n') + '\n', { mode: 0o600 });
      }
      if (cmd === 'npx' && joined.includes('add-estate-agent.mts')) return `estate:        ${request.id}\nestate agent:  ${fakeAddr('estate' + request.id)}   (salt 2 over the estate's interactions key)\n`;
      if (cmd === 'git' && joined.startsWith('diff --name-only')) return OWN ? '' : 'apps/town-agent/wrangler.toml\napps/registry/wrangler.toml\n';
      return '';
    },
    http: async (url, init) => {
      recorded.push(`HTTP ${init?.method ?? 'GET'} ${url}`);
      // The Home's settings: their NAMES and types only, never a value.
      if (url.includes('api.vercel.com') && url.includes('/env')) recorded.push(`  home env: ${JSON.parse(String(init?.body ?? '[]')).map((e: { key: string; type: string }) => `${e.key}(${e.type})`).join(' ')}`);
      if (url.includes('api.vercel.com') && url.includes('/projects') && init?.method === 'POST') return { status: 200, json: async () => ({ id: 'prj_dry', name: workerNames(request.id).home }) };
      if (url.includes('api.vercel.com') && url.includes('/domains')) return { status: 200, json: async () => ({ domains: [{ name: `${workerNames(request.id).home}.vercel.app` }] }) };
      if (url.includes('api.vercel.com') && url.includes('/deployments') && init?.method === 'POST') return { status: 200, json: async () => ({ id: 'dpl_dry', readyState: 'READY' }) };
      if (url.includes('api.vercel.com') && url.includes('/deployments/')) return { status: 200, json: async () => ({ readyState: 'READY' }) };
      if (url.includes('api.vercel.com') && url.includes('/integrations/configurations')) return { status: 200, json: async () => ([{ id: 'icfg_dry', slug: 'upstash' }]) };
      if (url.includes('api.vercel.com') && url.includes('/storage/stores/integration/direct')) { recorded.push(`  home store: ${String(init?.body)}`); return { status: 200, json: async () => ({ store: { id: 'store_dry' } }) }; }
      if (url.includes('api.vercel.com') && url.includes('/connections')) return { status: 201, json: async () => ({}) };
      if (url.includes('interactions-session-key')) return { status: 200, json: async () => ({ address: fakeAddr('kms-interactions' + request.id) }) };
      return { status: 200, json: async () => ({}) };
    },
  };
}

// ── state ───────────────────────────────────────────────────────────────────────────────────────────────────
type State = { done: string[]; owedDeploys?: string[]; deployedDigest?: string; homeHost?: string; vercelProjectId?: string; kvStoreId?: string; kvConnected?: boolean; gatewayTokenHash?: string; nameRegistered?: boolean; federationHome?: string; issuerDeployed?: string; issuerTokenInstalled?: boolean; notes: string[]; operatorNotes: string[] };
const state: State = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { done: [], notes: [], operatorNotes: [] };
const save = () => {
  // A preview of a single step can be run in a live checkout. Keep the real build checkpoint intact.
  if (DRY && ONLY) return;
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
};

const DECL = `estates/${request.id}.estate.json`;
const decl = (): any => {
  const d = JSON.parse(readFileSync(DECL, 'utf8'));
  // Where an existing estate's Workers answer, readable but never written into its record.
  if (existing && !d.hosts) Object.defineProperty(d, 'hosts', { value: existing.hosts, enumerable: false });
  return d;
};
const writeDecl = (d: unknown) => writeFileSync(DECL, `${JSON.stringify(d, null, 2)}\n`);
/** This estate's own sections of every Worker's wrangler.toml, hashed: what a deploy puts live. */
function deployedDigest(): string {
  const envOf = (line: string) => /^\[+env\.([a-z0-9-]+)[.\]]/.exec(line)?.[1];
  const h = createHash('sha256');
  for (const app of Object.keys(TOML_PATHS) as App[]) {
    const lines = readFileSync(TOML_PATHS[app], 'utf8').split('\n');
    const from = lines.findIndex((l) => envOf(l) === request.id);
    const to = lines.findIndex((l, i) => i > from && envOf(l) !== undefined && envOf(l) !== request.id);
    h.update(app + '\n' + (from < 0 ? '' : lines.slice(from, to < 0 ? undefined : to).join('\n')) + '\n');
  }
  return h.digest('hex');
}
const names = existing ? existing.names : workerNames(request.id);
// Cloudflare unless Vercel is expressly chosen, by the request or by the operator (ESTATE_HOME_PROVIDER).
// A saved Vercel project always retains its original origin.
const cloudHome = cloudHomeChosen({ id: request.id, own: OWN, vercelProjectId: state.vercelProjectId,
  declared: existsSync(DECL) ? JSON.parse(readFileSync(DECL, 'utf8')) : null,
  express: expressHome(request.homeProvider, process.env.ESTATE_HOME_PROVIDER) });
if (cloudHome && !TOWN.deployment) throw Error('A Cloudflare Home needs a town with its own signed record. For a Vercel Home, say so expressly: ESTATE_HOME_PROVIDER=vercel');
let verifiedGateId: string | undefined; // in memory only. A resumed Home rechecks its own vault.
let cloudBuild: Record<string,string> | undefined;
const localVars = (): Record<string, string> => Object.fromEntries(readFileSync(LOCAL, 'utf8').split('\n').filter((l) => /^[A-Z_0-9]+=/.test(l)).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^'(.*)'$/, '$1')]; }));
const ctx = makeCtx();
const wrangler = (args: string[], o: Parameters<Ctx['sh']>[2] = {}) => ctx.sh('npx', ['--no', 'wrangler', ...args], o);
/**
 * COMMANDS THAT DO NOT WAIT FOR EACH OTHER. A build ran some forty Cloudflare commands one after another, each a second
 * or two of start-up and one request. `shAsync` is `ctx.sh` without blocking; `together` runs several sequences at once.
 * A dry run runs them one after another, in the order given, so what it records reads as it always did.
 * The FIRST sequence is run alone before the rest: a command that finds the Cloudflare sign-in expired renews it, and
 * commands started together would each try to, with the same single-use renewal token.
 */
const shAsync = (cmd: string, args: string[], o: Parameters<Ctx['sh']>[2] & { quiet?: boolean } = {}): Promise<string> => DRY
  ? Promise.resolve().then(() => ctx.sh(cmd, args, o))
  : new Promise<string>((res, rej) => {
    const child = execFile(cmd, args, { cwd: o.cwd, env: { ...process.env, ...(o.env ?? {}) }, encoding: 'utf8', maxBuffer: 1 << 26 }, (e, out, err) => {
      if (!e) { if (!o.secret && err.trim()) process.stderr.write(err); return res(out); }
      if (!o.secret && !o.quiet) process.stderr.write(`--- ${cmd} ${args.slice(0, 4).join(' ')} failed ---\n${(out + '\n' + err).trim().split('\n').slice(-80).join('\n')}\n---\n`);
      rej(new Error(o.secret ? `${cmd} ${args[2] ?? ''} failed` : `${cmd} ${args.slice(0, 5).join(' ')} failed: ${(err + '\n' + out).trim().split('\n').slice(-12).join('\n')}`));
    });
    child.stdin?.end(o.input ?? '');
  });
const wranglerAsync = (args: string[], o: Parameters<Ctx['sh']>[2] & { quiet?: boolean } = {}) => shAsync('npx', ['--no', 'wrangler', ...args], o);
/** A command whose refusal may mean "it is there already": true when it ran, false when it refused in that way. */
const wranglerUnless = async (args: string[], already: RegExp): Promise<boolean> => {
  try { await wranglerAsync(args, { quiet: true }); return true; } catch (e) { if (already.test(String(e))) return false; process.stderr.write(String(e) + '\n'); throw e; }
};
/** True when no command will renew the Cloudflare sign-in in the next few minutes: an API token, or a sign-in with time left. */
function signInHolds(): boolean {
  if (process.env.CLOUDFLARE_API_TOKEN) return true;
  try {
    const at = /expiration_time\s*=\s*"([^"]+)"/.exec(readFileSync(join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), '.wrangler', 'config', 'default.toml'), 'utf8'))?.[1];
    return !!at && Date.parse(at) - Date.now() > 5 * 60_000;
  } catch { return false; }
}
async function together(tasks: Array<() => Promise<unknown>>, o: { led?: boolean } = {}): Promise<void> {
  if (!tasks.length) return;
  if (DRY) { for (const t of tasks) await t(); return; }
  // `led`: a Cloudflare command has already run alone in this step. No leader is needed either while the sign-in has
  // minutes left, or where a token is used that is never renewed.
  const led = o.led || signInHolds();
  if (!led) await tasks[0]!();
  const rest = await Promise.allSettled(tasks.slice(led ? 0 : 1).map((t) => t()));
  const failed = rest.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
}
/** Several secrets of one Worker in one command (values on stdin, never in the arguments). */
const putSecrets = (app: App, values: Record<string, string>) => wranglerAsync(['secret', 'bulk', '--env', request.id, '-c', TOML_PATHS[app]], { input: JSON.stringify(values), secret: true });
// ap-town pins wrangler 3, whose `kv key` has no --remote: the town KV calls use THIS repo's pinned wrangler binary by path. `npx --no` never fetches an unpinned copy (audit P7-3).
const townWrangler = (args: string[], o: Parameters<Ctx['sh']>[2] = {}) => ctx.sh(resolve(process.cwd(), 'node_modules/.bin/wrangler'), args, o);
const putSecret = (app: App, name: string, value: string) => wrangler(['secret', 'put', name, '--env', request.id, '-c', TOML_PATHS[app]], { input: value, secret: true });
// From the Worker's own folder: a stamped `[env.<id>.build]` command (the runtime's vault preflight) runs relative to it.
/**
 * Make the estate's relay key and give it enough of the chain's coin to create its two service agents. Gas on
 * faithchain is nearly free, but a key with NO balance is refused ("Upfront cost exceeds account balance", which
 * viem reports as `Method "eth_estimateGas" is not supported`). The key goes to `file` (0600) for bootstrap-estate.
 */
async function fundNewRelay(funderKey: string, rpcUrl: string, file: string): Promise<void> {
  const { createPublicClient, createWalletClient, http, formatEther } = await import('viem');
  const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts');
  const relay = generatePrivateKey();
  writeFileSync(file, relay, { mode: 0o600 });
  const relayAddr = privateKeyToAccount(relay).address;
  const funder = privateKeyToAccount(funderKey as `0x${string}`);
  const pc = createPublicClient({ pollingInterval: CHAIN_POLL_MS, transport: http(rpcUrl) });
  const fees = await pc.estimateFeesPerGas().catch(async () => ({ maxFeePerGas: await pc.getGasPrice() }));
  const perGas = (fees as { maxFeePerGas?: bigint; gasPrice?: bigint }).maxFeePerGas ?? (fees as { gasPrice?: bigint }).gasPrice ?? 0n;
  // The relay also pays for the custody hand-over, the estate agent and — on a town that joined the federation coin —
  // the estate's treasury and its payments setup (the `federation` step: up to 8 userOps): budget ~20 transactions of 6M gas.
  const need = perGas * 120_000_000n;
  if (need === 0n) return;
  const have = await pc.getBalance({ address: funder.address });
  if (have < need * 2n) throw new Error(`the town's funder ${funder.address} has ${formatEther(have)} — top it up on ${TOWN.chain.name} (each estate needs about ${formatEther(need)})`);
  const wallet = createWalletClient({ account: funder, transport: http(rpcUrl) });
  const hash = await wallet.sendTransaction({ account: funder, to: relayAddr, value: need, chain: null });
  await pc.waitForTransactionReceipt({ hash });
  console.log(`  funded the estate's relay ${relayAddr} with ${formatEther(need)} from ${funder.address}`);
}

/**
 * Give the runtime's relay signer (a key-vault key: it broadcasts the estate's bundles) gas on the town's chain, from
 * the town's funder, topping it up when it is below half. Gas is nearly free on a town's chain, but a sender with NO
 * balance has every bundle sit unmined (fr-estate-4). The address comes from the runtime itself (GET /agent/relay-key).
 */
async function fundRuntimeRelay(): Promise<void> {
  const funderKey = process.env.ESTATE_FUNDER_PRIVATE_KEY;
  if (DRY || OWN || !funderKey) return;
  const d = decl();
  await waitForHealth(`${d.hosts.runtime}/health`);
  const r = await ctx.http(`${d.hosts.runtime}/agent/relay-key`);
  const relay = r.status === 200 ? String((await r.json()).address ?? '') : '';
  if (!/^0x[0-9a-fA-F]{40}$/.test(relay)) throw new Error(`the runtime would not report its relay signer (${r.status}) — its bundles could not be paid for`);
  const { createPublicClient, createWalletClient, http, parseEther, formatEther } = await import('viem');
  const { privateKeyToAccount } = await import('viem/accounts');
  const rpcUrl = localVars().RPC_URL;
  if (!rpcUrl) throw new Error('the custody file has no RPC_URL — re-run from chain-access');
  const pc = createPublicClient({ pollingInterval: CHAIN_POLL_MS, transport: http(rpcUrl) });
  const want = parseEther('0.01');
  const have = await pc.getBalance({ address: relay as `0x${string}` });
  if (have * 2n >= want) return;
  const funder = privateKeyToAccount(funderKey as `0x${string}`);
  if ((await pc.getBalance({ address: funder.address })) < want - have) throw new Error(`the town's funder ${funder.address} cannot give the runtime's relay ${formatEther(want - have)} on ${TOWN.chain.name} — the town funds it when it joins the site (ap-studio town join --site <site> --run)`);
  const wallet = createWalletClient({ account: funder, transport: http(rpcUrl) });
  const hash = await wallet.sendTransaction({ account: funder, to: relay as `0x${string}`, value: want - have, chain: null });
  await pc.waitForTransactionReceipt({ hash });
  console.log(`  gave the runtime's relay signer ${relay} ${formatEther(want - have)} for gas`);
}

/** A Worker's brand-new workers.dev address takes a little while to answer after its first deploy. Wait for 200. */
async function waitForHealth(url: string): Promise<void> {
  for (let i = 0; i < 36; i++) {
    try { if ((await ctx.http(url)).status === 200) return; } catch { /* not up yet */ }
    if (!DRY) await new Promise((r) => setTimeout(r, 5_000));
  }
  throw new Error(`${url} did not answer within 3 minutes of its deploy`);
}
/** The declaration's release bindings (estate-shape.mts `ReleaseBindings`); empty for an estate that declares none. */
const releaseBindings = () => declaredReleaseBindings(decl());
/**
 * `wrangler deploy` puts the estate's block live as it stands, and removes every binding the block lacks. So the
 * runtime is never deployed from a block that lacks a declared release binding: the credential path would go with it.
 */
/**
 * A DEPLOY LEFT FOR LATER. Three commissioning steps in a row each changed the vault's and the runtime's settings and
 * deployed both: five deploys where two carry all of it. A step run with ESTATE_DEFER_DEPLOYS=vault,runtime writes
 * its settings and records the deploy as owed; the next step that is not told to defer deploys what is owed, the
 * vault before it starts (other Workers bind its entrypoints) and the rest before its own deploy or when it ends.
 * What is owed is in the build's state file, so a build that stops in between still deploys it.
 */
const DEFER = (process.env.ESTATE_DEFER_DEPLOYS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const DEPLOY_ORDER: App[] = ['vault', 'runtime', 'edge', 'homeMcp'];
async function deployOwed(before?: App): Promise<void> {
  if (DRY) return;
  for (const app of DEPLOY_ORDER) {
    if (app === before) return;
    if (state.owedDeploys?.includes(app) && !DEFER.includes(app)) { console.log(`  ${names[app]}: deploying what earlier steps left for it`); await deployWorker(app); }
  }
}
const deployWorker = async (app: App, o: { quiet?: boolean } = {}): Promise<string> => {
  if (app === 'runtime' && existsSync(DECL)) {
    const lacking = releaseBindingsMissing(readFileSync(TOML_PATHS.runtime, 'utf8'), request.id, releaseBindings());
    if (lacking.length) throw new Error(`${TOML_PATHS.runtime} [env.${request.id}] lacks the declared release bindings ${lacking.join(', ')}: a deploy would remove them from ${names.runtime}. Run --only release-bindings first`);
  }
  // An existing estate's container images stay as they are: a credential step changes settings and bindings, not them.
  const containers = existing && readFileSync(TOML_PATHS[app], 'utf8').includes(`[[env.${request.id}.containers]]`) ? ['--containers-rollout', 'none'] : [];
  if (!DRY && DEFER.includes(app)) {
    state.owedDeploys = [...new Set([...(state.owedDeploys ?? []), app])];
    save();
    console.log(`  ${names[app]}: its settings are written; its deploy is left for the next step that deploys`);
    return '';
  }
  await deployOwed(app);
  const out = await wranglerAsync(['deploy', '--env', request.id, '-c', 'wrangler.toml', ...containers], { cwd: dirname(TOML_PATHS[app]), ...o });
  if (!DRY && state.owedDeploys?.includes(app)) { state.owedDeploys = state.owedDeploys.filter((x) => x !== app); save(); }
  return out;
};
/** One script on the town's key-custody CVM. */
const cvm: CvmRun = retryWhileBusy((script: string, o?: { secret?: boolean }) => ctx.sh('az', azArgs(TOWN.kms, script), { secret: o?.secret }), { log: (l) => console.log(l) });
/** Everything this estate needs of the key custody — tenant, callers, signing keys — in one request, where the
 *  operator has the key service's control plane (kms-control-sync.mts). The steps below then find it all there, so
 *  none of them opens the unseal path or waits on the node. Without the control plane this does nothing. */
const provisionCustody = (label: string) => {
  const control = controlOf();
  if (!control || DRY || !/^estate-[a-f0-9]{32}$/.test(label)) return;
  const made = provisionEstateSync(control, estateProvisionRequest(TOWN.kms, request.id, label, { approver: true })).made;
  console.log(`key custody: one request to the control plane (${made.tenant ? 'tenant made' : 'tenant was there'}; ${made.callers.length} callers and ${made.keys.length} keys made)`);
};
const az: AzRun = (args) => ctx.sh('az', args);

/** Set (or replace) one var in this estate's [env.<id>.vars] of a wrangler.toml. */
function setVar(app: App, key: string, value: string) {
  const path = TOML_PATHS[app];
  const s = readFileSync(path, 'utf8');
  const head = `[env.${request.id}.vars]`;
  const at = s.indexOf(head);
  if (at < 0) throw new Error(`no ${head} in ${path}`);
  const end = s.indexOf('\n[', at + head.length);
  const block = s.slice(at, end < 0 ? undefined : end);
  // A JSON value (ISSUER) goes in a TOML literal string: its double quotes stay as they are (wranglerVars reads both).
  if (/['\n]/.test(value) && value.includes('"')) throw new Error(`${key}: a value with both quote kinds or a newline cannot be one TOML line`);
  const line = value.includes('"') ? `${key} = '${value}'` : `${key} = "${value}"`;
  const re = new RegExp(`^${key}\\s*=.*$`, 'm');
  const next = re.test(block) ? block.replace(re, line) : block.replace(head, `${head}\n${line}`);
  writeFileSync(path, s.slice(0, at) + next + (end < 0 ? '' : s.slice(end)));
}

function varsOf(app: App): Record<string, string> {
  const s = readFileSync(TOML_PATHS[app], 'utf8');
  const head = `[env.${request.id}.vars]`;
  const at = s.indexOf(head);
  if (at < 0) return {};
  const end = s.indexOf('\n[', at + head.length);
  const out: Record<string, string> = {};
  for (const m of s.slice(at + head.length, end < 0 ? undefined : end).matchAll(/^([A-Z0-9_]+)\s*=\s*"(.*)"\s*$/gm)) out[m[1]] = m[2];
  return out;
}

function removeVar(app: App, key: string) {
  const path = TOML_PATHS[app];
  const s = readFileSync(path, 'utf8');
  const head = `[env.${request.id}.vars]`;
  const at = s.indexOf(head);
  if (at < 0) return;
  const end = s.indexOf('\n[', at + head.length);
  const block = s.slice(at, end < 0 ? undefined : end).replace(new RegExp(`^${key}\\s*=.*\\n?`, 'm'), '');
  writeFileSync(path, s.slice(0, at) + block + (end < 0 ? '' : s.slice(end)));
}

/**
 * THE TOWN'S OWN SETTINGS, NOT THE SIBLING'S. The estate was stamped from the template estate, whose town-wide values
 * are faithchain's. For a town with its own deployment record, every chain setting is set from that record, the town's
 * own services replace faithnet's, and anything left that names faithchain is removed and said — an absent setting
 * fails at boot, a wrong chain's address fails at the first signature.
 */
/**
 * A descriptor town's chain gateway and services are workers.dev Workers, often on the SAME Cloudflare account as the
 * estate: without `global_fetch_strictly_public` Cloudflare refuses that fetch (error 1042), so the vault cannot check
 * a signature on chain and the runtime's /rpc answers nothing. The flag goes on this estate's env only (an env's
 * compatibility_flags replace the top level's, so the top level's are kept); faithnet's estates are untouched.
 */
function publicFetch(): void {
  for (const app of Object.keys(TOML_PATHS) as App[]) {
    const path = TOML_PATHS[app];
    const toml = readFileSync(path, 'utf8');
    const head = `[env.${request.id}]`;
    const at = toml.indexOf(head + '\n');
    if (at < 0) throw new Error(`${path} has no ${head}`);
    const end = toml.indexOf('\n[', at + head.length);
    const block = toml.slice(at, end < 0 ? undefined : end);
    if (block.includes('global_fetch_strictly_public')) continue;
    const top = /^compatibility_flags\s*=\s*\[([^\]]*)\]/m.exec(toml)?.[1] ?? '';
    const flags = [...top.split(',').map((f) => f.trim().replace(/^"|"$/g, '')).filter(Boolean), 'global_fetch_strictly_public'];
    const line = `compatibility_flags = [${[...new Set(flags)].map((f) => JSON.stringify(f)).join(', ')}]`;
    writeFileSync(path, toml.slice(0, at + head.length + 1) + line + '\n' + toml.slice(at + head.length + 1));
  }
}

function retownVars() {
  publicFetch();
  const { vars: chain } = townVarsFromDeployment(TOWN.deployment!);
  const own: Record<string, string> = { ...chain, CONTRACTS_GENERATION: '5', ARD_REGISTRY_ORIGIN: TOWN.discoveryA2a, PUBLIC_GRAPH_URL: TOWN.discoveryA2a };
  for (const app of Object.keys(TOML_PATHS) as App[]) {
    for (const [k, v] of Object.entries(varsOf(app))) {
      if (k in own) { if (v !== own[k]) setVar(app, k, own[k]); continue; }
      if (!isTownBaseline(k)) continue;
      // Kept: the shared key custody and the town-independent knobs. Removed: anything that points at faithchain.
      const faithchain = /^0x[0-9a-fA-F]{40}$/.test(v) || /faithnet|faithchain|34348/.test(v) || k === 'FEDERATION_DOORS' || k === 'PAYMASTER_VERIFYING_SIGNER';
      if (faithchain && k !== 'AKCS_BASE_URL') {
        removeVar(app, k);
        state.notes.push(`${app}: ${k} removed — the template's value is faithchain's and ${TOWN.displayName} has none yet`);
      }
    }
  }
  // THE TOWN'S PAYMASTER SERVICE (ERC-7677) is the record's to say, and the runtime is the one Worker that builds
  // sponsored operations: stamped when the town's paymaster has a verifying signer, absent when it does not.
  if (own.PAYMASTER_SERVICE) setVar('runtime', 'PAYMASTER_SERVICE', own.PAYMASTER_SERVICE);
  else removeVar('runtime', 'PAYMASTER_SERVICE');
}

/** A resumed build finds what an earlier attempt created instead of failing on "already exists". */
/** The account's D1 databases by name. Empty on a dry run, and when the listing cannot be read (each is then made, and an existing one says so). */
function listD1(): Map<string, string> {
  if (DRY) return new Map();
  try { return new Map((JSON.parse(wrangler(['d1', 'list', '--json'])) as Array<{ name: string; uuid: string }>).map((d) => [d.name, d.uuid])); } catch { return new Map(); }
}
/** A KV namespace's title: `<worker>-<binding, kebab-case>` (`grace-chapel-runtime-bridge-nonces`) — the Worker is in it,
 *  so two Workers with the same binding name never share a namespace. Created WITHOUT --env, because wrangler 4 titles
 *  an env namespace `<env>-<BINDING>`, which has no Worker in it. */
const kvTitle = (app: App, binding: string) => `${names[app]}-${binding.toLowerCase().replace(/_/g, '-')}`;
/** The account's KV namespaces: title to id. */
async function listKv(): Promise<Map<string, string>> {
  if (DRY) return new Map();
  try { return new Map((JSON.parse(await wranglerAsync(['kv', 'namespace', 'list'], { quiet: true })) as Array<{ id: string; title: string }>).map((k) => [k.title, k.id])); } catch { return new Map(); }
}

/** Vercel's API, on the town's team (hosted) or on the owner's own account — a team only if they name one. */
const vercel = (path: string, init?: RequestInit) => {
  const team = env('VERCEL_TEAM_ID', !DRY && !OWN);
  const url = `https://api.vercel.com${path}${team ? `${path.includes('?') ? '&' : '?'}teamId=${team}` : ''}`;
  return ctx.http(url, { ...init, headers: { authorization: `Bearer ${env('VERCEL_TOKEN')}`, 'content-type': 'application/json', ...(init?.headers ?? {}) } });
};

/**
 * The Home's own Upstash store, created through the Vercel account's Upstash integration and connected to the Home
 * project (which writes its KV_REST_API_URL / KV_REST_API_TOKEN). The store id is saved the moment it exists, so a
 * resumed build connects the SAME store instead of making a second one.
 */
async function homeStore(): Promise<void> {
  const configs = await (await vercel('/v1/integrations/configurations?view=account')).json();
  const list: Array<{ id: string; slug?: string }> = Array.isArray(configs) ? configs : configs.configurations ?? [];
  const cfg = process.env.VERCEL_UPSTASH_CONFIGURATION_ID || list.find((c) => c.slug === 'upstash')?.id;
  if (!cfg) throw new Error('This Vercel account has no Upstash integration. In Vercel: Storage → Create Database → Upstash for Redis, once; then re-run.');
  if (!state.kvStoreId) {
    // An attempt that created the store and then failed before its state was saved: find it by name, never make a
    // second (Vercel refuses the same name: "database with same name already exists").
    const stores = await (await vercel('/v1/storage/stores')).json().catch(() => ({}));
    const found = (stores.stores ?? []).find((x: { name?: string; id?: string }) => x.name === `${request.id}-home-kv`);
    if (found?.id) { state.kvStoreId = found.id as string; save(); }
  }
  if (!state.kvStoreId) {
    // Hosted: Pay As You Go, like the town's other Homes. An owner's own account: Vercel picks a free plan unless KV_PLAN names one.
    // Upstash requires a region (Vercel: 'metadata should have required property primaryRegion'). iad1 = Vercel's default function region, next to the Home.
    const plan = process.env.KV_PLAN || (OWN ? '' : 'paid');
    const r = await vercel('/v1/storage/stores/integration/direct', { method: 'POST', body: JSON.stringify({ name: `${request.id}-home-kv`, integrationConfigurationId: cfg, integrationProductIdOrSlug: 'upstash-kv', metadata: { primaryRegion: process.env.KV_REGION || 'iad1' }, source: 'cli', ...(plan ? { billingPlanId: plan } : {}) }) });
    const j = await r.json();
    if (r.status >= 300 || !j.store?.id) throw new Error(`Vercel did not create the Home's store (${r.status}${j.error?.message ? `: ${j.error.message}` : ''})`);
    state.kvStoreId = j.store.id as string;
    save();
  }
  if (!state.kvConnected) {
    // Already connected by an attempt that failed before saving so: Vercel answers a second connect with a 500.
    const st = await (await vercel(`/v1/storage/stores/${state.kvStoreId}`)).json().catch(() => ({}));
    if ((st.store?.projectsMetadata ?? []).some((p: { projectId?: string }) => p.projectId === state.vercelProjectId)) { state.kvConnected = true; save(); }
  }
  if (!state.kvConnected) {
    const r = await vercel(`/v1/integrations/installations/${cfg}/resources/${state.kvStoreId}/connections`, { method: 'POST', body: JSON.stringify({ projectId: state.vercelProjectId, envVarEnvironments: ['production', 'preview'], makeEnvVarsSensitive: true }) });
    if (r.status >= 300 && r.status !== 409) throw new Error(`Vercel did not connect the store to the Home (${r.status})`);
    state.kvConnected = true;
    save();
  }
}

/**
 * A chain token for this estate in the town's chain gateway (its TOKENS KV). The token is returned and held in memory;
 * only its hash is ever written down. A token minted by an earlier attempt that never reached bootstrap is revoked.
 */
function mintChainToken(previousHash?: string): { token: string; hash: string } {
  if (TOWN.gatewayTokensKv) return mintChainTokenInStore(TOWN.gatewayTokensKv, previousHash);
  const gw = join(AP_TOWN, TOWN.chainGateway.dir);
  if (previousHash) {
    try { townWrangler(['kv', 'key', 'delete', '--binding', 'TOKENS', '--env', TOWN.chainGateway.env, '--remote', `t:${previousHash}`], { cwd: gw }); } catch { /* already gone */ }
  }
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  townWrangler(['kv', 'key', 'put', '--binding', 'TOKENS', '--env', TOWN.chainGateway.env, '--remote', `t:${hash}`, JSON.stringify({ app: `${request.id}-runtime`, readRps: ESTATE_READ_RPS, writeRps: 20 })], { cwd: gw });
  return { token, hash };
}

/** A descriptor town's gateway keeps its tokens in a KV namespace it names: written there directly, no ap-town checkout. */
function mintChainTokenInStore(kv: string, previousHash?: string): { token: string; hash: string } {
  const o = { env: { CLOUDFLARE_ACCOUNT_ID: TOWN.hosted.cloudflareAccount } };
  if (previousHash) {
    try { townWrangler(['kv', 'key', 'delete', '--namespace-id', kv, '--remote', `t:${previousHash}`], o); } catch { /* already gone */ }
  }
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  townWrangler(['kv', 'key', 'put', '--namespace-id', kv, '--remote', `t:${hash}`, JSON.stringify({ app: `${request.id}-runtime`, readRps: ESTATE_READ_RPS, writeRps: 20 })], o);
  return { token, hash };
}

/** The town package (OWN, estate part): the key vault's ids and tokens and a chain token, opened with the build key. */
type TownPackage = {
  v: 1; estate: string; relayKeyId: string; interactionsKeyId: string; vaultToken: string; runtimeToken: string; chainToken: string; chainId: number; gateway: string;
  /** Spec 461: the issuer's keys in the estate's vault and its caller's token (absent: a town package sealed before
   *  the issuer step, or a key service that would not bind the caller — `blocked` says so). */
  issuer?: { keys: Partial<Record<EstateIssuerSuite, string>>; token?: string; blocked?: string };
};
let townPackage: TownPackage | undefined;
const pkg = (): TownPackage => { if (!townPackage) throw new Error('the town has not delivered this estate\'s key vault access yet'); return townPackage; };

/** The facts of an OWN estate, as its owner's build reported them — checked before they go into the town manifest. */
function reportedResult(): Result {
  const r = request.result;
  if (!r) throw new Error('the owner\'s build has not finished — nothing to list yet');
  const sub = WORKERS_SUBDOMAIN.replace(/[.]/g, '\\.');
  const want: Record<string, RegExp> = {
    runtime: new RegExp(`^https://${request.id}-runtime\\.${sub}\\.workers\\.dev$`), vault: new RegExp(`^https://${request.id}-vault\\.${sub}\\.workers\\.dev$`),
    edge: new RegExp(`^https://${request.id}-edge\\.${sub}\\.workers\\.dev$`), homeMcp: new RegExp(`^https://${request.id}-home-mcp\\.${sub}\\.workers\\.dev$`),
  };
  for (const [k, re] of Object.entries(want)) if (!re.test(String(r.hosts?.[k]))) throw new Error(`the reported ${k} host is not this estate's: ${String(r.hosts?.[k]).slice(0, 80)}`);
  if (!/^https:\/\/[a-z0-9-]{1,63}\.vercel\.app$/.test(String(r.homeOrigin))) throw new Error('the reported Home is not a vercel.app address');
  for (const a of Object.values(r.agents ?? {})) if (!/^0x[0-9a-f]{40}$/.test(String(a))) throw new Error('a reported agent is not an address');
  return r;
}

/** Write settings to the Home's Vercel project (upsert: a re-run replaces, never duplicates). Values are never logged. */
async function setHomeEnv(sensitive: Record<string, string>, plain: Record<string, string>): Promise<void> {
  if (cloudHome) {
    if (DRY) { ctx.recorded.push('Cloudflare Home settings'); return; }
    const settings = Object.fromEntries(Object.entries({...plain,...sensitive}).filter(([,v])=>v!=null && v!==''));
    installSettings(names.home,settings);
    if (plain.NEXT_PUBLIC_HOME_ORIGIN) cloudBuild = {...settings, NEXT_PUBLIC_ENABLE_DEMO_PEOPLE: process.env.ESTATE_FUNDER_PRIVATE_KEY ? 'true' : 'false'};
    return;
  }
  const vars = [
    ...Object.entries(sensitive).filter(([, val]) => val).map(([key, value]) => ({ key, value, type: 'sensitive', target: ['production', 'preview'] })),
    ...Object.entries(plain).map(([key, value]) => ({ key, value, type: 'plain', target: ['production', 'preview'] })),
  ];
  const r = await vercel(`/v10/projects/${state.vercelProjectId}/env?upsert=true`, { method: 'POST', body: JSON.stringify(vars) });
  if (r.status >= 300) throw new Error(`Vercel refused the Home's settings (${r.status})`);
}

/** Build the Home from the estate's ref and wait for it: settings take effect only in a new deployment. */
async function deployHome(): Promise<void> {
  if (cloudHome) {
    if (DRY) { ctx.recorded.push('Deploy Cloudflare Home'); return; }
    // Runtime-only changes (including a steward or treasury) are already live after secret bulk.
    if (cloudBuild) {
      // The public build inputs are held to the estate's record: a build may add one, never drop or change one.
      const file = homeBuildFile(request.id);
      const { inputs, added } = checkHomeBuildInputs(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as Record<string, string> : undefined, cloudBuild);
      deployCloudflare(names.home,cloudBuild);
      if (added.length) { writeFileSync(file, `${JSON.stringify(inputs, null, 1)}\n`); console.log(`  recorded the Home's public build inputs in ${file} (new: ${added.join(', ')})`); }
      cloudBuild = undefined;
    } else {
      checkHomeDeployment(names.home,null);
    }
    await waitForHome(decl().homeHost);
    return;
  }
  const [org, repo] = REPO.split('/');
  const dep = await (await vercel('/v13/deployments', { method: 'POST', body: JSON.stringify({ name: names.home, project: state.vercelProjectId, target: 'production', gitSource: { type: 'github', org, repo, ref: process.env.AP_HOME_REF || 'master' } }) })).json();
  for (let i = 0; i < 120; i++) {
    const st = await (await vercel(`/v13/deployments/${dep.id}`)).json();
    if (st.readyState === 'READY') return;
    if (st.readyState === 'ERROR' || st.readyState === 'CANCELED') throw new Error(`the Home's build ${st.readyState.toLowerCase()}`);
    if (!DRY) await new Promise((ok) => setTimeout(ok, 10_000));
  }
  throw new Error('the Home did not finish building in 20 minutes');
}

// ── the steps (ids: plan.mts — the site shows them) ─────────────────────────────────────────────────────────
/** A step's outcome: a state, or a state with a line for the site (a skipped step says why). Nothing = done. */
type Outcome = StepState | { state: StepState; detail: string };
/** The estate issuer's steps and the operator command: run only by name, never as part of a build's list. */
const ISSUER_ONLY: readonly string[] = [...ESTATE_ISSUER_STEPS, ...ESTATE_ISSUANCE_STEPS, ...ESTATE_DIRECT_STEPS, 'issuer-operator', 'release-bindings'];
const STEP_EFFECTS: Record<string, { reads: string; changes: string }> = { ...ESTATE_ISSUER_STEP_EFFECTS, ...ESTATE_ISSUANCE_STEP_EFFECTS, ...ESTATE_DIRECT_STEP_EFFECTS,
  'release-bindings': { reads: 'estates/<id>.estate.json (`releaseBindings`) and the estate\'s generated Worker settings',
    changes: 'the runtime\'s wrangler.toml [env.<id>]: the declared release variables and service bindings, when one is missing or differs. No deploy, no secret, nothing live: the next runtime deploy carries them, and no runtime deploy runs without them.' } };

// ── the issuance steps' own tools (estate-issuance-steps.mts holds the plans) ───────────────────────────────────
const sha256Hex = (v: string) => createHash('sha256').update(v).digest('hex');
/** The custody file's entries; none when the file is not here (a dry run on a checkout that never built the estate). */
const custody = (): Record<string, string> => (existsSync(LOCAL) ? localVars() : {});
/** What a dry run would change, in words, beside the commands it records. */
const would = (line: string) => { ctx.recorded.push(`WOULD ${line}`); };
/** Write a generated file; a dry run of an issuance step prints it instead and leaves the checkout as it is. */
function writeOrShow(path: string, text: string) {
  if (!DRY) { writeFileSync(path, text); return; }
  would(`write ${path} (${text.length} bytes${existsSync(path) && readFileSync(path, 'utf8') === text ? ', unchanged' : ''})`);
  console.log(`\n--- ${path} as it would be written ---\n${text.trimEnd()}\n---`);
}
/** An estate credential Worker's settings: the wrangler file, and its rules bundled into it (scripts/lib/estate-rules.mts). */
function writeWorkerSettings(path: string, whole: string) {
  const { settings, rules } = splitRules(whole, path), file = rulesFileOf(path).path;
  if (!DRY) mkdirSync(dirname(file), { recursive: true });
  writeOrShow(file, rules);
  writeOrShow(path, settings);
}
/** The custody file's entries by name, minting each missing one. A dry run mints nothing and says which are stand-ins. */
function custodyTokens(namesWanted: readonly string[], comment: string): Record<string, string> {
  const have = custody();
  const missing = namesWanted.filter((n) => !have[n]);
  if (DRY) {
    if (missing.length) would(`mint ${missing.join(', ')} into the custody file ${LOCAL} (their digests below are stand-ins)`);
    return Object.fromEntries(namesWanted.map((n) => [n, have[n] ?? `dry-stand-in-${n}`.padEnd(43, '-')]));
  }
  if (!existsSync(LOCAL)) throw new Error(`the custody file ${LOCAL} is not here: resume the build with its checkpoint, or run where the estate was built`);
  if (missing.length) writeFileSync(LOCAL, `${readFileSync(LOCAL, 'utf8').replace(/\n?$/, '\n')}# ${comment}\n${missing.map((n) => `${n}=${randomBytes(32).toString('base64url')}`).join('\n')}\n`, { mode: 0o600 });
  const after = localVars();
  return Object.fromEntries(namesWanted.map((n) => [n, after[n]!]));
}
/** Put one entry in the custody file (a key-service token, a reader address). Never printed. */
function keepInCustody(name: string, value: string, comment: string) {
  if (DRY) { would(`keep ${name} in the custody file ${LOCAL}`); return; }
  if (!existsSync(LOCAL)) throw new Error(`the custody file ${LOCAL} is not here: resume the build with its checkpoint, or run where the estate was built`);
  const kept = readFileSync(LOCAL, 'utf8').split('\n').filter((l) => !l.startsWith(`${name}=`)).join('\n').replace(/\n?$/, '\n');
  writeFileSync(LOCAL, `${kept}# ${comment}\n${name}=${value}\n`, { mode: 0o600 });
}
const RECORD = issuanceRecordFile(request.id);
const issuanceRecord = (): EstateIssuanceRecord => parseIssuanceRecord(existsSync(RECORD) ? readFileSync(RECORD, 'utf8') : undefined, request.id);
function cloudHomeRelease() {
  const { home: vars, homeServices } = releaseBindings();
  const mailbox = issuanceRecord().mailbox ? { binding: 'MAILBOX_CHALLENGE', service: issuanceWorkerNames(request.id).mailbox } : undefined;
  return { vars, services: mailbox ? [mailbox, ...homeServices] : homeServices, mailbox };
}
const writeIssuanceRecord = (r: EstateIssuanceRecord) => writeOrShow(RECORD, `${JSON.stringify(r, null, 2)}\n`);
/**
 * The operator's public pins (`ESTATE_ISSUER_PINS_FILE`), or null. `paths` names the paths this step reads: a real run
 * refuses a file that marks one of them a stand-in (`placeholders`); a dry run says which are.
 */
function operatorPins(paths: readonly string[]): OperatorIssuerPins | null {
  const file = process.env.ESTATE_ISSUER_PINS_FILE;
  if (!file) return null;
  const p = parseOperatorIssuerPins(readFileSync(file, 'utf8'));
  const standIns = (p.placeholders ?? []).filter((x) => paths.some((n) => x === n || x.startsWith(`${n}.`) || n.startsWith(`${x}.`)));
  if (standIns.length && !DRY) throw new Error(`the operator's pins still mark ${standIns.join(', ')} as stand-ins: this step needs the operator's own values`);
  if (standIns.length) console.log(`  STAND-INS in the operator's pins this step reads: ${standIns.join(', ')}`);
  return p;
}
/** The release signer the operator's pins name: its network service and the two authorities with their managed keys. */
function releaseNamedBy(operator: OperatorIssuerPins): [string, ReleaseAuthority, ReleaseAuthority] {
  const rel = operator.direct!.release;
  return [rel.vpcServiceId, { issuer: operator.issuance!.evidence.issuer, audience: operator.issuance!.evidence.audience, managed: rel.evidence }, { ...operator.publication.evidence, managed: rel.revision }];
}
/** What the OPERATOR installs, public values only: shown, and with `--out <dir>` written there as two files. */
function releaseInstall(record: ReleaseSignerRecord) {
  const host = `${JSON.stringify(releaseHostConfig(record), null, 2)}\n`, install = keyServiceInstall(record);
  const out = arg('out');
  if (out && !DRY) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, RELEASE_HOST_FILES.host), host);
    writeFileSync(join(out, RELEASE_HOST_FILES.keyService), `${JSON.stringify(install, null, 2)}\n`);
    console.log(`  for the operator, in ${out}: ${RELEASE_HOST_FILES.host} (the release process's configuration: install it, then reload the process) and ${RELEASE_HOST_FILES.keyService} (the key service's evidence entries and the tenants each key is accepted for: a tenant new to that list takes a key service restart)`);
  } else console.log(`\n--- ${RELEASE_HOST_FILES.host}, for the operator's host (install, then reload the release process) ---\n${host}--- for the key service's operator: the evidence keys and the tenants each is accepted for (read at start) ---\n${install.toml}---${out ? '' : '\n  (--out <dir> writes both as files)'}`);
}
/** The estate's credential type rows with the digests the code checks at issuance (apps/agent-runtime estate-credential-types.ts). */
async function credentialTypeRows(homeOrigin: string): Promise<IssuanceTypeRow[]> {
  const { estateCredentialRowsAt } = await import('../../apps/agent-runtime/src/estate-credential-types.ts');
  return estateCredentialRowsAt(homeOrigin).map((row) => ({ typeId: row.typeId, ...row.profile(homeOrigin).pins }));
}
/** The issuer as declared; before the `issuer` step has run, the issuer it WOULD declare from the listener's keys
 *  (facet documents with no signature and no anchor), said as such. */
async function declaredOrPlannedIssuer(d: any, operator: OperatorIssuerPins | null): Promise<{ issuer: any; planned: boolean }> {
  if (d.issuer) return { issuer: d.issuer, planned: false };
  if (!operator) throw new Error('the issuer is not declared yet: run the issuer step first');
  const { estateIssuerFacet } = await import('../../apps/shared/src/estate-issuer.ts');
  const { agent } = issuerAgentOf(d);
  const l = listenerIssuerKeys(operator);
  console.log('  the issuer is NOT declared yet: what follows is computed from the facets the issuer step would sign');
  return { planned: true, issuer: { type: 'ap.estate-issuer.v1', statusMode: 'vault', agent: agent.toLowerCase(), chainId: TOWN.chain.id, attestationRegistry: String(TOWN.deployment?.attestationRegistry ?? '').toLowerCase(),
    facets: ESTATE_ISSUER_SUITES.map((suite) => ({ suite, akcsKeyId: l.keys[suite], document: { facet: estateIssuerFacet({ homeOrigin: `https://${decl().homeHost}`, agent, estate: request.id, suite, publicKeyJwk: l.jwks[suite], validFrom: new Date(0).toISOString() }) } })) } };
}
/** What every party of the issue path pins, from the estate's own settings. `standIns` lists what a dry run made up. */
async function issuanceFacts(operator: OperatorIssuerPins | null, issuerCallerSha256: string): Promise<{ facts: IssuanceFacts; standIns: string[] }> {
  const d = decl();
  const rv = wranglerVars(TOML_PATHS.runtime, request.id);
  const homeOrigin = `https://${d.homeHost}`;
  const standIns: string[] = [];
  const { issuer, planned } = await declaredOrPlannedIssuer(d, operator);
  if (planned) standIns.push('the issuer declaration');
  let record = issuanceRecord();
  if (DRY) {
    const agent = String(issuer.agent).toLowerCase();
    if (!record.approver) { record = { ...record, approver: { keyId: fakeUuid('issuance-approver'), address: fakeAddr(`approver${request.id}`), keyName: issuanceApproverNames(request.id).key, purpose: issuanceApproverNames(request.id).purpose, caller: issuanceApproverNames(request.id).subject } }; standIns.push('key A (its id and address)'); }
    if (!record.standing || record.standing.approver !== record.approver!.address) { record = { ...record, standing: { wire: { dry: 'the standing wire issuance-standing would make' }, standingHash: `0x${sha256Hex(`standing${agent}`)}`, approver: record.approver!.address, validUntil: Math.floor(Date.now() / 1000) + 30 * 86_400 } }; standIns.push('the standing wire'); }
    if (!record.callers) { record = { ...record, callers: callerWindow(record).callers! }; standIns.push('the callers\' validity window'); }
  }
  const evidence = operator?.issuance?.evidence;
  if (!evidence) throw new Error('the operator\'s pins name no issuance block (the estate station\'s VPC service and the listener\'s issuance evidence issuer and audience): set ESTATE_ISSUER_PINS_FILE');
  const facts: IssuanceFacts = {
    estate: request.id, homeOrigin, chainId: TOWN.chain.id, tenantId: rv.AKCS_TENANT_ID ?? '',
    enforcers: { delegationManager: rv.DELEGATION_MANAGER ?? '', digestBinding: rv.DIGEST_BINDING_ENFORCER ?? '', allowedMethods: rv.ALLOWED_METHODS_ENFORCER ?? '', allowedTargets: rv.ALLOWED_TARGETS_ENFORCER ?? '', timestamp: rv.TIMESTAMP_ENFORCER ?? '', value: rv.VALUE_ENFORCER ?? '' },
    issuer, actor: operator?.issuance?.actor ?? String(d.agents?.harness ?? ''), types: await credentialTypeRows(homeOrigin), record,
    evidence: { issuer: evidence.issuer, audience: evidence.audience }, issuerCallerSha256,
  };
  // The separate, public credential.issue grant survives ordinary standing
  // renewal. Never mint a replacement, infer it from a generated TOML or
  // silently drop a file that could not be read or validated.
  {
    let text: string | undefined;
    try { text = readFileSync(`estates/${request.id}.reserved-standing.json`, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (text !== undefined) {
      const { withReservedStanding } = await import('./estate-reserved-standing.mts');
      return { facts: withReservedStanding(facts, text), standIns };
    }
  }
  return { facts, standIns };
}
/** The callers' validity window: kept while more than 7 days of it are left, otherwise 90 days from now. */
function callerWindow(record: EstateIssuanceRecord): EstateIssuanceRecord {
  const now = Math.floor(Date.now() / 1000);
  if (record.callers && record.callers.expiresAt - now > 7 * 86_400) return record;
  return { ...record, callers: { validFrom: now - 300, expiresAt: now + 90 * 86_400 } };
}
/** A read token of its own in the town's chain gateway for one private Worker, as a reader address. Kept in custody. */
function readerAddress(app: string, custodyName: string): string {
  const have = custody()[custodyName];
  if (have) return have;
  if (DRY) { would(`add a token for ${app} to the town's chain gateway and keep its reader address as ${custodyName}`); return `${GATEWAY}/?k=dry`; }
  const token = randomBytes(32).toString('base64url');
  const record = JSON.stringify({ app, readRps: ISSUING_READ_RPS, writeRps: 1 });
  if (TOWN.gatewayTokensKv) townWrangler(['kv', 'key', 'put', '--namespace-id', TOWN.gatewayTokensKv, '--remote', `t:${sha256Hex(token)}`, record], { env: { CLOUDFLARE_ACCOUNT_ID: TOWN.hosted.cloudflareAccount } });
  else townWrangler(['kv', 'key', 'put', '--binding', 'TOKENS', '--env', TOWN.chainGateway.env, '--remote', `t:${sha256Hex(token)}`, record], { cwd: join(AP_TOWN, TOWN.chainGateway.dir) });
  const url = `${GATEWAY}/?k=${token}`;
  keepInCustody(custodyName, url, `the chain reader of ${app}`);
  return url;
}
/** One private Worker from its own settings file: deployed first (a new Worker has to exist), then its secrets. */
async function deployPrivateWorker(file: string, secrets: Record<string, string>) {
  const cwd = dirname(file), config = basename(file);
  await wranglerAsync(['deploy', '-c', config], { cwd });
  // Its secrets in one command: each `secret put` was a command and a new version of the Worker.
  if (Object.keys(secrets).length) await wranglerAsync(['secret', 'bulk', '-c', config], { cwd, input: JSON.stringify(secrets), secret: true });
}
/** One operator call to the issuer host, through the estate runtime's relay (`POST /ops/estate-issuer/<act>`). The
 *  operator token is read from the estate's custody file; it is never printed and never an argument. */
async function issuerOperator(act: OperatorAct): Promise<unknown> {
  const origin = String(decl().hosts?.runtime ?? '').replace(/\/$/, '');
  const { url, init } = operatorRequest(origin, act, DRY ? 'd'.repeat(43) : localVars().ESTATE_ISSUER_OPERATOR_TOKEN ?? '');
  if (DRY) { ctx.recorded.push(`POST ${url}   (the operator's token, from the custody file)`); return null; }
  const r = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (r.status !== 200) return null;
  return r.json();
}
/** Public stand-ins for a dry run with no operator pins file: shapes only, and no real service is named. The two
 *  list keys are the declared facets' own (a real pins file names the operator's keys on the isolated listener). */
function dryOperatorPins() {
  const stand = (n: string) => ({ akcsKeyId: `dry-${n}`, publicKeyJwk: { kty: 'EC', crv: 'P-256', x: createHash('sha256').update(`x${n}`).digest('base64url'), y: createHash('sha256').update(`y${n}`).digest('base64url') } });
  const declared = (suite: string) => { const f = (decl().issuer?.facets as { suite: string; akcsKeyId: string; document: { facet: { publicKeyJwk?: { x: string; y: string } } } }[] | undefined)?.find((x) => x.suite === suite);
    return f?.document.facet.publicKeyJwk ? { akcsKeyId: f.akcsKeyId, publicKeyJwk: { kty: 'EC', crv: 'P-256', x: f.document.facet.publicKeyJwk.x, y: f.document.facet.publicKeyJwk.y } } : stand(suite); };
  return { observerId: `eip155:1:${fakeAddr('observer')}`, commonsEpoch: 'ep_dry_commons', townEpoch: 'ep_dry_town', predicate: `0x${createHash('sha256').update('predicate').digest('hex')}`,
    accreditation: { uid: `0x${createHash('sha256').update('accreditation').digest('hex')}`, chainId: TOWN.chain.id }, rootDigest: `0x${createHash('sha256').update('root').digest('hex')}`,
    commonsFinalityUrl: 'https://commons-finality.invalid', observerUrl: 'https://observer.invalid', townFinalityService: 'town-finality', accreditationService: 'town-accreditation',
    approverSha256: createHash('sha256').update('approver').digest('hex'), publication: { vpcServiceId: fakeUuid('vpc'), evidence: { issuer: 'https://revision-evidence.invalid', audience: 'dry' },
      keys: { 'es256-vc-jose': declared('es256-vc-jose'), 'es256-sd-jwt': declared('es256-sd-jwt'), revision: stand('revision') } } };
}
/** The operator pins the issuer host reads: everything but the issue path and the mailbox challenge. */
const HOST_PINS = ['observerId', 'commonsEpoch', 'townEpoch', 'predicate', 'accreditation', 'rootDigest', 'commonsFinalityUrl', 'observerUrl', 'townFinalityService', 'accreditationService', 'approverSha256', 'publication'] as const;
type Step = { title: string; run: () => Promise<Outcome | void> };

/** The chain token lives only in this variable until bootstrap seals it into the custody file. Never in process.env. */
let chainToken: string | undefined;

const steps: Record<string, Step> = {
  'town-access': {
    title: 'Open its key vault and its chain access (the town)',
    run: async () => {
      if (request.townPackage) return 'done'; // delivered already; the owner's build has it
      provisionCustody(tenantLabel);
      const ids = withEgress(az, cvm, TOWN.kms, request.id, () => ensureKeyVault(cvm, TOWN.kms, request.id, tenantLabel));
      const vaultToken = mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-vault`);
      const runtimeToken = mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-runtime`);
      // Spec 461: the issuer's keys and caller are the town's ceremony too (the owner's build has no operator access).
      const iv = withEgress(az, cvm, TOWN.kms, request.id, () => ensureIssuerVault(cvm, TOWN.kms, request.id, tenantLabel), ISSUER_KEY_SUFFIXES);
      const issuer: NonNullable<TownPackage['issuer']> = iv.caller ? { keys: iv.keys, token: mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-issuer`) } : { keys: iv.keys, blocked: iv.blocked };
      const chain = mintChainToken();
      try {
        const p: TownPackage = { v: 1, estate: request.id, relayKeyId: ids.relay, interactionsKeyId: ids.interactions, vaultToken, runtimeToken, chainToken: chain.token, chainId: TOWN.chain.id, gateway: GATEWAY, issuer };
        // Sealed to the estate's BUILD key: the site stores it and cannot read it; only the owner's build opens it.
        const sealed = await sealForOwner(JSON.stringify(p), request.buildKey!.enc);
        if (!SITE || !AUTH) return 'done';
        const res = await signedPost(SITE, `/api/estates/${request.id}/town-package`, JSON.stringify({ sealed, gatewayTokenHash: chain.hash }), AUTH);
        if (!res.ok) throw new Error(`the site would not take the town package (${res.status})`);
      } catch (e) {
        // Nobody will ever hold this chain token: revoke it, so a retry does not leave a live one behind.
        try {
          if (TOWN.gatewayTokensKv) townWrangler(['kv', 'key', 'delete', '--namespace-id', TOWN.gatewayTokensKv, '--remote', `t:${chain.hash}`], { env: { CLOUDFLARE_ACCOUNT_ID: TOWN.hosted.cloudflareAccount } });
          else townWrangler(['kv', 'key', 'delete', '--binding', 'TOKENS', '--env', TOWN.chainGateway.env, '--remote', `t:${chain.hash}`], { cwd: join(AP_TOWN, TOWN.chainGateway.dir) });
        } catch { /* already gone */ }
        throw e;
      }
    },
  },
  'home-address': {
    title: 'Reserve its Home\'s address',
    run: async () => {
      if (cloudHome) {
        const existing = !DRY && existsSync(DECL) ? cloudHomeRelease() : undefined;
        state.homeHost = DRY ? request.id+'.example.org' : await prepareCloudflare(request.id,TOWN.town,undefined,existing?.services,existing?.vars);
        return;
      }
      // The Home's host is the passkey rpId and cannot change later, so it is read from what Vercel ASSIGNED, never assumed.
      const r = await vercel('/v10/projects', { method: 'POST', body: JSON.stringify({ name: names.home, framework: 'nextjs', rootDirectory: 'apps/home', gitRepository: { type: 'github', repo: REPO } }) });
      const p = await r.json();
      if (r.status >= 300 && !(r.status === 409)) throw new Error(`Vercel refused the project: ${JSON.stringify(p).slice(0, 200)}`);
      state.vercelProjectId = p.id ?? names.home;
      const d = await (await vercel(`/v9/projects/${state.vercelProjectId}/domains`)).json();
      const host = (d.domains ?? []).map((x: any) => x.name).find((n: string) => n.endsWith('.vercel.app'));
      if (!host) throw new Error('Vercel assigned the project no .vercel.app host');
      state.homeHost = host;
    },
  },
  declare: {
    title: 'Write its declaration',
    run: async () => {
      for (const d of readDeclarations()) {
        if (d.id === request.id) return 'done';
        if (d.homeHost === state.homeHost) throw new Error(`${d.id} already answers at ${state.homeHost}`);
      }
      const fresh = buildDeclaration({ name: request.name, id: request.id, requestedBy: request.requestedBy, workersSubdomain: WORKERS_SUBDOMAIN, homeHost: state.homeHost, town: TOWN.town, createdBy: new URL(TOWN.site).host });
      if (request.estateServices) { estateServicesChoice(request.estateServices); (fresh as { estateServices?: DeclaredEstateServices }).estateServices = request.estateServices; }
      if (cloudHome) Object.assign(fresh, { homeProvider: 'cloudflare' });
      writeDecl(fresh);
    },
  },
  'workers-config': {
    title: 'Prepare its four services',
    run: async () => {
      const d = decl();
      const extras = Object.keys(JSON.parse(readFileSync(TOWN.sibling.declaration, 'utf8')).extras ?? {});
      const common = commonRuntimeKeys();
      for (const app of Object.keys(TOML_PATHS) as App[]) {
        const path = TOML_PATHS[app];
        const toml = readFileSync(path, 'utf8');
        if (toml.includes(`[env.${request.id}]`)) continue;
        const from = OWN ? process.env.ESTATE_EMAIL_FROM : TOWN.hosted.emailFrom;
        const r = stampEnvBlock(toml, { id: request.id, app, names, hosts: d.hosts as Hosts, homeOrigin: `https://${d.homeHost}`, derived: deriveVars(d), siblingExtras: extras, commonRuntimeKeys: common, extras: d.extras, sibling: TOWN.sibling, crossAccount: OWN,
          ...(from ? { outboundEmail: { from, name: request.name } } : {}) });
        writeFileSync(path, appendBlock(toml, r.block));
        state.notes.push(...r.dropped.filter((x) => x.startsWith('REVIEW')).map((x) => `${app}: ${x}`));
        // The sender the runtime was given is this estate's choice, so it is declared with its other extras —
        // check:estate-shape refuses a runtime setting that is neither derived, posture, nor a declared extra.
        if (app === 'runtime' && from) {
          const dd = decl();
          dd.extras = { ...(dd.extras ?? {}), EMAIL_FROM: from, EMAIL_FROM_NAME: request.name };
          writeDecl(dd);
        }
        if (OWN) state.notes.push(...r.dropped.filter((x) => x.includes('another Cloudflare account')).map((x) => `${app}: ${x.replace(/^\[[^\]]+\] /, '')} — off until the town offers it over the internet`));
      }
      if (TOWN.deployment) retownVars();
    },
  },
  'cloud-resources': {
    title: 'Create its databases and storage',
    run: async () => {
      // What exists is listed once (each listing was asked again for every database and namespace), and what is missing
      // is made at once. The listings come first and alone: see `together`.
      const d1s = listD1();
      let kvList: Promise<Map<string, string>> | undefined;
      const kvs = () => kvList ??= listKv();
      const tasks: Array<() => Promise<unknown>> = [], fills: Array<[string, Record<string, string>]> = [];
      for (const app of Object.keys(TOML_PATHS) as App[]) {
        const path = TOML_PATHS[app];
        const toml = readFileSync(path, 'utf8');
        const ids: Record<string, string> = {};
        fills.push([path, ids]);
        for (const m of toml.matchAll(/database_name\s*=\s*"([^"]+)"\s*\n\s*database_id\s*=\s*"(__D1_[A-Z_0-9]+__)"/g)) tasks.push(async () => {
          const out = d1s.get(m[1]!) ?? await wranglerAsync(['d1', 'create', m[1]!]);
          const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(out)?.[1];
          if (!uuid) throw new Error(`could not read the id of D1 ${m[1]}`);
          ids[m[2]!] = uuid;
        });
        for (const m of toml.matchAll(/binding\s*=\s*"([^"]+)"\s*\n\s*id\s*=\s*"(__KV_[A-Z_0-9]+__)"/g)) tasks.push(async () => {
          const had = (await kvs()).get(kvTitle(app, m[1]!));
          const out = had ? `id = "${had}"` : await wranglerAsync(['kv', 'namespace', 'create', kvTitle(app, m[1]!), '-c', path]);
          const id = /id\s*=\s*"?([0-9a-f]{32})"?/.exec(out)?.[1];
          if (!id) throw new Error(`could not read the id of KV ${m[1]}`);
          ids[m[2]!] = id;
        });
        // The vault's and the runtime's audit archives (2026-12-03; aims-w2 H10): each bucket, then the lock rule that makes an archived object permanent.
        // `bucket create` of an existing bucket and `lock add` of an existing rule are not errors; anything else is.
        for (const m of toml.matchAll(new RegExp(`bucket_name\\s*=\\s*"(${request.id}-(?:vault|runtime)-audit-archive)"`, 'g'))) tasks.push(async () => {
          await wranglerUnless(['r2', 'bucket', 'create', m[1]!], /already exists/i);
          // Cloudflare refuses a rule it already has as an "invalid configuration" (code 10072), which says nothing:
          // the bucket's rules are then read, and the refusal stands unless this rule is among them.
          const lock = ['r2', 'bucket', 'lock', 'add', m[1]!, 'audit-archive-immutable', 'audit_events/', '--retention-indefinite', '-y'];
          if (!await wranglerUnless(lock, /already exists|same name|10072/i) && !DRY && !/audit-archive-immutable/.test(await wranglerAsync(['r2', 'bucket', 'lock', 'list', m[1]!])))
            throw new Error(`the lock rule of ${m[1]} was refused and the bucket does not have it`);
        });
        for (const q of new Set([...toml.matchAll(/queue\s*=\s*"([^"]*)"/g)].map((m) => m[1]!).filter((q) => q.endsWith(`-${request.id}`)))) tasks.push(async () => {
          await wranglerUnless(['queues', 'create', q], /already exists|already taken|11009/i);
        });
      }
      await together(tasks, { led: !DRY });
      for (const [path, ids] of fills) if (Object.keys(ids).length) writeFileSync(path, fillPlaceholders(readFileSync(path, 'utf8'), ids));
    },
  },
  'key-vault': {
    title: 'Open its own key vault',
    run: async () => {
      // HOSTED: the town's own build runs the ceremonies (kms.mts). OWN: the town already ran them (town-access) and
      // sealed the results to this build. Either way the two key ids go into the runtime's vars, and each Worker gets
      // ITS OWN caller token — read into memory and piped straight into `wrangler secret put`, never printed.
      let ids: { relay: string; interactions: string };
      let tokens: { vault: string; runtime: string };
      if (OWN) {
        const p = pkg();
        ids = { relay: p.relayKeyId, interactions: p.interactionsKeyId };
        tokens = { vault: p.vaultToken, runtime: p.runtimeToken };
      } else {
        provisionCustody(tenantLabel);
        if (cloudHome && useVaultGate()) {
          const verified = hostedVault(az, cvm, TOWN.kms, request.id, tenantLabel);
          ids = verified;
          verifiedGateId = verified.homeGate;
        } else {
          ids = withEgress(az, cvm, TOWN.kms, request.id, () => ensureKeyVault(cvm, TOWN.kms, request.id, tenantLabel));
        }
        tokens = { vault: mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-vault`), runtime: mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-runtime`) };
      }
      setVar('runtime', 'AKCS_RELAY_KEY_ID', ids.relay);
      setVar('runtime', 'AKCS_INTERACTIONS_KEY_ID', ids.interactions);
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      if (rv.AKCS_RELAY_KEY_ID !== ids.relay || rv.AKCS_INTERACTIONS_KEY_ID !== ids.interactions) throw new Error('the key ids did not land in the runtime\'s settings');
      await together([() => putSecrets('vault', { AKCS_TOKEN: tokens.vault }), () => putSecrets('runtime', { AKCS_TOKEN: tokens.runtime })]);
    },
  },
  'chain-access': {
    title: `Give it access to ${TOWN.chain.name}`,
    run: async () => {
      if (existsSync(LOCAL)) return 'done';
      if (OWN) { chainToken = pkg().chainToken; return; }
      const t = mintChainToken(state.gatewayTokenHash);
      state.gatewayTokenHash = t.hash; // the hash only — the token is held in memory for the next step and sealed by it
      chainToken = t.token;
    },
  },
  agents: {
    title: `Create its own agents on ${TOWN.chain.name}`,
    run: async () => {
      if (!existsSync(LOCAL)) {
        if (!chainToken && !DRY) throw new Error('no chain token — re-run from chain-access');
        // On a chain that charges gas, the key that pays for the two agents must hold a little coin. That key is the
        // estate's OWN relay key (bootstrap saves it as A2A_MASTER_PRIVATE_KEY), so it is made here, fresh, funded by
        // the town's funder key, and handed to bootstrap — never a key shared between estates.
        const boot = ['tsx', 'scripts/bootstrap-estate.mts', '--estate', request.id];
        const relayFile = `.estate-${request.id}.relay.local`;
        const funder = process.env.ESTATE_FUNDER_PRIVATE_KEY;
        try {
          if (funder && !DRY) {
            await fundNewRelay(funder, `${GATEWAY}/?k=${chainToken}`, relayFile);
            boot.push('--deploy-key-file', relayFile);
          }
          ctx.sh('npx', boot, { env: { CHAIN_APP_TOKEN: chainToken ?? 'dry' } });
        } finally {
          rmSync(relayFile, { force: true });
        }
        // THE MOMENT THE CUSTODY ROOT EXISTS, it is checkpointed — before anything else in this step can fail, and the
        // build stops if the site does not confirm it. A runner thrown away now would otherwise take the only copy.
        await mustCheckpoint('agents');
      }
      chmodSync(LOCAL, 0o600);
      // A raw naming gate key only where the legacy path still signs with it: an estate on its owner's accounts, or a
      // town whose names live on its own chain (the `names` step registers it there). A hosted estate on a town rooted
      // at AP Commons signs with its vault gate (home step), and a key made here would sit unused in the custody file.
      if (!useVaultGate()) ensureNamingGate(LOCAL);
      await mustCheckpoint('agents');
      // THE HOME'S SIGNING KEY. bootstrap-estate does not make one, and the Home throws without it
      // (apps/home/server/_lib/server-broker.ts). Same shape as scripts/gen-dev-vars.ts: an ES256 P-256 private JWK.
      // Kept in the custody file, single-quoted (runbook §2 ⚠), and checkpointed, so a resumed build installs the SAME
      // key: a new one would void every id_token the Home has already signed.
      if (!localVars().BROKER_PRIVATE_JWK) {
        const kid = `${request.id}-broker-1`;
        const jwk = { ...(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' })), alg: 'ES256', use: 'sig', kid };
        writeFileSync(LOCAL, `${readFileSync(LOCAL, 'utf8').replace(/\n?$/, '\n')}# the Home signs its id_tokens with this (ES256)\nBROKER_PRIVATE_JWK='${JSON.stringify(jwk)}'\nBROKER_KID=${kid}\n`, { mode: 0o600 });
        await mustCheckpoint('agents');
      }
      const v = localVars();
      if (!/^0x[0-9a-fA-F]{40}$/.test(v.HARNESS_AGENT_SA ?? '') || !/^0x[0-9a-fA-F]{40}$/.test(v.INTERACTIONS_SERVICE_SA ?? '')) throw new Error('bootstrap-estate wrote no service agents');
      const d = decl();
      d.agents = { harness: v.HARNESS_AGENT_SA, interactions: v.INTERACTIONS_SERVICE_SA };
      writeDecl(d);
      setVar('runtime', 'HARNESS_AGENT_SA', v.HARNESS_AGENT_SA);
      setVar('runtime', 'INTERACTIONS_SERVICE_SA', v.INTERACTIONS_SERVICE_SA);
      // spec 445 — the delegate a person's VaultKeyAuthorization names is THIS estate's interactions agent (the vault answers
      // `vault_server_key_unconfigured` 503 without it).
      setVar('vault', 'VAULT_KEY_SERVER_DELEGATE', v.INTERACTIONS_SERVICE_SA);
      // Spec 459 I1: on a town rooted at AP Commons every name is read THERE (names-root-core.ts) — the runtime and the
      // vault from these vars, the Home from the NEXT_PUBLIC_ twins (home step). Without them a rooted estate's runtime
      // answered "no Smart Agent" for names that resolve on Commons (the AIMS gates on fr-estate-5).
      if (namesAtCommons()) {
        const { commonsRoot, namesRootVars } = await import('./commons-name.mts');
        const vars = namesRootVars(await commonsRoot());
        for (const app of ['runtime', 'vault'] as App[]) for (const [k, val] of Object.entries(vars)) setVar(app, k, val);
      }
    },
  },
  secrets: {
    title: 'Install its secrets',
    run: async () => {
      // bootstrap-estate also mints a LOCAL relay and interactions key, which the key vault's keys replace (441 D3 —
      // check:estate-shape names them as FORBIDDEN secrets). They stay in the sealed file; they are never installed.
      // The model keys. HOSTED: the town's. OWN: the owner's own model key; the town's model gateway is optional
      // (the runtime uses it only when ORCHESTRATION_GATEWAY is on AND it has an app key).
      const more: Record<'runtime' | 'vault', Record<string, string>> = { runtime: {}, vault: {} };
      const gemini = env('GEMINI_API_KEY', !DRY && !OWN);
      if (gemini) more.runtime.GEMINI_API_KEY = gemini;
      else if (OWN) state.notes.push('No model key: add an ESTATE_GEMINI_API_KEY secret to your GitHub and re-run, or set it on the runtime yourself — until then its agents cannot answer in words.');
      // Optional for every estate: without it the runtime talks to Gemini directly (its declared ORCHESTRATION_LLM).
      // Each estate should get its OWN app key from the gateway, never a copy of another estate's.
      const inference = env('INFERENCE_APP_KEY', false);
      if (inference) more.runtime.INFERENCE_APP_KEY = inference;
      else if (!DRY) state.operatorNotes.push(`No model-gateway key: ${request.id}'s agents use Gemini directly. To route them through the town's gateway, issue it an app key and set INFERENCE_APP_KEY on ${names.runtime}.`);
      more.runtime.A2A_INTERNAL_MARKER = randomBytes(24).toString('base64url');
      // Kept with the estate's other secrets (so a resumed build installs the SAME one, and the owner has it).
      let heartbeat = localVars().TOWN_HEARTBEAT_TOKEN;
      if (!heartbeat) {
        heartbeat = randomBytes(24).toString('base64url');
        writeFileSync(LOCAL, `${readFileSync(LOCAL, 'utf8').replace(/\n?$/, '\n')}# the town's Pulse reads this estate's heartbeat with it\nTOWN_HEARTBEAT_TOKEN=${heartbeat}\n`, { mode: 0o600 });
      }
      more.runtime.TOWN_HEARTBEAT_TOKEN = heartbeat;
      // Spec 445 — three secrets the generation-4 code reads: the runtime's wake secret (shared with its container) and
      // export digest salt, and the vault's Stage-2 rate-limit secret. Kept in the estate's local file like the heartbeat,
      // so a resumed build installs the SAME values. (The first three test estates were built without them.)
      for (const [app, key] of [['runtime', 'AP_RUNTIME_WAKE_SECRET'], ['runtime', 'EXPORT_DIGEST_SALT'], ['vault', 'STAGE2_RATE_LIMIT_SECRET']] as const) {
        let value = localVars()[key];
        if (!value) {
          value = randomBytes(32).toString('hex');
          writeFileSync(LOCAL, `${readFileSync(LOCAL, 'utf8').replace(/\n?$/, '\n')}${key}=${value}\n`, { mode: 0o600 });
        }
        more[app][key] = value;
      }
      // With the estate's own secrets, one command for each Worker and all four at once (they were eleven, one after another).
      // The file is read again here: the steps above may have added to it.
      const full = readFileSync(LOCAL, 'utf8');
      const forbidden = /^(A2A_MASTER_PRIVATE_KEY|A2A_INTERACTIONS_SESSION_PRIVATE_KEY)=.*$/gm;
      try {
        writeFileSync(LOCAL, full.replace(forbidden, ''), { mode: 0o600 });
        if (cloudHome) await shAsync('bash', ['scripts/set-estate-secrets.sh', request.id, '--bulk'], { secret: true, env: { ESTATE_MORE_SECRETS_RUNTIME: JSON.stringify(more.runtime), ESTATE_MORE_SECRETS_VAULT: JSON.stringify(more.vault), ...(signInHolds() ? { ESTATE_SECRETS_TOGETHER: '1' } : {}) } });
        else { ctx.sh('bash', ['scripts/set-estate-secrets.sh', request.id], { secret: true }); await together([() => putSecrets('runtime', more.runtime), () => putSecrets('vault', more.vault)]); }
      } finally {
        writeFileSync(LOCAL, full, { mode: 0o600 });
      }
    },
  },
  deploy: {
    title: 'Deploy its services',
    run: async () => {
      // Dependencies were installed by the workflow BEFORE any secret was in the environment, never here.
      await deployWorker('vault');
      // This estate's sections run from its `[env.<id>]` header to the next estate's (split() would stop at the first
      // `[env.<id>.vars]`, before the database, and the migrations were silently skipped — seen on test-one..three).
      const vaultToml = readFileSync(TOML_PATHS.vault, 'utf8');
      const envOf = (line: string) => /^\[+env\.([a-z0-9-]+)[.\]]/.exec(line)?.[1];
      const lines = vaultToml.split('\n');
      const from = lines.findIndex((l) => envOf(l) === request.id);
      const to = lines.findIndex((l, i) => i > from && envOf(l) !== undefined && envOf(l) !== request.id);
      const own = from < 0 ? '' : lines.slice(from, to < 0 ? undefined : to).join('\n');
      const vaultDb = /database_name\s*=\s*"([^"]+)"/.exec(own)?.[1];
      if (!vaultDb) throw new Error(`no D1 database_name in [env.${request.id}] of ${TOML_PATHS.vault} — the vault's migrations cannot be applied`);
      // The runtime binds the vault and needs it answering; the edge binds both; the Home MCP binds neither. The three
      // are deployed beside each other. The edge can go up before the runtime only where the runtime's Worker exists
      // already (installing its secrets made it): where Cloudflare refuses, it is deployed again after the runtime.
      let runtime: Promise<unknown> = Promise.resolve();
      await together([
        () => runtime = (async () => {
          await wranglerAsync(['d1', 'migrations', 'apply', vaultDb, '--remote', '--env', request.id, '-c', TOML_PATHS.vault]);
          // The runtime's preflight asks the vault's /health — on a first deploy, before its address answers, it would refuse.
          await waitForHealth(`${decl().hosts.vault}/health`);
          await deployWorker('runtime');
        })(),
        async () => { try { await deployWorker('edge', { quiet: true }); } catch { await runtime; await deployWorker('edge'); } },
        () => deployWorker('homeMcp'),
      ], { led: !DRY });
      state.deployedDigest = deployedDigest();
      await fundRuntimeRelay();
    },
  },
  custody: {
    title: 'Hand its working agent to its own key',
    run: async () => {
      // 441 §7.2: the harness agent's custodian must BE the interactions key the runtime signs with — the key-vault
      // key, not the local one bootstrap chartered it under. Read the live key from the runtime and rotate onto it.
      const d = decl();
      // Straight to the runtime Worker: `/a2a/…` is the Home's proxy prefix, not a runtime route.
      await waitForHealth(`${d.hosts.runtime}/health`);
      const r = await ctx.http(`${d.hosts.runtime}/agent/interactions-session-key`);
      if (r.status !== 200) throw new Error(`the runtime would not report its interactions key (${r.status}) — is it deployed?`);
      const kmsKey = String((await r.json()).address ?? '').toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(kmsKey)) throw new Error('the runtime did not report its interactions key — is it deployed?');
      const v = localVars();
      // After `vault-custody` the local keys are gone and every agent is the vault key's: nothing left to rotate here.
      if (!DRY && !v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY) return 'done';
      const localKey = DRY ? fakeAddr('local-interactions') : execFileSync('npx', ['tsx', '-e', `import { privateKeyToAccount } from 'viem/accounts'; console.log(privateKeyToAccount(process.env.K).address)`], { env: { ...process.env, K: v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY }, encoding: 'utf8' }).trim().toLowerCase();
      if (kmsKey === localKey) return 'done';
      ctx.sh('npx', ['tsx', 'scripts/rotate-custodian.mts', '--agent', d.agents.harness, '--add', kmsKey, '--remove', localKey], { env: { RPC_URL: v.RPC_URL, RELAY_PRIVATE_KEY: v.A2A_MASTER_PRIVATE_KEY, CUSTODIAN_PRIVATE_KEY: v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY }, secret: true });
    },
  },
  home: {
    title: 'Launch its Home',
    run: async () => {
      const d = decl();
      // THE GATE IS A VAULT KEY (hosted estates): `<id>-home-gate` in the estate's own key vault, with the Home as a
      // caller confined to it (kms.mts bindHome). No gate key is generated, written to the custody file or installed
      // on Vercel. An estate on its owner's accounts keeps the legacy naming-gate key until its town package carries the
      // Home's caller too.
      const vaultGate = useVaultGate();
      let gateVars: { sensitive: Record<string, string>; plain: Record<string, string> } = { sensitive: {}, plain: {} };
      if (vaultGate) {
        const keyId = DRY ? 'dry-home-gate' : verifiedGateId ?? withEgress(az, cvm, TOWN.kms, request.id, () => ensureHomeGate(cvm, TOWN.kms, request.id, tenantLabel), ['home-gate']);
        const token = DRY ? 'dry' : mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-home`);
        const rv = wranglerVars(TOML_PATHS.runtime, request.id);
        if (!DRY && (!rv.AKCS_BASE_URL || !rv.AKCS_TENANT_ID)) throw new Error('the runtime has no AKCS_BASE_URL / AKCS_TENANT_ID — run key-vault first');
        gateVars = {
          sensitive: { AKCS_TOKEN: token },
          plain: { AKCS_BASE_URL: rv.AKCS_BASE_URL ?? '', AKCS_TENANT_ID: rv.AKCS_TENANT_ID ?? request.id, AKCS_HOME_GATE_KEY_ID: keyId, AKCS_ACCEPTED_PROTECTION_LEVELS: rv.AKCS_ACCEPTED_PROTECTION_LEVELS ?? 'CVM_WRAPPED,CVM_DERIVED' },
        };
      } else {
        ensureNamingGate(LOCAL);
      }
      await mustCheckpoint('home');
      const v = localVars();
      const home = `https://${d.homeHost}`;
      // Its OWN, EMPTY key-value store (runbook §5 ⚠: a shared store opens the wrong Home), made through the Vercel
      // account's Upstash integration, as the existing Homes' stores were (an Upstash account Vercel manages cannot
      // create databases itself). Connecting it to the Home is what writes the Home's KV_REST_API_* settings.
      // The mailbox challenge (`mailbox-challenge`): once its receipt key is recorded, the Home binds the private
      // Worker and pins that key. Only a Cloudflare Home can bind a Worker.
      const release = cloudHome ? cloudHomeRelease() : undefined;
      const mailbox = release?.mailbox;
      if (release) {
        if (DRY) {
          for (const { binding, service } of release.services) ctx.recorded.push(`Cloudflare Home service binding ${binding} -> ${service}`);
          for (const [k, v] of Object.entries(release.vars)) ctx.recorded.push(`Cloudflare Home variable ${k} = ${v}`);
        }
        else await prepareCloudflare(request.id,TOWN.town,d.homeHost,release.services,release.vars);
      } else await homeStore();
      if (!v.BROKER_PRIVATE_JWK || !v.BROKER_KID) throw new Error('the custody file has no Home signing key — re-run from agents');
      // Hosted estates are reachable from the internet. Build no synthetic owners or stewards.
      const sensitive: Record<string, string> = {
        ...(vaultGate ? gateVars.sensitive : { NAMING_GATE_PRIVATE_KEY: v.NAMING_GATE_PRIVATE_KEY }),
        RPC_URL: v.RPC_URL, A2A_CUSTODY_URL: d.hosts.runtime, A2A_CUSTODY_BRIDGE_SECRET: v.A2A_CUSTODY_BRIDGE_SECRET ?? '',
        BROKER_PRIVATE_JWK: v.BROKER_PRIVATE_JWK, ...(v.DEMO_SIGNER_SECRET ? { DEMO_SIGNER_SECRET: v.DEMO_SIGNER_SECRET } : {}),
        DEMO_A2A_URL: d.hosts.runtime, DEMO_EDGE_URL: d.hosts.edge, A2A_VAULT_URL: d.hosts.vault,
        // apps/home/next.config.mjs: production MUST set it, or /mcp-bind goes to faithnet's vault (the "demo-mcp" Worker).
        DEMO_MCP_URL: d.hosts.vault,
      };
      const plain: Record<string, string> = {
        BROKER_KID: v.BROKER_KID,
        // apps/home/server/_lib/origin.ts: unset means impact-agent.me only, and sign-in on this Home fails.
        ALLOWED_ISSUER_HOSTS: `${d.homeHost},*.${d.homeHost}`,
        NEXT_PUBLIC_HOME_ORIGIN: home, NEXT_PUBLIC_CONNECT_DOMAIN: d.homeHost, NEXT_PUBLIC_BRAND_NAME: d.brandName ?? d.name, NEXT_PUBLIC_ESTATE_NAME: d.name,
        ...(d.brandCommunity ? { NEXT_PUBLIC_BRAND_COMMUNITY: d.brandCommunity } : {}), ...(d.brandTagline ? { NEXT_PUBLIC_BRAND_TAGLINE: d.brandTagline } : {}),
        NEXT_PUBLIC_CHAIN_ID: String(TOWN.chain.id), NEXT_PUBLIC_CHAIN_NAME: TOWN.chain.name, NEXT_PUBLIC_RPC_URL: `${d.hosts.runtime}/rpc`,
        // A town whose addresses are not built into the Home hands it the whole record (apps/home/src/lib/chain.ts).
        ...(TOWN.deployment ? { NEXT_PUBLIC_CONTRACTS_JSON: JSON.stringify(TOWN.deployment) } : {}),
        ...(namesAtCommons() ? (await import('./commons-name.mts')).namesRootVars(await (await import('./commons-name.mts')).commonsRoot(), 'NEXT_PUBLIC_') : {}),
        NEXT_PUBLIC_A2A_DOMAIN: new URL(d.hosts.runtime).host, NEXT_PUBLIC_DEMO_EDGE_ORIGIN: d.hosts.edge, NEXT_PUBLIC_HOME_MCP_ORIGIN: d.hosts.homeMcp,
        // The ADDRESSES of the Home MCP's two keys (the Worker holds the keys: set-estate-secrets.sh). Unset, the Home fell
        // back to Faithnet's, so it minted every Claude connection to a key this estate's Home MCP does not hold and the
        // MCP refused it ("the delegation does not name this Home MCP's key" — found by verify-home-mcp-authority on fr-estate-5).
        ...(v.HOME_MCP_PRIVATE_KEY ? { NEXT_PUBLIC_HOME_MCP_DELEGATE: (await import('viem/accounts')).privateKeyToAccount(v.HOME_MCP_PRIVATE_KEY as `0x${string}`).address } : {}),
        ...(v.HOME_MCP_ACT_KEY ? { NEXT_PUBLIC_HOME_MCP_ACT_DELEGATE: (await import('viem/accounts')).privateKeyToAccount(v.HOME_MCP_ACT_KEY as `0x${string}`).address } : {}),
        NEXT_PUBLIC_INTERACTIONS_SERVICE_SA: d.agents.interactions, NEXT_PUBLIC_DISCOVERY_A2A_URL: TOWN.discoveryA2a,
        // AP3 serves two independently scoped grants with one agent. Match the runtime's
        // grant.delivery.put delegate check. Leave other estates' delivery settings alone.
        ...(cloudHome && request.id === 'ap3-estate' ? { NEXT_PUBLIC_DELIVERY_SERVICE_SA: d.agents.interactions } : {}),
        NEXT_PUBLIC_TOWN_NAMING_ORIGIN: TOWN.naming, NEXT_PUBLIC_TOWN_AGENT_ORIGIN: TOWN.townOrigin, NEXT_PUBLIC_AGENT_NAME_PARENTS: TOWN.nameRoots.join(','),
        // runbook §5 ⚠ — every other default is the first estate's; this one strands a person on sign-out if left.
        NEXT_PUBLIC_LOGOUT_RP_APPS: 'none',
        // Studio workspaces registered with this Home (`ap-studio workspace launch --step register`): public data only.
        ...(d.workspaces?.length ? { NEXT_PUBLIC_AP_WORKSPACES: JSON.stringify({ estate: request.id, chain: TOWN.chain.id, home, clients: d.workspaces.map((w) => ({ name: w.name, delegate: w.delegate, ...(w.site ? { site: w.site } : {}), ...(w.domain ? { domain: w.domain } : {}), ...(w.personRecords?.length ? { personRecords: w.personRecords } : {}), ...(w.profileName === true ? { profileName: true } : {}) })) }) } : {}),
        // The one workspace whose people have a public page at `<label>.<homeHost>` (apps/home/server/person-page.ts). More than one: none.
        ...((pages) => (pages.length === 1 ? { NEXT_PUBLIC_PERSON_PAGES_CLIENT: `ws-${request.id}-${pages[0]!.name}` } : {}))((d.workspaces ?? []).filter((w) => w.personPages === true)),
        // Ring 0 spec 469 §4 — the runtime and the Home answer for people's own web addresses together, or neither does.
        ...(d.extras?.AGENT_WEB_ZONE ? { NEXT_PUBLIC_AGENT_WEB_ZONE: d.extras.AGENT_WEB_ZONE } : {}),
        ...signInBuildInputs(cloudHome, request.id, d.homeHost, TOWN.chain.id),
        // A hosted rebuild must not restore an earlier demo roster.
        ...deriveHomeVars(d), DEMO_PERSONAS_ENABLED: 'false', DEMO_PERSONA_SYSTEM_SIGNING: 'false', NEXT_PUBLIC_ENABLE_DEMO_PEOPLE: 'false',
        ...gateVars.plain,
        ...(mailbox ? mailboxReceiptVars(request.id, home, issuanceRecord()) : {}),
      };
      await setHomeEnv(sensitive, plain);
      await deployHome();

    },
  },
  'estate-name': {
    title: `Register its .${TOWN.estateNameRoot} name on ${TOWN.chain.name}`,
    run: async () => {
      // Two halves (ap-home scripts/add-estate-agent.mts): the ESTATE deploys its own estate agent — salt 2 over its
      // interactions key, beside its two service agents — and points `atl:homepage` at its Home, signed by itself. Then
      // the TOWN registers `<label>.estate` to that agent, which needs the naming root's owner. OWN: the town does its
      // half in the finish part (town-name).
      const d = decl();
      if (!d.agents.estate) {
        const out = ctx.sh('npx', ['tsx', 'scripts/add-estate-agent.mts', '--estate', request.id, '--home', `https://${d.homeHost}`]);
        const agent = /estate agent:\s+(0x[0-9a-fA-F]{40})/.exec(out)?.[1];
        if (!agent) throw new Error('add-estate-agent did not report the estate agent');
        d.agents.estate = agent.toLowerCase();
        writeDecl(d);
      }
      // The estate's REGISTRY agent (its AIMS statement's subject and signer — scripts/lib/estate-registry-agent.mts).
      const registryAgent = async () => { if (!d.agents.registry && !OWN) {
        if (DRY) { ctx.recorded.push(`ensureRegistryAgent --estate ${request.id}   (in process)`); }
        else {
          const v = localVars();
          if (!v.RPC_URL || !v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY || !v.A2A_MASTER_PRIVATE_KEY) throw new Error('the custody file lacks RPC_URL, the interactions key or the relay key — re-run from agents');
          const { ensureRegistryAgent } = await import('../lib/estate-registry-agent.mts');
          const deployment = TOWN.deployment ?? ((await import('@ap-home/deployments')).getDeployments((process.env.DEPLOYMENT ?? 'faithchain') as never) as unknown as Record<string, unknown>);
          const r = await ensureRegistryAgent({ estate: request.id, rpcUrl: v.RPC_URL, chainId: TOWN.chain.id, deployment, interactionsKey: v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY as `0x${string}`, relayKey: v.A2A_MASTER_PRIVATE_KEY as `0x${string}`, paymasterService: paymasterServiceOf(process.env), log: (l) => console.log(l) });
          d.agents.registry = r.registry;
          writeDecl(d);
        }
      } };
      // Where the name is claimed on AP Commons, the registry agent is made inside the claim's minimum wait.
      if (DRY || !namesAtCommons()) await registryAgent();
      // A town rooted at AP Commons (its federation block names Commons as another chain): `.estate` lives there, open
      // to anyone, so the build claims it for the estate agent itself (spec 459 I1) — no root owner, no waiting.
      if (namesAtCommons()) {
        if (DRY) { ctx.recorded.push(`claim ${request.id}.estate on AP Commons for ${d.agents.estate}`); return 'done'; }
        const { claimCommonsEstateName } = await import('./commons-name.mts');
        const r = await claimCommonsEstateName({ label: request.id, agent: d.agents.estate as `0x${string}`, log: (l) => console.log(`  ${l}`), meanwhile: registryAgent });
        d.estateNameRegistered = true;
        writeDecl(d);
        return { state: 'done', detail: `${r.name} on AP Commons${r.claimed ? '' : ' (already the estate agent\'s)'}` };
      }
      if (OWN) return 'done';
      if (!registerEstateName(d.agents.estate, localVars().RPC_URL)) return 'waiting';
      d.estateNameRegistered = true;
      writeDecl(d);
    },
  },
  federation: {
    title: 'Set up its federation services (treasury, payment gate, APrim)',
    run: async () => {
      // spec 460: only a town that joined the federation's coin says where the coin is. Not joined: nothing to do, and
      // nothing marked done — a re-run after the town joins does it then.
      const fed = parseFederationBlock(TOWN.federation);
      if (!fed) return { state: 'skipped', detail: NOT_JOINED };
      const d = decl();
      if (!d.agents?.estate) throw new Error('the estate has no estate agent yet — run estate-name first; its treasury hangs under it');
      // 1. The estate's PAYMENT gate key: made once, checkpointed before anything uses it (a resumed build installs the
      //    SAME key — EstateCredits is configured with its address), then installed on the Home only.
      //    A HOSTED estate's gate is its vault key (home step): its address is read from the live Home, and no key is made.
      let gate: { key?: `0x${string}`; address: string };
      let naming: { address: string };
      if (useVaultGate()) {
        if (DRY) { gate = { address: fakeAddr(`home-gate${request.id}`) }; }
        else {
          const r = await ctx.http(`https://${d.homeHost}/connect/estate-services`);
          const addr = String((r.status === 200 ? (await r.json()).gate : '') ?? '');
          if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) throw new Error(`the Home did not report its vault gate's address (GET /connect/estate-services → ${r.status}) — is the home step deployed?`);
          gate = { address: addr };
        }
        naming = gate;
      } else {
        gate = ensurePaymentGate(LOCAL);
        await mustCheckpoint('federation');
        naming = ensureNamingGate(LOCAL);
      }
      const choice = estateServicesChoice(d.estateServices);
      // 2. The estate agent's treasury, and EstateCredits configured with this gate — signed with the estate's own keys.
      //    Amounts the declaration does not state are left as they are on chain (a first configure: 1000 APrim a day; the
      //    allowance stays 0), so a re-run never undoes what the estate raised itself.
      const coinOnly = parseEstateServicesConfig(JSON.stringify({ federation: { coin: { chainId: TOWN.chain.id, ...fed.coin } } }), TOWN.chain.id);
      let treasury: string;
      let dailyCap: bigint;
      if (DRY) {
        ctx.recorded.push(`estateTreasury --estate ${request.id} --gate ${gate.address} --daily-cap ${choice.dailyCap ?? 'as-is'} --limit ${choice.limit ?? 'as-is'} --run   (in process)`);
        treasury = fakeAddr(`treasury${request.id}`);
        dailyCap = choice.dailyCap ?? DEFAULT_DAILY_CAP;
      } else {
        const v = localVars();
        const rpcUrl = v.RPC_URL;
        if (!rpcUrl) throw new Error('the custody file lacks RPC_URL — re-run from agents');
        const { estateTreasury } = await import('../lib/estate-treasury-chain.mts');
        const deployment = TOWN.deployment
          ?? ((await import('@ap-home/deployments')).getDeployments((process.env.DEPLOYMENT ?? 'faithchain') as never) as unknown as Record<string, unknown>);
        // After `vault-custody` the treasury answers only to the key vault's interactions key, and there is no local key:
        // the change is signed through the vault itself (ap-home #284). The runtime's caller token is minted in memory,
        // the agent comes from the declaration and the treasury from the Home (both were derived from the retired key).
        let signers: Pick<Parameters<typeof estateTreasury>[0], 'interactionsKey' | 'relayKey' | 'custodian' | 'relayer' | 'addresses'>;
        if (!v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY && /local relay and interactions keys were retired/.test(readFileSync(LOCAL, 'utf8'))) {
          const r0 = await ctx.http(`https://${d.homeHost}/connect/estate-services`);
          const published = String((r0.status === 200 ? (await r0.json())?.credits?.treasury : '') ?? '');
          if (!/^0x[0-9a-fA-F]{40}$/.test(published)) throw new Error('the estate is custodied by its key vault and its Home names no treasury: there is nothing the vault can change — rebuild the estate');
          const { estateVaultAccounts } = await import('../lib/vault-accounts.mts');
          const accounts = await estateVaultAccounts(wranglerVars(TOML_PATHS.runtime, request.id), mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-runtime`));
          signers = { ...accounts, addresses: { agent: d.agents.estate as `0x${string}`, treasury: published as `0x${string}` } };
        } else {
          if (!v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY || !v.A2A_MASTER_PRIVATE_KEY) throw new Error('the custody file lacks the interactions key or the relay key — re-run from agents');
          signers = { interactionsKey: v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY as `0x${string}`, relayKey: v.A2A_MASTER_PRIVATE_KEY as `0x${string}` };
        }
        const r = await estateTreasury({
          estate: request.id, rpcUrl, chainId: TOWN.chain.id, deployment, ...signers, paymasterService: paymasterServiceOf(process.env),
          services: coinOnly, gate: gate.address.toLowerCase() as `0x${string}`, dailyCap: choice.dailyCap, limit: choice.limit, run: true,
          log: (l) => console.log(`  ${l}`),
        });
        if (r.code !== 0) throw new Error(`the estate's treasury: ${r.error ?? `exit ${r.code}`}`);
        treasury = r.treasury;
        dailyCap = r.dailyCap;
      }
      // 3. The Home's settings: the gate key (sensitive) and ESTATE_SERVICES_JSON (the town's coin, this treasury, the
      //    declared rules — none by default). Written and the Home rebuilt only when they changed.
      const { json } = estateServicesDocument({ chainId: TOWN.chain.id, coin: fed.coin, estateName: d.name, treasury, dailyCap, rules: choice.rules });
      const homeEnv = homeFederationEnv({ paymentGateKey: gate.key, servicesJson: json });  // no key for a vault gate
      const digest = createHash('sha256').update(`${json}\n${gate.address}`).digest('hex');
      if (state.federationHome !== digest) {
        await setHomeEnv(homeEnv.sensitive, homeEnv.plain);
        await deployHome();
        state.federationHome = digest;
        save();
      }
      // 4. The check: the Home now publishes the estate's application to the federation — what the federation's operator
      //    (`ap-studio federation approve <estate>`) reads to trust the naming gate on AP Commons and allocate APrim.
      const want = { gate: gate.address, namingGate: naming.address, treasury, estateName: d.name };
      if (!DRY) {
        // A Home just deployed answers from its previous version for a few seconds: ask until it agrees, for a minute.
        let findings: string[] = [];
        for (let i = 0; i < 20; i++) {
          const r = await ctx.http(`https://${d.homeHost}/connect/estate-services`);
          findings = publishedFindings(r.status === 200 ? await r.json().catch(() => null) : null, want);
          if (!findings.length) break;
          await new Promise((done) => setTimeout(done, 3000));
        }
        if (findings.length) throw new Error(`the Home's /connect/estate-services disagrees: ${findings.join('; ')}`);
      }
      const note = `Federation services: treasury ${treasury}, payment gate ${gate.address}, naming gate ${naming.address} — published at https://${d.homeHost}/connect/estate-services. The federation's operator approves the estate from there (trusts its naming gate on AP Commons, allocates APrim to its treasury)${fed.approvals ? `; approved estates are listed at ${fed.approvals}` : ''}. Until the treasury's allowance is raised the estate pays nothing for its people (estateServices.limit in its declaration, then re-run; or scripts/estate-treasury.mts --limit).`;
      state.notes = [...state.notes.filter((n) => !n.startsWith('Federation services:')), note];
      return { state: 'done', detail: `treasury ${treasury} · payment gate ${gate.address}` };
    },
  },
  'vault-custody': {
    title: 'Hand all its agents and its treasury to its key vault',
    run: async () => {
      // The key inventory (2026-12-21): only the harness agent was moved to the vault key; the interactions service agent,
      // the estate agent, its treasury and its registry agent stayed custodied by the LOCAL interactions key in the custody
      // file, and the local relay key kept its gas. Every one moves to the vault key here; then both local keys are
      // deleted from the custody file, so the handover seals no raw key that controls anything (scripts/lib/vault-custody.mts).
      const d = decl();
      const v = localVars();
      if (DRY) { ctx.recorded.push(`vault-custody --estate ${request.id}   (in process: rotate salts 0–4 to the vault key, sweep the relay, retire the local keys)`); return 'done'; }
      if (!v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY) return 'done';
      await waitForHealth(`${d.hosts.runtime}/health`);
      const r = await ctx.http(`${d.hosts.runtime}/agent/interactions-session-key`);
      const vaultKey = String((r.status === 200 ? (await r.json()).address : '') ?? '').toLowerCase() as `0x${string}`;
      if (!/^0x[0-9a-f]{40}$/.test(vaultKey)) throw new Error('the runtime did not report its key-vault interactions key — is it deployed?');
      const { privateKeyToAccount } = await import('viem/accounts');
      const localKey = privateKeyToAccount(v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY as `0x${string}`).address.toLowerCase() as `0x${string}`;
      if (localKey === vaultKey) throw new Error('the local interactions key IS the vault key — the key-vault step did not run');
      const deployment = TOWN.deployment
        ?? ((await import('@ap-home/deployments')).getDeployments((process.env.DEPLOYMENT ?? 'faithchain') as never) as unknown as Record<string, unknown>);
      const { readEstateCustody, custodyAction, retireLocalKeys } = await import('../lib/vault-custody.mts');
      const read = () => readEstateCustody({ rpcUrl: v.RPC_URL, chainId: TOWN.chain.id, entryPoint: deployment.entryPoint as `0x${string}`, factory: deployment.agentAccountFactory as `0x${string}`, localKey, vaultKey });
      const before = await read();
      // The salts are bootstrap's; the declaration says what was actually made. Every declared agent must be one of the
      // computed five, or this step would hand over the wrong accounts — stop instead.
      const computed = new Set(before.map((c) => c.agent));
      const unknown = Object.entries(d.agents ?? {}).filter(([, a]) => typeof a === 'string' && !computed.has(a.toLowerCase() as `0x${string}`));
      if (unknown.length) throw new Error(`declared agents not derived from the local interactions key: ${unknown.map(([k, a]) => `${k} ${a}`).join(', ')} — check the salts in scripts/lib/vault-custody.mts`);
      for (const c of before) {
        const act = custodyAction(c);
        if (!act) continue;
        console.log(`  ${act.role} ${act.agent}: ${act.add ? 'add the vault key, ' : ''}${act.remove ? 'remove the local key' : ''}`);
        ctx.sh('npx', ['tsx', 'scripts/rotate-custodian.mts', '--agent', act.agent, ...(act.add ? ['--add', vaultKey] : []), ...(act.remove ? ['--remove', localKey] : [])],
          { env: { RPC_URL: v.RPC_URL, RELAY_PRIVATE_KEY: v.A2A_MASTER_PRIVATE_KEY, CUSTODIAN_PRIVATE_KEY: v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY, ...(process.env.DEPLOYMENT_FILE ? { DEPLOYMENT_FILE: process.env.DEPLOYMENT_FILE, DEPLOYMENT: process.env.DEPLOYMENT ?? '' } : {}) }, secret: true });
      }
      // Read back: nothing may be left on the local key before it is deleted.
      const left = (await read()).filter((c) => c.deployed && (c.local || !c.vault));
      if (left.length) throw new Error(`still on the local key: ${left.map((c) => `${c.role} ${c.agent}`).join(', ')}`);
      // The local relay's leftover gas goes back to whoever funded it.
      const funderKey = process.env.ESTATE_FUNDER_PRIVATE_KEY;
      if (v.A2A_MASTER_PRIVATE_KEY && funderKey) {
        const { createPublicClient, createWalletClient, http, defineChain } = await import('viem');
        const chain = defineChain({ id: TOWN.chain.id, name: TOWN.chain.name, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [v.RPC_URL] } } });
        const pc = createPublicClient({ pollingInterval: CHAIN_POLL_MS, chain, transport: http(v.RPC_URL) });
        const relay = privateKeyToAccount(v.A2A_MASTER_PRIVATE_KEY as `0x${string}`);
        const to = privateKeyToAccount(funderKey as `0x${string}`).address;
        const [bal, gasPrice] = await Promise.all([pc.getBalance({ address: relay.address }), pc.getGasPrice()]);
        const value = bal - 21_000n * gasPrice;
        if (value > 0n) {
          const hash = await createWalletClient({ chain, account: relay, transport: http(v.RPC_URL) }).sendTransaction({ to, value, gas: 21_000n, gasPrice, type: 'legacy' });
          await pc.waitForTransactionReceipt({ hash });
          console.log(`  the local relay's leftover gas went back to the funder ${to} (tx ${hash})`);
        }
      }
      writeFileSync(LOCAL, retireLocalKeys(readFileSync(LOCAL, 'utf8'), vaultKey, new Date().toISOString()), { mode: 0o600 });
      await mustCheckpoint('vault-custody');
      state.notes.push(`Every estate agent (interactions, harness, estate agent, treasury, registry) is custodied by the key vault's interactions key ${vaultKey}; the local relay and interactions keys were deleted from the custody file. Changing the treasury's settings from now on goes through the key vault, not a key on a machine.`);
      return 'done';
    },
  },
  issuer: {
    title: 'Make it an issuer others can check (spec 461)',
    run: async () => {
      // SPEC 461 §8.2 "Estate to issuers". The issuer is the estate's connect service agent (issuer.mts says why). Its
      // two P-256 issuing keys live in the estate's key vault; its facets are signed and anchored BY it, through the
      // vault (its custodian since vault-custody); its did:web document and status lists are served at the Home's host.
      // Every part reads first and does only what is missing (issuer.mts `issuerWork`). No raw key, anywhere.
      const d = decl();
      const { agent } = issuerAgentOf(d);
      // 1. The keys and the issuer caller (hosted: the town's ceremony here; own accounts: the town made them in
      //    town-access and sealed the caller's token to this build).
      // 0. AN ESTATE WHOSE ISSUING KEYS ARE ON THE ISOLATED LISTENER (Ring 0 spec 465 §6.2.3). The operator made the
      //    keys in the estate's tenant `<id>-issuer-v1` there and pinned their ids and public halves
      //    (`ESTATE_ISSUER_PINS_FILE`, `publication.keys`). The facets are built over those public keys. NO key and no
      //    `<id>-issuer` caller is made on the shared key service, nothing is read from it, the status mode is `vault`
      //    from the first declaration, and the runtime gets no `AKCS_ISSUER_TOKEN`.
      const pinned = operatorPins(['publication.keys']);
      const listener = pinned ? listenerIssuerKeys(pinned) : null;
      // A direct signer can be commissioned before the operator has an accreditation UID.
      // Register its existing public facets only. No caller token is installed on the runtime.
      const direct = argv.includes('--direct');
      if (direct && (ONLY !== 'issuer' || OWN || listener || !TOWN.deployment)) {
        throw Error('--direct requires --only issuer on a hosted descriptor town without listener pins');
      }
      const vaultMode = direct || !!listener;
      if (!vaultMode && d.issuer?.statusMode === 'vault') {
        throw Error('A vault issuer needs its publication keys or --only issuer --direct. Refusing to switch to bootstrap.');
      }
      let vault: IssuerVault;
      let issuerToken: string | undefined;
      if (listener) {
        vault = { keys: listener.keys, caller: true };
        console.log(`  issuing keys: on the isolated listener (${ESTATE_ISSUER_SUITES.map((s) => `${s} ${listener.keys[s]}`).join(', ')}); the shared key service is not asked`);
      } else if (direct) {
        const id = request.id;
        if (DRY) {
          would(`verify ${id}'s tenant, two issuing keys and revision key, then read the two public keys`);
          would(`issuerOnChain: declare Connect ${agent} a service and anchor both signed public facets`);
          would(`deploy ${names.runtime} in vault status mode without a runtime signing token`);
          return { state: 'done', detail: 'direct signer preview: no credentials, transactions or deployment changes' };
        }
        const settings = wranglerVars(TOML_PATHS.runtime, id);
        const vaultSettings = wranglerVars(TOML_PATHS.vault, id);
        // The token issuer in the signed descriptor and the key service's public origin
        // are different identifiers. Both deployed clients must agree on the latter.
        const base = new URL(settings.AKCS_BASE_URL!);
        if (base.protocol !== 'https:' || base.origin !== settings.AKCS_BASE_URL ||
            base.origin !== vaultSettings.AKCS_BASE_URL || settings.AKCS_TENANT_ID !== id || vaultSettings.AKCS_TENANT_ID !== id)
          throw Error('direct issuer key service or tenant differs between the runtime and vault');
        const st = readStatus(cvm, TOWN.kms, id);
        if (!st.tenant || st.label !== tenantLabel || !settings.AKCS_INTERACTIONS_KEY_ID || !settings.AKCS_RELAY_KEY_ID ||
            settings.AKCS_INTERACTIONS_KEY_ID !== st.keys[id + '-interactions-session'] || settings.AKCS_RELAY_KEY_ID !== st.keys[id + '-relay'])
          throw Error('direct issuer custody does not match the approved request');
        const { estateIssuerKeyId } = await import('../../apps/shared/src/estate-issuer-names.ts');
        const facets = [estateIssuerKeyId(id, 'es256-vc-jose'), estateIssuerKeyId(id, 'es256-sd-jwt')] as const;
        const shape = { estate: id, tenantId: id, facets, publicationKeyId: `issuer-publication:${facets[0].split(':').at(-1)}` };
        // The control plane reads the same state in under a second; the node's own command (half a minute) is the
        // way only where this machine has no control plane.
        const issuerControl = controlOf();
        const keys = publicationKeyWork(issuerControl ? controlPublicationState(issuerControl, id, [...facets, shape.publicationKeyId]) : parsePublicationKeyState(cvm(publicationKeyCommands(TOWN.kms, shape).status)), {
          ...shape, declared: { jose: st.keys[estateIssuerKeyName(id, 'es256-vc-jose')]!, sdJwt: st.keys[estateIssuerKeyName(id, 'es256-sd-jwt')]! },
        });
        if (!keys.revision || !keys.jose || !keys.sdJwt || new Set([keys.jose, keys.sdJwt, keys.revision]).size !== 3)
          throw Error('direct issuer requires three distinct existing keys');
        vault = { keys: { 'es256-vc-jose': keys.jose, 'es256-sd-jwt': keys.sdJwt }, caller: true };
        issuerToken = mintEstateToken(cvm, TOWN.kms, id, tenantLabel, `${id}-issuer`);
      } else if (DRY) {
        vault = withEgress(az, cvm, TOWN.kms, request.id, () => ensureIssuerVault(cvm, TOWN.kms, request.id, tenantLabel), ISSUER_KEY_SUFFIXES);
        if (vault.caller) issuerToken = 'dry';
      } else if (OWN) {
        const p = pkg().issuer;
        if (!p) return { state: 'waiting', detail: 'the town has not made this estate\'s issuer keys yet — it does in its town-access part; then build again' };
        vault = p.token && ESTATE_ISSUER_SUITES.every((s) => p.keys[s]) ? { keys: p.keys as Record<EstateIssuerSuite, string>, caller: true } : { keys: p.keys, caller: false, blocked: p.blocked ?? 'the town package carries no issuer caller' };
        issuerToken = p.token;
      } else {
        vault = withEgress(az, cvm, TOWN.kms, request.id, () => ensureIssuerVault(cvm, TOWN.kms, request.id, tenantLabel), ISSUER_KEY_SUFFIXES);
        if (vault.caller) issuerToken = mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-issuer`);
      }
      const keyNames = ESTATE_ISSUER_SUITES.map((s) => estateIssuerKeyName(request.id, s)).join(', ');
      // Without its caller nothing can read the keys' public halves, so no facet can be made: the step waits, said.
      if (!vault.caller || (!issuerToken && !listener)) return { state: 'waiting', detail: `issuer keys ${keyNames} are in the key vault; ${vault.caller ? 'no issuer token' : vault.blocked}` };
      const keys = vault.keys;

      // 2. The facets over those keys (spec 304), one per suite. A key already published keeps its validFrom, so the
      //    same document — and the same anchor — comes out on every run.
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      const { estateIssuerFacet, parseEstateIssuer } = await import('../../apps/shared/src/estate-issuer.ts');
      const declared = parseEstateIssuer(d.issuer ? JSON.stringify(d.issuer) : undefined);
      let jwks: Record<EstateIssuerSuite, { kty: 'EC'; crv: 'P-256'; x: string; y: string }>;
      if (listener) jwks = listener.jwks;
      else if (DRY) jwks = Object.fromEntries(ESTATE_ISSUER_SUITES.map((s) => [s, { kty: 'EC', crv: 'P-256', x: createHash('sha256').update(`x${s}`).digest('base64url'), y: createHash('sha256').update(`y${s}`).digest('base64url') }])) as typeof jwks;
      else jwks = await (await import('../lib/vault-accounts.mts')).issuerPublicJwks(rv, issuerToken!, keys);
      const now = new Date();
      if (direct && d.issuer && (!declared || ESTATE_ISSUER_SUITES.some(suite => {
        const prior = declared.facets.find(f => f.suite === suite);
        const jwk = prior?.document.facet.publicKeyJwk;
        return prior?.akcsKeyId !== keys[suite] || jwk?.x !== jwks[suite].x || jwk?.y !== jwks[suite].y;
      }))) throw Error('direct registration cannot replace declared issuer keys');
      const facets = ESTATE_ISSUER_SUITES.map((suite) => ({
        suite, akcsKeyId: keys[suite],
        facet: estateIssuerFacet({ homeOrigin: `https://${decl().homeHost}`, agent, estate: request.id, suite, publicKeyJwk: jwks[suite], validFrom: facetValidFrom(declared?.facets as never, suite, jwks[suite], now) }),
      }));

      // 3. On chain, through the vault: the agent typed a service, each facet signed by it and anchored by it.
      let issuer: import('../../apps/shared/src/estate-issuer.ts').EstateIssuerV1;
      if (DRY && listener) {
        // A dry run over the listener's keys changes nothing here or anywhere: it prints each facet the issuer agent
        // would sign, and reads the chain (read only) when this checkout holds the estate's reader address.
        for (const f of facets) console.log(`\n--- facet ${f.facet.keyId} (key ${f.akcsKeyId} on the isolated listener) as the issuer agent would sign it ---\n${JSON.stringify(f.facet, null, 2)}\n---`);
        const rpcUrl = custody().RPC_URL;
        let pending = 'unknown (this checkout has no custody file, so the chain was not read): declare the agent a service if it is not, sign and anchor both facets';
        if (rpcUrl && TOWN.deployment) {
          const { issuerOnChain } = await import('../lib/issuer-chain.mts');
          const seen = await issuerOnChain({ estate: request.id, rpcUrl, chainId: TOWN.chain.id, deployment: TOWN.deployment, agent, facets, declared, statusMode: 'vault', run: false, log: (l: string) => console.log(`  ${l}`) });
          const work = issuerWork({ keys, caller: true, agentTyped: seen.agentTyped, facets: seen.facets as Record<EstateIssuerSuite, FacetState>, declared: true, deployed: true, tokenInstalled: true });
          pending = work.length ? work.join(', ') : 'nothing: the agent is a service and both facets are live';
        }
        would(`on the town chain, from the issuer agent ${agent} through the key vault: ${pending}`);
        would(`write the issuer (status mode vault, both facets) to ${DECL} and to ISSUER in ${TOML_PATHS.runtime} [env.${request.id}.vars]`);
        if (state.issuerTokenInstalled) would(`delete the runtime's AKCS_ISSUER_TOKEN secret (a bootstrap caller this estate no longer uses)`);
        would(`deploy ${names.runtime} once (no AKCS_ISSUER_TOKEN is set)`);
        return { state: 'done', detail: 'dry run: nothing was written, signed or sent' };
      } else if (DRY) {
        ctx.recorded.push(`issuerOnChain --estate ${request.id} --agent ${agent} --facets ${facets.map((f) => f.facet.keyId).join(',')} --run   (in process, through the key vault)`);
        // These simulated keys cannot be published, even into the local release files.
        would(`declare the bootstrap issuer in ${DECL} and set ISSUER on ${names.runtime} (no isolated listener pins provided)`);
        if (!state.issuerTokenInstalled) would(`install the AKCS_ISSUER_TOKEN secret on ${names.runtime}`);
        would(`deploy ${names.runtime}`);
        return { state: 'done', detail: 'dry run: no issuer declaration, settings or deployment changed' };
      } else {
        const v = localVars();
        if (!v.RPC_URL) throw new Error('the custody file lacks RPC_URL — re-run from chain-access');
        const deployment = TOWN.deployment
          ?? ((await import('@ap-home/deployments')).getDeployments((process.env.DEPLOYMENT ?? 'faithchain') as never) as unknown as Record<string, unknown>);
        const { issuerOnChain } = await import('../lib/issuer-chain.mts');
        const base = { estate: request.id, rpcUrl: v.RPC_URL, chainId: TOWN.chain.id, deployment, agent, facets, declared, ...(vaultMode ? { statusMode: 'vault' as const } : {}), log: (l: string) => console.log(`  ${l}`) };
        const seen = await issuerOnChain({ ...base, run: false });
        const pending = issuerWork({ keys, caller: true, agentTyped: seen.agentTyped, facets: seen.facets as Record<EstateIssuerSuite, FacetState>, declared: true, deployed: true, tokenInstalled: true });
        if (pending.some((w) => w === 'agent-type' || w.startsWith('sign:') || w.startsWith('anchor:'))) {
          const { estateVaultAccounts } = await import('../lib/vault-accounts.mts');
          const accounts = await estateVaultAccounts(rv, OWN ? pkg().runtimeToken : mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-runtime`));
          issuer = (await issuerOnChain({ ...base, ...accounts, run: true })).issuer;
        } else issuer = seen.issuer;
      }

      // 4. Published: the issuer into the declaration (→ the runtime's derived ISSUER), the issuer caller's token onto
      //    the runtime, and the runtime redeployed when either changed. The Home needs nothing new: it serves
      //    /a/<address>/did.json and /status/… from the runtime it already knows (A2A_CUSTODY_URL).
      const issuerJson = JSON.stringify(issuer);
      const work = issuerWork({
        keys, caller: true, agentTyped: true, facets: Object.fromEntries(ESTATE_ISSUER_SUITES.map((s) => [s, 'anchored'])),
        declared: JSON.stringify(d.issuer ?? null) === issuerJson && rv.ISSUER === issuerJson,
        deployed: state.issuerDeployed === createHash('sha256').update(issuerJson).digest('hex'),
        // A vault-backed deployment binds the isolated publisher. It must
        // never reinstall the bootstrap list caller in the serving Worker.
        tokenInstalled: issuer.statusMode === 'vault' || state.issuerTokenInstalled === true,
      });
      if (work.includes('declare')) {
        writeDecl({ ...d, issuer });
        setVar('runtime', 'ISSUER', issuerJson);
        if (wranglerVars(TOML_PATHS.runtime, request.id).ISSUER !== issuerJson) throw new Error('the issuer did not land in the runtime\'s settings');
      }
      if (issuer.statusMode === 'bootstrap' && work.includes('token')) { if (!issuerToken) throw new Error('a bootstrap issuer needs its caller token'); putSecret('runtime', 'AKCS_ISSUER_TOKEN', issuerToken); state.issuerTokenInstalled = true; save(); }
      // Over the listener's keys the runtime holds no status caller: one a bootstrap declaration installed is removed
      // before the deploy, or the runtime would refuse its own settings once the issuer host is bound.
      if (vaultMode && state.issuerTokenInstalled) {
        wrangler(['secret', 'delete', 'AKCS_ISSUER_TOKEN', '--env', request.id, '-c', TOML_PATHS.runtime], { input: 'y\n' });
        state.issuerTokenInstalled = false;
        save();
      }
      if (work.includes('deploy-runtime')) {
        await deployWorker('runtime');
        state.issuerDeployed = createHash('sha256').update(issuerJson).digest('hex');
        if (state.done.includes('deploy')) state.deployedDigest = deployedDigest();
        save();
      }

      // 5. The check (§8.3): what a stranger's software would do, from the Home's public URLs and this build's own
      //    chain reads.
      await waitForHealth(`${d.hosts.runtime}/health`);
      const { checkIssuerPublication, readIssuerResource, readAfterIssuerDeploy } = await import('../lib/issuer-check.mts');
      const check = await checkIssuerPublication({
        issuer, homeOrigin: `https://${d.homeHost}`, rpcUrl: localVars().RPC_URL, usv: rv.UNIVERSAL_SIGNATURE_VALIDATOR,
        fetchText: work.includes('deploy-runtime') ? readAfterIssuerDeploy : readIssuerResource,
      });
      // Over the listener's keys the lists are signed on the operator's host, after issuer-host and issuer-enrol: this
      // step checks the DID document against the chain and stops there.
      if (vaultMode) {
        if (!check.document.ok) throw new Error(`${check.did}: the DID document the Home serves does not match the chain (${check.document.reason})`);
        state.notes = [...state.notes.filter((n) => !n.startsWith('Issuer:')), `Issuer: ${check.did}. Its DID document is at https://${d.homeHost}/a/${agent}/did.json. Status publication requires the estate's enrolled publisher.`];
        return { state: 'done', detail: `${check.did} resolves and matches the chain (status mode vault). Its lists are published after issuer-host and issuer-enrol.` };
      }
      const outcome = issuerOutcome(check);
      if (outcome.state === 'failed') throw new Error(outcome.detail);
      state.notes = [...state.notes.filter((n) => !n.startsWith('Issuer:')), `Issuer: ${check.did} — its DID document is at https://${d.homeHost}/a/${agent}/did.json and its status lists under https://${d.homeHost}/status/ (signed in the key vault, re-signed daily by the runtime's hourly cron).${outcome.state === 'waiting' ? ` Waiting: ${outcome.detail}` : ''}`];
      return outcome;
    },
  },
  // What an approved credential release bound on the runtime, written from the declaration into this estate's block.
  // Run by name. It deploys nothing: its job is that the block is what is live before any step deploys the block.
  'release-bindings': {
    title: 'Write the declared release bindings into the runtime\'s settings',
    run: async () => {
      const want = releaseBindings();
      const count = Object.keys(want.vars).length + Object.keys(want.services).length;
      if (!count) return { state: 'done', detail: `${DECL} declares no release bindings for the runtime` };
      const before = readFileSync(TOML_PATHS.runtime, 'utf8');
      const lacking = releaseBindingsMissing(before, request.id, want);
      const staged = stageReleaseBindings(before, request.id, want);
      if (staged === before) return { state: 'done', detail: `the runtime's settings already carry all ${count} declared release bindings` };
      if (DRY) { would(`write ${lacking.join(', ')} into ${TOML_PATHS.runtime} [env.${request.id}]`); return { state: 'done', detail: 'dry run: nothing was written' }; }
      writeFileSync(TOML_PATHS.runtime, staged);
      return { state: 'done', detail: `wrote ${lacking.join(', ')} into the runtime's settings; nothing was deployed` };
    },
  },
  // ── THE ESTATE ISSUER (Ring 0 spec 465 §6.2, docs/runbooks/connect-credential-acts.md "Builder steps") ──────────
  // Four steps and one command, run one at a time with `--only <step>`. None is in the one-click list. Each reads
  // first, does only what is missing, and says in a dry run what it would change outside this checkout
  // (estate-issuer-steps.mts `ESTATE_ISSUER_STEP_EFFECTS`). They take the town from this build's own resolution, so a
  // town from a signed descriptor works as one with a committed profile.
  'issuer-vault-key': {
    title: 'Bind the issuer agent\'s vault key: its own records, and only those',
    run: async () => {
      const d = decl();
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      const issuer = String(d.issuer?.agent ?? issuerAgentOf(d).agent).toLowerCase() as `0x${string}`;
      const vaultUrl = String(d.hosts?.vault ?? '');
      if (!vaultUrl) return { state: 'waiting', detail: 'the estate\'s vault has no declared host yet: the deploy step reports it' };
      const lacking = (['DELEGATION_MANAGER', 'TIMESTAMP_ENFORCER'] as const).filter((k) => !/^0x[0-9a-fA-F]{40}$/.test(rv[k] ?? ''));
      if (lacking.length) throw new Error(`the estate's runtime settings lack ${lacking.join(', ')}`);
      const { issuerVaultKey, ISSUER_VAULT_RESOURCES, ISSUER_VAULT_KEY_DAYS } = await import('../lib/issuer-vault-key.mts');
      const base = { vaultUrl, issuer, chainId: TOWN.chain.id, delegationManager: rv.DELEGATION_MANAGER as `0x${string}`, timestampEnforcer: rv.TIMESTAMP_ENFORCER as `0x${string}`, log: (l: string) => console.log(`  ${l}`) };
      // Read first, the same GET in a dry run and a real one. A vault that is not deployed yet is said, never guessed.
      const seen = await issuerVaultKey({ ...base, run: false }).catch((e) => { if (!DRY) throw e; console.log(`  the vault was not read (${e instanceof Error ? e.message : String(e)})`); return null; });
      if (seen?.bound) return { state: 'done', detail: seen.why };
      if (DRY) {
        would(`prove control of ${issuer} to ${vaultUrl} and have it provision the agent's envelope key in the estate's tenant of the key service`);
        would(`bind ${issuer}'s vault key at ${vaultUrl} for ${ISSUER_VAULT_RESOURCES.join(', ')} (read, write; ${ISSUER_VAULT_KEY_DAYS} days), the authorization signed by the agent's custodian through the key vault`);
        return { state: 'done', detail: 'dry run: nothing was signed or bound' };
      }
      const { estateVaultAccounts } = await import('../lib/vault-accounts.mts');
      const { custodian } = await estateVaultAccounts(rv, OWN ? pkg().runtimeToken : mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-runtime`));
      const done = await issuerVaultKey({ ...base, run: true, sign: (digest) => custodian.signMessage({ message: { raw: digest } }) });
      return { state: 'done', detail: `the issuer agent ${issuer} holds its vault key binding until ${done.expiresAt}: bind again before then (a second run does it once this one has ended)` };
    },
  },
  'issuer-types': {
    title: 'Name every credential type on the issuer\'s facets',
    run: async () => {
      const missing = facetTypesWork(decl().issuer, `https://${decl().homeHost}`);
      if (!missing.length) return { state: 'done', detail: 'both facets already name every credential type the estate issues' };
      // The `issuer` step builds each facet from the estate's type table and signs and anchors what the chain lacks.
      console.log(`  facets to sign and anchor again: ${missing.join(', ')}`);
      const outcome = await steps.issuer!.run();
      const left = facetTypesWork(decl().issuer, `https://${decl().homeHost}`);
      if (left.length && !DRY) return { state: 'waiting', detail: `the issuer step did not publish ${left.join(', ')} yet: ${typeof outcome === 'object' ? outcome.detail : outcome ?? ''}` };
      return 'done';
    },
  },
  'issuer-host': {
    title: 'Install the issuer host: status mode vault, bindings, callers, both Workers',
    run: async () => {
      const d = decl();
      const pinsFile = process.env.ESTATE_ISSUER_PINS_FILE;
      if (!pinsFile && !DRY) return { state: 'waiting', detail: 'set ESTATE_ISSUER_PINS_FILE to the operator\'s public pins for this estate (estate-issuer-steps.mts `OperatorIssuerPins`)' };
      const operator = operatorPins(HOST_PINS) ?? parseOperatorIssuerPins(JSON.stringify(dryOperatorPins()));
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      // The four tokens. Minted once, kept in the estate's custody file (0600, sealed with the build's checkpoint),
      // installed as Worker secrets. Only their digests go into settings.
      const TOKENS = { caller: 'ESTATE_MEMBERSHIP_ISSUER_TOKEN', operator: 'ESTATE_ISSUER_OPERATOR_TOKEN', sender: 'ISSUER_SENDER_TOKEN', publication: 'ESTATE_PUBLICATION_TOKEN' } as const;
      // A fifth when the operator's pins name no approver: the approver Worker's token for this host, which
      // `issuance-workers` installs on that Worker.
      const local = custodyTokens([...Object.values(TOKENS), ...(operator.approverSha256 ? [] : [ISSUANCE_CUSTODY.host])], 'the estate issuer\'s callers (docs/runbooks/connect-credential-acts.md)');
      const sha = (v: string) => createHash('sha256').update(v).digest('hex');
      const plan = issuerHostPlan({
        estate: request.id, estateName: d.name ?? request.name ?? request.id, homeOrigin: `https://${d.homeHost}`, chainId: TOWN.chain.id,
        ...(TOWN.descriptor ? { descriptorEpoch: TOWN.descriptor.epoch } : {}),
        resolver: rv.PROFILE_RESOLVER ?? '', entryPoint: rv.ENTRY_POINT ?? '', issuer: DRY ? (await declaredOrPlannedIssuer(d, operator)).issuer : d.issuer, operator,
        tokens: { callerSha256: sha(local[TOKENS.caller]!), operatorSha256: sha(local[TOKENS.operator]!), senderSha256: sha(local[TOKENS.sender]!), publicationSha256: sha(local[TOKENS.publication]!),
          ...(operator.approverSha256 ? {} : { approverSha256: sha(local[ISSUANCE_CUSTODY.host]!) }) },
        vault: names.vault, runtime: names.runtime,
        // The estate's record says which arrangement signs its lists (signing-route writes it).
        ...(issuanceRecord().signing === 'direct' ? { signerService: signerNames(request.id).worker } : {}),
      });
      // 1. Settings, this estate's blocks only. A value already there under another setting stops the step.
      //    A dry run stages both in memory, so a refusal is the real one, and leaves the checkout as it is.
      const stagedVault = stageIssuerHost(readFileSync(TOML_PATHS.vault, 'utf8'), plan.vault);
      const stagedRuntime = stageIssuerRuntime(stageMembershipBindings(readFileSync(TOML_PATHS.runtime, 'utf8'), request.id, names.vault), plan.runtime);
      const recordJson = JSON.stringify(plan.record);
      if (DRY) {
        for (const [app, staged] of [['vault', stagedVault], ['runtime', stagedRuntime]] as const)
          would(`write this estate's issuer host settings into ${TOML_PATHS[app]} (${staged === readFileSync(TOML_PATHS[app], 'utf8') ? 'unchanged' : `${staged.length} bytes`})`);
        if (JSON.stringify(d.issuer) !== recordJson) would(`declare the issuer with its status mode and host pins in ${DECL}`);
        if (rv.ISSUER !== recordJson) would(`set ISSUER in ${TOML_PATHS.runtime} [env.${request.id}.vars]`);
      } else {
        writeFileSync(TOML_PATHS.vault, stagedVault);
        writeFileSync(TOML_PATHS.runtime, stagedRuntime);
        if (JSON.stringify(d.issuer) !== recordJson) writeDecl({ ...d, issuer: plan.record });
        if (rv.ISSUER !== recordJson) setVar('runtime', 'ISSUER', recordJson);
      }
      // 2. Secrets: tokens minted here and nothing from a key service. The status signatures are made on the
      //    operator's host, so the vault gets one caller token for the estate station's publication process. A
      //    runtime that serves the vault's lists holds no status caller, so a bootstrap one is removed.
      await together([
        () => putSecrets('vault', { ISSUER_SENDER_TOKEN: local[TOKENS.sender]!, ESTATE_PUBLICATION_TOKEN: local[TOKENS.publication]! }),
        () => putSecrets('runtime', { ESTATE_MEMBERSHIP_ISSUER_TOKEN: local[TOKENS.caller]! }),
      ]);
      if (state.issuerTokenInstalled) {
        wrangler(['secret', 'delete', 'AKCS_ISSUER_TOKEN', '--env', request.id, '-c', TOML_PATHS.runtime], { input: 'y\n' });
        if (!DRY) { state.issuerTokenInstalled = false; save(); }
      }
      // 3. The trust reader's settings file: a private Worker of this estate, bound to the town's accreditation
      //    resolver by the service name the operator pinned. It holds no secret.
      const trustFile = membershipTrustFile(request.id);
      const trustConfig = membershipTrustWorkerConfig({ estate: request.id, runtime: names.runtime, accreditationService: operator.accreditationService,
        vars: { CHAIN_ID: String(TOWN.chain.id), BROKER_ISS: `https://${d.homeHost}`, ISSUER: recordJson },
        trustPins: { accreditation: { uid: operator.accreditation.uid, chainId: operator.accreditation.chainId }, rootDigest: operator.rootDigest } });
      writeOrShow(trustFile, trustConfig);
      // 4. The Workers. The vault first: the runtime's new bindings name its entrypoints. The trust reader before the
      //    runtime: Cloudflare refuses an upload that binds a Worker that does not exist.
      await together([() => deployWorker('vault'), () => deployPrivateWorker(trustFile, {})]);
      await deployWorker('runtime');
      if (DRY) return { state: 'done', detail: 'dry run: nothing was written, set or deployed; `issuer-pins` prints the operator host\'s entries' };
      if (state.done.includes('deploy')) state.deployedDigest = deployedDigest();
      state.issuerDeployed = createHash('sha256').update(recordJson).digest('hex');
      state.operatorNotes = [...state.operatorNotes.filter((n) => !n.startsWith('Estate issuer:')),
        `Estate issuer: the vault secret COMMONS_RPC_URL is the operator's to set (it carries a reader token). On the operator's host, the estate station's publication process (loopback 8799, /etc/ap-estate-publication): put these pins and keys in publication.json (the operator adds baseUrl, managed, workload, chain and any accreditors), add the caller to publication-callers.json with its validity window, run --check and restart it: ${JSON.stringify(plan.station)}. Open the enrolment with issuer-enrol.`];
      save();
      return { state: 'done', detail: 'the issuer host is installed in the vault Worker; the runtime sends its commitments and serves its lists; the lists are signed by the estate station on the operator\'s host once the operator installs the printed entries' };
    },
  },
  'issuer-enrol': {
    title: 'Enrol the issuer at sequence 1',
    run: async () => {
      // The ground first: the commitment is one call to the town's resolver, which refuses an unregistered agent and
      // a predicate the town has not registered. Without this read the host answers `pending` for ever.
      const host = (() => { try { return JSON.parse(wranglerVars(TOML_PATHS.vault, request.id).ESTATE_ISSUER_HOST ?? '') as { issuer?: string; resolver?: string; predicate?: string }; } catch { return null; } })();
      const rpcUrl = custody().RPC_URL;
      if (!host?.issuer || !host.resolver || !host.predicate) { if (!DRY) return { state: 'waiting', detail: 'the issuer host is not installed in the vault\'s settings: run issuer-host first' }; }
      else if (rpcUrl) {
        const { chainGroundReader, commitmentGroundMissing, readCommitmentGround } = await import('../lib/status-commitment-ground.mts');
        const pins = { issuer: host.issuer as `0x${string}`, resolver: host.resolver as `0x${string}`, predicate: host.predicate as `0x${string}` };
        const missing = commitmentGroundMissing(await readCommitmentGround(chainGroundReader(rpcUrl), pins), pins);
        if (missing) return { state: 'waiting', detail: missing };
        console.log('  the town\'s resolver accepts the status commitment: the issuer agent has its profile and the predicate is an active term');
      } else if (!DRY) throw new Error('the custody file lacks RPC_URL: re-run from chain-access');
      else would('read the town chain: the issuer agent\'s profile and the status predicate\'s registration (this checkout has no custody file, so the chain was not read)');
      const reply = await issuerOperator('enrol') as { state?: string; sequence?: number } | null;
      return DRY ? 'done' : enrolOutcome(reply);
    },
  },
  'issuer-founded': {
    title: 'Check the founding credential',
    run: async () => (DRY ? (await issuerOperator('read'), 'done') : foundedOutcome(await issuerOperator('read') as never)),
  },
  // The operator command: `--only issuer-operator --act read|enrol`. It prints the host's own answer.
  'issuer-operator': {
    title: 'Call the issuer host as the operator',
    run: async () => {
      const act = (arg('act') ?? 'read') as OperatorAct;
      const reply = await issuerOperator(act);
      console.log(JSON.stringify(reply, null, 2));
      return { state: 'done', detail: `issuer host ${act} answered` };
    },
  },
  // ── THE ESTATE'S ISSUANCE CHAIN (Ring 0 spec 465 §6.2.3; estate-issuance-steps.mts holds the plans) ──────────────
  // Six named steps, run one at a time with `--only <step>`; none is in the one-click list. Each reads first and does
  // only what is missing. In a dry run none of them writes a file, mints a token or reaches a live system: each prints
  // the files it would write and records what it would run, with every made-up value said to be a stand-in.
  'issuance-approver': {
    title: 'Make the approver key A and its one caller in the key vault',
    run: async () => {
      if (OWN) return { state: 'waiting', detail: 'an estate on its owner\'s accounts has no path to key A yet: the town\'s part makes the estate\'s keys, and it does not make this one' };
      const n = issuanceApproverNames(request.id);
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      const record = issuanceRecord();
      // 1. The key and the caller, each only when missing. Creating a key unseals, so the egress opens for it alone.
      const keyId = withEgress(az, cvm, TOWN.kms, request.id, () => ensureIssuanceApprover(cvm, TOWN.kms, request.id, tenantLabel), ['issuance-approver']);
      // 2. The caller's token: minted once and kept in the custody file. A kept one is reused while the key is the same.
      let token = custody()[ISSUANCE_CUSTODY.approverKms];
      if (!token || record.approver?.keyId !== keyId) {
        token = DRY ? 'dry' : mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, n.subject);
        if (DRY) would(`mint the caller token of ${n.subject} on the key service's VM (one az vm run-command; the token goes to the custody file and is never printed)`);
        keepInCustody(ISSUANCE_CUSTODY.approverKms, token, 'the approver Worker\'s caller at the key service (key A, EIP712 only)');
      }
      // 3. The key's address, read through that caller (it is the one caller allowed the key's purpose).
      const address = DRY ? fakeAddr(`approver${request.id}`) : await (await import('../lib/vault-accounts.mts')).vaultKeyAddress(rv, token, keyId, 'EIP712');
      if (DRY) console.log(`  STAND-INS: the key id ${keyId} and the address ${address} (a dry run asks no key service)`);
      const next: EstateIssuanceRecord = { ...record, approver: { keyId, address, keyName: n.key, purpose: n.purpose, caller: n.subject } };
      if (JSON.stringify(next) !== JSON.stringify(record)) writeIssuanceRecord(next);
      if (record.approver && record.approver.address !== address) console.log(`  key A changed (${record.approver.address} -> ${address}): run issuance-standing, then issuance-workers`);
      return { state: 'done', detail: `key A ${n.key} (${keyId}) is ${address}; its caller ${n.subject} signs EIP712 with it and nothing else` };
    },
  },
  'issuance-standing': {
    title: 'Issue the standing wire to key A and approve it on chain',
    run: async () => {
      const d = decl();
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      const operator = operatorPins(['issuance.evidence']);
      const audience = operator?.issuance?.evidence.audience;
      if (!audience) return { state: 'waiting', detail: 'set ESTATE_ISSUER_PINS_FILE to the operator\'s pins: the standing wire names the listener\'s issuance evidence audience (issuance.evidence.audience)' };
      let record = issuanceRecord();
      let approver = record.approver?.address;
      if (!approver && DRY) { approver = fakeAddr(`approver${request.id}`); console.log(`  STAND-IN: key A is not recorded, so the wire below is delegated to ${approver}; its hash is not the real one`); }
      if (!approver) return { state: 'waiting', detail: 'key A is not recorded: run issuance-approver first' };
      const issuer = String(d.issuer?.agent ?? issuerAgentOf(d).agent).toLowerCase() as `0x${string}`;
      if (!d.issuer) console.log('  the issuer is not declared yet: the wire can be approved now, and is used once the issuer step has run');
      const homeOrigin = `https://${d.homeHost}`;
      const { buildIssuanceStanding, estateIssuanceScope, parseIssuanceStanding } = await import('../../apps/agent-runtime/src/evidence/issuance-standing.ts');
      const { estateIssuerKeyId } = await import('../../apps/shared/src/estate-issuer-names.ts');
      const now = Math.floor(Date.now() / 1000);
      const work = standingWork(record, now, { approver, issuer, types: estateIssuanceScope(homeOrigin).types });
      console.log(`  ${work.why}`);
      // The call that approves hash(S): the same bytes whether S is new or kept.
      let approve: { to: `0x${string}`; value: bigint; data: `0x${string}` };
      if (work.act === 'issue') {
        const enforcers = { delegationManager: rv.DELEGATION_MANAGER, digestBinding: rv.DIGEST_BINDING_ENFORCER, allowedMethods: rv.ALLOWED_METHODS_ENFORCER, allowedTargets: rv.ALLOWED_TARGETS_ENFORCER, timestamp: rv.TIMESTAMP_ENFORCER, value: rv.VALUE_ENFORCER };
        const lacking = Object.entries(enforcers).filter(([, v]) => !/^0x[0-9a-fA-F]{40}$/.test(v ?? '')).map(([k]) => k);
        if (lacking.length) throw new Error(`the estate's runtime settings lack ${lacking.join(', ')}`);
        const built = buildIssuanceStanding({ issuer, approver: approver as `0x${string}`, homeOrigin, issuerKeyId: estateIssuerKeyId(request.id, 'es256-vc-jose'), audience, chainId: TOWN.chain.id,
          delegationManager: enforcers.delegationManager as `0x${string}`, enforcers: enforcers as never });
        const wire = JSON.parse(JSON.stringify(built.standing, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) as Record<string, unknown>;
        parseIssuanceStanding(wire); // what the approver Worker will parse: refuse here, never there
        record = { ...record, standing: { wire, standingHash: built.standingHash, approver: built.pins.approver, validUntil: built.validUntil } };
        // Written BEFORE the send: an approval of a wire nobody kept could not be used or revoked by name.
        writeIssuanceRecord(record);
        approve = built.approve;
        console.log(`  new standing wire ${built.standingHash}: ${issuer} -> ${built.pins.approver}, until ${new Date(built.validUntil * 1000).toISOString()}`);
      } else {
        const { encodeFunctionData, parseAbi } = await import('viem');
        approve = { to: issuer, value: 0n, data: encodeFunctionData({ abi: parseAbi(['function approveDigest(bytes32 digest)']), functionName: 'approveDigest', args: [record.standing!.standingHash as `0x${string}`] }) };
      }
      const standingHash = record.standing!.standingHash as `0x${string}`;
      const expiry = `it runs until ${new Date(record.standing!.validUntil * 1000).toISOString()}`;
      const registry = rv.APPROVED_HASH_REGISTRY;
      const rpcUrl = custody().RPC_URL;
      if (DRY) {
        if (work.act === 'issue') would(`ONE operation on the town chain: ${issuer} calls itself, approveDigest(${standingHash}), data ${approve.data}, sponsored by the town's paymaster, signed by its custodian through the key vault`);
        else if (rpcUrl && TOWN.deployment && registry) {
          const seen = await (await import('../lib/standing-chain.mts')).standingOnChain({ rpcUrl, chainId: TOWN.chain.id, deployment: TOWN.deployment, registry: registry as `0x${string}`, agent: issuer, standingHash, approve, run: false, log: (l) => console.log(`  ${l}`) });
          would(seen.approved ? 'send nothing: the kept wire is approved' : `ONE operation on the town chain: ${issuer} calls itself, approveDigest(${standingHash})`);
        } else would(`read whether ${standingHash} is approved (this checkout has no custody file, so the chain was not read) and approve it if it is not`);
        return { state: 'done', detail: `dry run: nothing was written or sent; ${expiry}` };
      }
      if (!rpcUrl) throw new Error('the custody file lacks RPC_URL: re-run from chain-access');
      if (!/^0x[0-9a-fA-F]{40}$/.test(registry ?? '')) throw new Error('the estate\'s runtime settings lack APPROVED_HASH_REGISTRY');
      // The contracts are the town's own record. A town with no descriptor names its deployment, or the step stops.
      if (!TOWN.deployment && !process.env.DEPLOYMENT) throw new Error('this town publishes no descriptor: name its deployment in DEPLOYMENT');
      const deployment = TOWN.deployment ?? ((await import('@ap-home/deployments')).getDeployments(process.env.DEPLOYMENT as never) as unknown as Record<string, unknown>);
      const { standingOnChain } = await import('../lib/standing-chain.mts');
      const base = { rpcUrl, chainId: TOWN.chain.id, deployment, registry: registry as `0x${string}`, agent: issuer, standingHash, approve, log: (l: string) => console.log(`  ${l}`) };
      const seen = await standingOnChain({ ...base, run: false });
      if (!seen.approved) {
        const { estateVaultAccounts } = await import('../lib/vault-accounts.mts');
        const accounts = await estateVaultAccounts(rv, mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-runtime`));
        await standingOnChain({ ...base, ...accounts, run: true });
      }
      return { state: 'done', detail: `the standing wire ${standingHash} is approved by ${issuer}; ${expiry}${work.act === 'issue' ? '. Run issuance-workers and issuer-pins: both pin the new wire' : ''}` };
    },
  },
  'reserved-standing': {
    title: 'Approve the separate grant for Estate Member before deployment',
    run: async () => {
      const file = `estates/${request.id}.reserved-standing.json`;
      if (!existsSync(file)) return { state: 'done', detail: `${file} is absent: this estate issues Estate Member to deployed accounts only` };
      const operator = operatorPins(['issuance.evidence']);
      if (!operator?.issuance) return { state: 'waiting', detail: 'set ESTATE_ISSUER_PINS_FILE to the operator\'s pins' };
      // Validates the file against this estate's own settings. The caller's digest is not part of the grant.
      const { facts } = await issuanceFacts(operator, operator.issuance.issuerCallerSha256 ?? sha256Hex(custody()[ISSUANCE_CUSTODY.evidenceIssuer] ?? 'not-minted'));
      if (!facts.reserved) throw new Error('the reserved grant was not accepted');
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      const standingHash = facts.reserved.standing.standingHash as `0x${string}`, issuer = String(facts.issuer.agent).toLowerCase() as `0x${string}`;
      const { encodeFunctionData, parseAbi } = await import('viem');
      const approve = { to: issuer, value: 0n, data: encodeFunctionData({ abi: parseAbi(['function approveDigest(bytes32 digest)']), functionName: 'approveDigest', args: [standingHash] }) };
      if (DRY) { would(`ONE operation on the town chain unless it is approved: ${issuer} calls itself, approveDigest(${standingHash})`); return { state: 'done', detail: 'dry run: nothing was sent' }; }
      const rpcUrl = custody().RPC_URL, registry = rv.APPROVED_HASH_REGISTRY;
      if (!rpcUrl || !/^0x[0-9a-fA-F]{40}$/.test(registry ?? '')) throw new Error('RPC_URL or APPROVED_HASH_REGISTRY is missing');
      if (!TOWN.deployment && !process.env.DEPLOYMENT) throw new Error('this town publishes no descriptor: name its deployment in DEPLOYMENT');
      const deployment = TOWN.deployment ?? ((await import('@ap-home/deployments')).getDeployments(process.env.DEPLOYMENT as never) as unknown as Record<string, unknown>);
      const { standingOnChain } = await import('../lib/standing-chain.mts');
      const base = { rpcUrl, chainId: TOWN.chain.id, deployment, registry: registry as `0x${string}`, agent: issuer, standingHash, approve, log: (l: string) => console.log(`  ${l}`) };
      if (!(await standingOnChain({ ...base, run: false })).approved) {
        const { estateVaultAccounts } = await import('../lib/vault-accounts.mts');
        const accounts = await estateVaultAccounts(rv, mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-runtime`));
        await standingOnChain({ ...base, ...accounts, run: true });
      }
      return { state: 'done', detail: `the reserved grant ${standingHash} is approved by ${issuer}. Run issuance-workers and issuance-signer: they pin it` };
    },
  },
  'mailbox-challenge': {
    title: 'Install the mailbox challenge Worker and pin its receipt key',
    run: async () => {
      // A Home outside Cloudflare holds no service binding: it reaches the same private Worker through its own gateway.
      const viaGateway = !cloudHome;
      if (viaGateway && !existing) return { state: 'waiting', detail: 'this estate\'s Home is not a Cloudflare Worker, so it cannot bind the mailbox challenge' };
      // The Home is last and is rebuilt from the custody file by the `home` step. Said before anything is deployed:
      // a custody file without the Home's signing key cannot rebuild it, and `ESTATE_MAILBOX_HOME=staged` leaves the
      // Home to the operator (its live settings plus the printed change).
      const homeStaged = viaGateway || process.env.ESTATE_MAILBOX_HOME === 'staged';
      if (process.env.ESTATE_MAILBOX_HOME && !homeStaged) throw new Error('ESTATE_MAILBOX_HOME is `staged` or unset');
      if (!DRY && !homeStaged && (!localVars().BROKER_PRIVATE_JWK || !localVars().BROKER_KID))
        throw new Error('the custody file has no Home signing key, so this step cannot rebuild the Home: nothing was changed. Run it with the estate\'s full custody file, or with ESTATE_MAILBOX_HOME=staged and install the printed change on the Home yourself');
      const d = decl();
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      const operator = operatorPins(['mailbox']);
      const homeOrigin = `https://${d.homeHost}`;
      const emailFrom = operator?.mailbox?.emailFrom ?? rv.EMAIL_FROM ?? '';
      if (!operator?.mailbox?.emailFrom) console.log(`  the sender is the runtime's EMAIL_FROM (${emailFrom || 'not set'}); the operator's pins can name another (mailbox.emailFrom)`);
      let record = issuanceRecord();
      const file = issuanceWorkerFiles(request.id).mailbox, name = issuanceWorkerNames(request.id).mailbox;
      const audience = operator?.mailbox?.audience ?? record.mailbox?.audience ?? defaultMailboxAudience(request.id);
      if (record.mailbox && record.mailbox.audience !== audience) throw new Error('the operator\'s pins name another mailbox audience than the recorded one: every consumer pins the recorded one');
      // 1. The receipt key, once. Its private half and the commitment key go from this process to the Worker's secrets
      //    and nowhere else; the public half is recorded only after both are installed.
      let secrets: Record<string, string> = {};
      let publicKeyJwk = record.mailbox?.publicKeyJwk;
      if (!publicKeyJwk) {
        const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const pub = pair.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
        publicKeyJwk = { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y };
        secrets = { MAILBOX_COMMITMENT_KEY: randomBytes(32).toString('base64url'), MAILBOX_RECEIPT_PRIVATE_JWK: JSON.stringify(pair.privateKey.export({ format: 'jwk' })) };
        if (DRY) console.log('  STAND-IN: the receipt key below was made for this dry run and discarded; a real run makes the one that is kept');
      }
      writeOrShow(file, mailboxWorkerConfig({ estate: request.id, homeOrigin, emailFrom, brand: operator?.mailbox?.brand ?? d.brandName ?? d.name ?? request.id, audience, publicKeyJwk }));
      await deployPrivateWorker(file, secrets);
      if (!record.mailbox) { record = { ...record, mailbox: { publicKeyJwk, audience, signer: 'worker-key' } }; writeIssuanceRecord(record); }
      // 2. The receipt key's four pins on this estate's vault and runtime, and one deploy of each. The approver and
      //    the authority Workers take theirs from the record when issuance-workers writes their settings.
      const pins = mailboxReceiptVars(request.id, homeOrigin, record);
      const pinning: Array<() => Promise<unknown>> = [];
      for (const app of ['vault', 'runtime'] as const) {
        const have = wranglerVars(TOML_PATHS[app], request.id);
        const change = Object.entries(pins).filter(([k, v]) => have[k] !== v);
        if (!change.length) { console.log(`  ${names[app]}: already pins the receipt key`); continue; }
        if (DRY) would(`set ${change.map(([k]) => k).join(', ')} in ${TOML_PATHS[app]} [env.${request.id}.vars]: ${JSON.stringify(Object.fromEntries(change))}`);
        else for (const [k, v] of change) setVar(app, k, v);
        // The runtime's are declared extras: check:estate-shape holds the deployed values to the declaration.
        if (app === 'runtime') { if (DRY) would(`declare the four pins as extras in ${DECL}`); else { const now = decl(); writeDecl({ ...now, extras: { ...(now.extras ?? {}), ...pins } }); } }
        pinning.push(() => deployWorker(app));
      }
      // Both at once, and beside the Home's own deploy below (a dry run: here, in order). The mailbox Worker's deploy has run alone already.
      const pinned = together(pinning, { led: !DRY });
      pinned.catch(() => { /* reported where it is awaited */ });
      if (DRY) await pinned;
      try {
      if (!DRY && state.done.includes('deploy')) state.deployedDigest = deployedDigest();
      // 3. The Home: the binding in its generated config, the four pins among its settings, and a build. The `home`
      //    step does all three from the record.
      //    The switch is declared first, so the `home` step and the staged change both carry it.
      const emailSwitch = emailCredentialDeclared(decl().releaseBindings?.home?.vars as Record<string, string> | undefined);
      // A Home outside Cloudflare has no generated config to carry a release variable: its switch is among the printed settings.
      if (emailSwitch.changed && !viaGateway) {
        if (DRY) would(`declare the Home release variable ESTATE_EMAIL_CREDENTIAL = true in ${DECL}`);
        else { const now = decl(); writeDecl({ ...now, releaseBindings: { ...(now.releaseBindings ?? {}), home: { ...(now.releaseBindings?.home ?? {}), vars: emailSwitch.vars } } }); }
      }
      if (viaGateway) {
        const gateway = issuanceWorkerNames(request.id).mailboxGateway, gatewayFile = issuanceWorkerFiles(request.id).mailboxGateway;
        let token = DRY ? 'x'.repeat(43) : custody()[ISSUANCE_CUSTODY.mailboxGateway];
        if (!token) { token = randomBytes(32).toString('base64url'); keepInCustody(ISSUANCE_CUSTODY.mailboxGateway, token, 'the Home\'s token at its mailbox gateway'); }
        writeOrShow(gatewayFile, mailboxGatewayConfig(request.id, sha256Hex(token)));
        await deployPrivateWorker(gatewayFile, {});
        const { addVars } = mailboxHomeDelta(request.id, homeOrigin, record, emailSwitch.vars);
        console.log(`\n--- the Home's settings, for the operator to set where ${names.home} is hosted, then deploy it ---\n${JSON.stringify({ ...addVars, MAILBOX_CHALLENGE_URL: `https://${gateway}.${WORKERS_SUBDOMAIN}.workers.dev` }, null, 2)}\nand the secret MAILBOX_CHALLENGE_TOKEN from the custody file\n---`);
        return { state: 'done', detail: DRY ? 'dry run: nothing was written, made or deployed; the Home is the operator\'s to change' : `${name} and its gateway ${gateway} are deployed; the vault and the runtime pin its receipt key for audience ${audience}. The Home was NOT changed` };
      }
      if (homeStaged) {
        console.log(`\n--- the Home's change, for the operator to upload onto ${names.home}'s live settings ---\n${JSON.stringify(mailboxHomeDelta(request.id, homeOrigin, record, emailSwitch.vars), null, 2)}\n---`);
        if (DRY) return { state: 'done', detail: 'dry run: nothing was written, made or deployed; the Home is the operator\'s to change' };
        return { state: 'done', detail: `${name} is deployed; the vault and the runtime pin its receipt key for audience ${audience}. The Home was NOT changed: it has no MAILBOX_CHALLENGE binding until the operator uploads the printed change` };
      }
      if (DRY) { would(`rebuild and deploy the Home ${names.home} with the service binding MAILBOX_CHALLENGE -> ${name} and ${Object.keys(pins).join(', ')}`); return { state: 'done', detail: 'dry run: nothing was written, made or deployed' }; }
      await steps.home!.run();
      return { state: 'done', detail: `${name} is deployed; the vault, the runtime and the Home pin its receipt key for audience ${audience}` };
      } finally { await pinned; }
    },
  },
  'issuance-workers': {
    title: 'Install the approver Worker and the authority Worker, and bind the runtime to the authority',
    run: async () => {
      const d = decl();
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      const operator = operatorPins(['issuance.vpcServiceId', 'issuance.evidence', 'issuance.actor', 'issuance.issuerCallerSha256', 'accreditation', 'rootDigest', 'townFinalityService', 'accreditationService', 'townEpoch']);
      if (!operator?.issuance) return { state: 'waiting', detail: 'set ESTATE_ISSUER_PINS_FILE to the operator\'s pins with an issuance block (the estate station\'s VPC service id, the listener\'s issuance evidence issuer and audience)' };
      if (operator.approverSha256) return { state: 'waiting', detail: 'the operator\'s pins name approverSha256: the approver Worker of this estate is installed by another ceremony. Remove that pin and run issuer-host again to let the build install it' };
      const townEpoch = TOWN.descriptor?.epoch ?? operator.townEpoch;
      if (!townEpoch) throw new Error('no town epoch: a descriptor town carries it, any other town\'s operator pins it (townEpoch)');
      // 1. The callers' window and the tokens. The runtime's issuer token is minted here unless the runtime already
      //    holds a CREDENTIAL_EVIDENCE for another authority, whose issuer token's digest the operator then pins.
      let record = issuanceRecord();
      const windowed = callerWindow(record);
      if (windowed !== record) { record = windowed; console.log(`  callers are valid until ${new Date(record.callers!.expiresAt * 1000).toISOString()}: after this step, run issuer-pins and replace the station's callers.json entry`); writeIssuanceRecord(record); }
      const mine = [ISSUANCE_CUSTODY.approver, ISSUANCE_CUSTODY.station, ISSUANCE_CUSTODY.host, ...(operator.issuance.issuerCallerSha256 ? [] : [ISSUANCE_CUSTODY.evidenceIssuer])];
      if (!DRY && !custody()[ISSUANCE_CUSTODY.host]) return { state: 'waiting', detail: 'the approver\'s token for the issuer host is not in the custody file: run issuer-host first (with no approverSha256 in the operator\'s pins)' };
      if (!DRY && !custody()[ISSUANCE_CUSTODY.approverKms]) return { state: 'waiting', detail: 'key A\'s caller token is not in the custody file: run issuance-approver first' };
      const ownsEvidence = !operator.issuance.issuerCallerSha256;
      if (ownsEvidence && !custody()[ISSUANCE_CUSTODY.evidenceIssuer]) {
        const listed = DRY ? '[]' : wrangler(['secret', 'list', '--env', request.id, '-c', TOML_PATHS.runtime], { secret: true });
        if (DRY) would(`read the names of ${names.runtime}'s secrets: a CREDENTIAL_EVIDENCE already there is never overwritten`);
        if (/"name"\s*:\s*"CREDENTIAL_EVIDENCE"/.test(listed)) return { state: 'waiting', detail: `${names.runtime} already holds a CREDENTIAL_EVIDENCE this build did not write. Either pin the SHA-256 of its issuer token in the operator's pins (issuance.issuerCallerSha256), or delete that secret and run this step again` };
      }
      const tokens = custodyTokens(mine, 'the estate\'s issuance chain: runtime -> authority -> approver -> issuer host, authority -> station');
      const issuerCallerSha256 = operator.issuance.issuerCallerSha256 ?? sha256Hex(tokens[ISSUANCE_CUSTODY.evidenceIssuer]!);
      // 2. The two settings files, from the templates.
      const { facts, standIns } = await issuanceFacts(operator, issuerCallerSha256);
      if (standIns.length) console.log(`  STAND-INS in the settings below: ${standIns.join('; ')}`);
      const files = issuanceWorkerFiles(request.id);
      const configs = issuanceWorkerConfigs({
        ...facts, record: { ...facts.record, callers: record.callers ?? facts.record.callers },
        issuer: DRY && facts.issuer?.statusMode !== 'vault' ? { ...facts.issuer, statusMode: 'vault' } : facts.issuer,
        templates: { approver: readFileSync('apps/agent-runtime/wrangler.estate-approver.toml', 'utf8'), authority: readFileSync('apps/agent-runtime/wrangler.estate-authority.toml', 'utf8') },
        vault: names.vault, runtime: names.runtime, townFinalityService: operator.townFinalityService, accreditationService: operator.accreditationService,
        accreditation: { uid: operator.accreditation.uid, chainId: operator.accreditation.chainId, rootDigest: operator.rootDigest },
        universalSignatureValidator: rv.UNIVERSAL_SIGNATURE_VALIDATOR ?? '', townEpoch,
        akcs: { baseUrl: rv.AKCS_BASE_URL ?? '', tenantId: rv.AKCS_TENANT_ID ?? '', ...(rv.AKCS_ACCEPTED_PROTECTION_LEVELS ? { protectionLevels: rv.AKCS_ACCEPTED_PROTECTION_LEVELS } : {}) },
        approverCallerSha256: sha256Hex(tokens[ISSUANCE_CUSTODY.approver]!), publicFetch: !!TOWN.deployment,
        // One arrangement, by the estate's record: the signer Worker's service binding, or the station's VPC service.
        ...(record.signing === 'direct' ? { signerService: signerNames(request.id).worker } : operator.issuance.vpcServiceId ? { vpcServiceId: operator.issuance.vpcServiceId } : {}),
      });
      writeWorkerSettings(files.approver, configs.approver);
      writeWorkerSettings(files.authority, configs.authority);
      // 3. Each Worker with a chain reader of its own, never the runtime's. The approver first: the authority binds it.
      const all = { ...custody(), ...tokens, [ISSUANCE_CUSTODY.approverRpc]: readerAddress(configs.names.approver, ISSUANCE_CUSTODY.approverRpc), [ISSUANCE_CUSTODY.authorityRpc]: readerAddress(configs.names.authority, ISSUANCE_CUSTODY.authorityRpc) };
      const secretsOf = (list: readonly (readonly [string, string])[]) => Object.fromEntries(list.map(([secret, kept]) => [secret, (all as Record<string, string | undefined>)[kept] ?? (DRY ? 'dry' : '')]));
      for (const [worker, list] of Object.entries(configs.secrets) as ['approver' | 'authority', readonly (readonly [string, string])[]][]) {
        const values = secretsOf(list);
        const absent = Object.entries(values).filter(([, v]) => !v).map(([k]) => k);
        if (absent.length) throw new Error(`${configs.names[worker]}: the custody file has no value for ${absent.join(', ')}`);
        await deployPrivateWorker(files[worker], values);
      }
      // 4. The runtime: its binding to the authority, its caller entry for it, one deploy.
      const staged = stageServiceBinding(readFileSync(TOML_PATHS.runtime, 'utf8'), request.id, configs.runtimeBinding.binding, configs.runtimeBinding.service);
      if (staged !== readFileSync(TOML_PATHS.runtime, 'utf8')) { if (DRY) would(`add [[env.${request.id}.services]] ${configs.runtimeBinding.binding} -> ${configs.runtimeBinding.service} to ${TOML_PATHS.runtime}`); else writeFileSync(TOML_PATHS.runtime, staged); }
      if (ownsEvidence) {
        const { ESTATE_AUTHORITY_ORIGIN } = await import('../../apps/agent-runtime/src/evidence/client.ts');
        putSecret('runtime', 'CREDENTIAL_EVIDENCE', JSON.stringify({ url: ESTATE_AUTHORITY_ORIGIN, issuer: tokens[ISSUANCE_CUSTODY.evidenceIssuer] }));
      }
      await deployWorker('runtime');
      if (!DRY && state.done.includes('deploy')) state.deployedDigest = deployedDigest();
      if (!DRY) state.operatorNotes = [...state.operatorNotes.filter((n) => !n.startsWith('Estate issuance:')), 'Estate issuance: the approver and authority Workers are installed. Run `--only issuer-pins` and install what it prints on the operator\'s host (authority.json, callers.json), then `--check` and restart the estate station\'s authority.'];
      return { state: 'done', detail: `${configs.names.approver} and ${configs.names.authority} are ${DRY ? 'planned' : 'deployed'}; ${names.runtime} asks ${configs.names.authority} for every estate credential` };
    },
  },
  'types-export': {
    title: 'Print the accreditation ceremony\'s types.json',
    run: async () => {
      const types = typesExport(await credentialTypeRows(`https://${decl().homeHost}`));
      const text = `${JSON.stringify(types, null, 2)}\n`;
      const out = arg('out');
      if (out) writeFileSync(out, text);
      console.log(`\n--- types.json${out ? ` (written to ${out})` : ''} ---\n${text.trimEnd()}\n---`);
      return { state: 'done', detail: `${types.length} credential types for https://${decl().homeHost}` };
    },
  },
  'issuer-pins': {
    title: 'Print the operator host\'s authority.json and publication.json blocks',
    run: async () => {
      const d = decl();
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      const operator = operatorPins([]);
      if (!operator?.issuance) return { state: 'waiting', detail: 'set ESTATE_ISSUER_PINS_FILE to the operator\'s pins with an issuance block' };
      if (issuanceRecord().signing === 'direct') return { state: 'done', detail: 'the estate is on the direct arrangement: the operator\'s host holds nothing for it, and there is nothing to print' };
      const have = custody();
      const digest = (kept: string) => (have[kept] ? sha256Hex(have[kept]!) : undefined);
      const missing = [ISSUANCE_CUSTODY.station, 'ESTATE_PUBLICATION_TOKEN', ...(operator.issuance.issuerCallerSha256 ? [] : [ISSUANCE_CUSTODY.evidenceIssuer])].filter((n) => !have[n]);
      // Reading only: with no custody file, or before a step has minted a token, its digest is a named hole.
      const stand = (kept: string) => digest(kept) ?? sha256Hex(`not-minted:${kept}`);
      const kept = issuanceRecord();
      if (!DRY && (!kept.approver || !kept.standing || !kept.callers)) return { state: 'waiting', detail: 'key A, the standing wire or the callers\' window is not recorded: run issuance-approver, issuance-standing and issuance-workers first (or read the plan with --dry-run)' };
      const { facts, standIns } = await issuanceFacts(operator, operator.issuance.issuerCallerSha256 ?? stand(ISSUANCE_CUSTODY.evidenceIssuer));
      const townEpoch = TOWN.descriptor?.epoch ?? operator.townEpoch;
      const authority = stationAuthorityOf(facts, { issuance: operator.issuance, ...(operator.townFinalityUrl ? { townFinalityUrl: operator.townFinalityUrl } : {}), ...(townEpoch ? { townEpoch } : {}) }, digest(ISSUANCE_CUSTODY.station));
      const plan = issuerHostPlan({
        estate: request.id, estateName: d.name ?? request.name ?? request.id, homeOrigin: facts.homeOrigin, chainId: TOWN.chain.id,
        ...(TOWN.descriptor ? { descriptorEpoch: TOWN.descriptor.epoch } : {}),
        resolver: rv.PROFILE_RESOLVER ?? '', entryPoint: rv.ENTRY_POINT ?? '', issuer: facts.issuer as never, operator,
        tokens: { callerSha256: stand('ESTATE_MEMBERSHIP_ISSUER_TOKEN'), operatorSha256: stand('ESTATE_ISSUER_OPERATOR_TOKEN'), senderSha256: stand('ISSUER_SENDER_TOKEN'), publicationSha256: stand('ESTATE_PUBLICATION_TOKEN'),
          ...(operator.approverSha256 ? {} : { approverSha256: stand(ISSUANCE_CUSTODY.host) }) },
        vault: names.vault, runtime: names.runtime,
      });
      const publicationCaller = have.ESTATE_PUBLICATION_TOKEN && facts.record.callers ? { ...plan.station.publicationCaller, ...stationCallerWindow(facts.record.callers) } : '<run issuer-host: it mints the vault\'s token for the publication process>';
      const out = {
        estate: request.id,
        'authority.json': { file: authority.file, ...authority.authority },
        'callers.json entry': authority.caller,
        'publication.json': { file: '/etc/ap-estate-publication/publication.json', baseUrl: operator.issuance.baseUrl ?? '<the isolated listener, as the station names it>', pins: plan.station.publication.pins, keys: plan.station.publication.keys,
          managed: '<the publication process\'s managed evidence key>', workload: '<the host\'s workload configuration>', chain: { finalityUrl: operator.townFinalityUrl ?? '<the town\'s finality reader, an https origin>' } },
        'publication-callers.json entry': publicationCaller,
      };
      console.log(`\n--- the operator host's configuration for ${request.id} ---\n${JSON.stringify(out, null, 2)}\n---`);
      const holes = [...authority.placeholders, 'publication.json: managed, workload', ...(operator.issuance.baseUrl ? [] : ['publication.json: baseUrl']), ...(operator.townFinalityUrl ? [] : ['publication.json: chain.finalityUrl'])];
      console.log(`  the operator's own to fill (in angle brackets above): ${holes.join('; ')}`);
      if (operator.placeholders?.length) console.log(`  STAND-INS carried from the operator's pins: ${operator.placeholders.join(', ')}`);
      if (standIns.length) console.log(`  STAND-INS computed by this dry run: ${standIns.join('; ')}`);
      if (missing.length) console.log(`  not minted yet, so no digest is printed for: ${missing.join(', ')}`);
      return { state: 'done', detail: 'printed; nothing was changed' };
    },
  },
  // ── the direct arrangement (estate-direct-signing.mts) ─────────────────────────────────────────────────────
  'release-signer': {
    title: 'Record the key service\'s release signer and write what its operator installs (once per key service)',
    run: async () => {
      const operator = operatorPins(['issuance.evidence', 'publication.evidence', 'direct']);
      if (!operator?.direct || !operator.issuance) return { state: 'waiting', detail: 'set ESTATE_ISSUER_PINS_FILE to the operator\'s pins with a direct block (the tenant at the shared key service; the release signer\'s network service and two managed keys) and an issuance block' };
      const named = releaseNamedBy(operator);
      let record: ReleaseSignerRecord;
      if (existsSync(RELEASE_RECORD_FILE)) {
        record = parseReleaseRecord(readFileSync(RELEASE_RECORD_FILE, 'utf8'));
        if (!sameReleaseSigner(record, ...named))
          throw new Error(`${RELEASE_RECORD_FILE} is for another release signer, other authorities or other keys than the operator's pins name. The record, the process's configuration and the key service's configuration are one decision: change none of them here`);
      } else {
        record = newReleaseRecord(...named);
        writeOrShow(RELEASE_RECORD_FILE, `${JSON.stringify(record, null, 2)}\n`);
      }
      releaseInstall(record);
      return { state: 'done', detail: `the release signer's record holds ${record.estates.length} estate row(s). Nothing was installed: its process is the operator's, and the key service accepts its keys only for the tenants its operator lists` };
    },
  },
  'publication-keys': {
    title: 'Make the estate\'s revision key at the shared key service and write the three status keys into the operator\'s pins',
    run: async () => {
      const d = decl();
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      const pinsFile = process.env.ESTATE_ISSUER_PINS_FILE;
      // `publication.keys` is what this step writes, so a stand-in there is expected; nothing else is read as real.
      const operator = pinsFile ? parseOperatorIssuerPins(readFileSync(pinsFile, 'utf8')) : null;
      if (!operator?.direct || !pinsFile) return { state: 'waiting', detail: 'set ESTATE_ISSUER_PINS_FILE to the operator\'s pins with a direct block (the tenant at the shared key service)' };
      const { estateIssuerKeyId } = await import('../../apps/shared/src/estate-issuer-names.ts');
      const facets = [estateIssuerKeyId(request.id, 'es256-vc-jose'), estateIssuerKeyId(request.id, 'es256-sd-jwt')] as const;
      const publicationKeyId = `issuer-publication:${facets[0].split(':').at(-1)}`;
      const shape = { estate: request.id, tenantId: operator.direct.tenantId, facets, publicationKeyId };
      const commands = publicationKeyCommands(TOWN.kms, shape);
      const declared = (suite: string) => (d.issuer?.facets as { suite: string; akcsKeyId: string; document: { facet: { publicKeyJwk?: { x: string; y: string } } } }[] | undefined)?.find((x) => x.suite === suite);
      const jose = declared('es256-vc-jose'), sdJwt = declared('es256-sd-jwt');
      if (DRY) {
        would(`read the key service's status for the tenant ${shape.tenantId}: the two issuing keys must be there under ${facets.join(', ')}, and be the keys the declared facets are over`);
        would(`make the revision key ${publicationKeyName(request.id)} (P-256, purpose ${publicationKeyId}) in ${shape.tenantId}, if absent, with the temporary way out open for the unseal`);
        would(`bind the caller ${signerNames(request.id).callers.revision} for ES256_STATUS_REVISION_SHA256 over that purpose, if absent, mint its token into the custody file (never printed), and read the key's public half with it`);
        would(`write publication.keys into ${pinsFile} and take it out of the pins' stand-ins`);
        return { state: 'done', detail: 'planned: the revision key, its caller, and the three status keys in the operator\'s pins' };
      }
      if (!jose?.document.facet.publicKeyJwk || !sdJwt?.document.facet.publicKeyJwk) return { state: 'waiting', detail: 'the issuer is not declared yet: run the issuer step first (it makes and anchors the two issuing keys)' };
      // With the control plane the reads and the key come from the running service in under a second each; without
      // it, one run-command per read and the temporary way out for the key (minutes).
      const control = controlOf();
      const read = () => publicationKeyWork(control ? controlPublicationState(control, shape.tenantId, [...facets, publicationKeyId]) : parsePublicationKeyState(cvm(commands.status)), { ...shape, declared: { jose: jose.akcsKeyId, sdJwt: sdJwt.akcsKeyId } });
      let keys = read();
      if (!keys.revision) {
        if (control) controlEnsure(control, shape.tenantId, { keys: [{ name: publicationKeyName(request.id), algorithm: 'P256', purpose: publicationKeyId }] });
        else withEgress(az, cvm, TOWN.kms, request.id, () => cvm(commands.create), ['issuer-publication']);
        keys = read();
        if (!keys.revision) throw new Error(`the key service did not create ${publicationKeyName(request.id)}`);
      }
      // The revision caller is the one issuance-signer plans (same subject, purpose and signing purpose); it reads the public half.
      const callerPlan = signerCallerPlan({ estate: request.id, tenantId: shape.tenantId, facets, publicationKeyId });
      const revisionCaller = callerPlan.find((c) => c.role === 'revision')!;
      const callerCommands = signerCallerCommands(TOWN.kms, callerPlan, [keys.jose, keys.sdJwt, keys.revision]);
      const callers = () => signerCallerWork(control ? controlSignerState(control, callerPlan.map((c) => c.tenant), [keys.jose, keys.sdJwt, keys.revision!]) : parseSignerKmsState(cvm(callerCommands.status)), callerPlan, { jose: keys.jose, sdJwt: keys.sdJwt, revision: keys.revision! }, { facets, publicationKeyId });
      if (callers().absent.includes('revision')) { if (control) controlEnsure(control, revisionCaller.tenant, { callers: [signerCallerSpec(revisionCaller)] }); else cvm(callerCommands.bind.revision!); if (callers().absent.includes('revision')) throw new Error('the key service did not bind the revision caller'); }
      if (!custody()[DIRECT_CUSTODY.revision]) keepInCustody(DIRECT_CUSTODY.revision, mintToken(cvm, TOWN.kms, request.id, revisionCaller.subject), 'the signer Worker\'s caller at the key service: ES256_STATUS_REVISION_SHA256 only');
      const { issuerPublicJwks } = await import('../lib/vault-accounts.mts');
      const { revision } = await issuerPublicJwks({ ...rv, AKCS_TENANT_ID: shape.tenantId }, custody()[DIRECT_CUSTODY.revision]!, { revision: keys.revision });
      const point = (f: NonNullable<typeof jose>) => ({ kty: 'EC' as const, crv: 'P-256' as const, x: f.document.facet.publicKeyJwk!.x, y: f.document.facet.publicKeyJwk!.y });
      const next = withPublicationKeys(readFileSync(pinsFile, 'utf8'), {
        'es256-vc-jose': { akcsKeyId: keys.jose, publicKeyJwk: point(jose) }, 'es256-sd-jwt': { akcsKeyId: keys.sdJwt, publicKeyJwk: point(sdJwt) }, revision: { akcsKeyId: keys.revision, publicKeyJwk: revision } });
      parseOperatorIssuerPins(next);
      if (next !== readFileSync(pinsFile, 'utf8')) writeFileSync(pinsFile, next);
      return { state: 'done', detail: `the estate's three status keys are in ${shape.tenantId} and in the operator's pins (publication.keys); the revision key is ${keys.revision}` };
    },
  },
  'issuance-signer': {
    title: 'Install the estate\'s signer Worker and its callers at the shared key service (nothing is moved)',
    run: async () => {
      const d = decl();
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      const operator = operatorPins(['issuance.evidence', 'publication.evidence', 'publication.keys', 'direct', 'townFinalityService', 'townEpoch', 'predicate']);
      if (!operator?.direct || !operator.issuance) return { state: 'waiting', detail: 'set ESTATE_ISSUER_PINS_FILE to the operator\'s pins with a direct block and an issuance block' };
      const townEpoch = TOWN.descriptor?.epoch ?? operator.townEpoch;
      if (!townEpoch) throw new Error('no town epoch: a descriptor town carries it, any other town\'s operator pins it (townEpoch)');
      const n = signerNames(request.id);
      let release: ReleaseSignerRecord;
      if (existsSync(RELEASE_RECORD_FILE)) release = parseReleaseRecord(readFileSync(RELEASE_RECORD_FILE, 'utf8'));
      else if (!DRY) return { state: 'waiting', detail: `${RELEASE_RECORD_FILE} is not here: run release-signer first` };
      else {
        release = newReleaseRecord(...releaseNamedBy(operator));
        console.log(`  ${RELEASE_RECORD_FILE} is not here: the record below is what release-signer would write from the operator's pins (run it first)`);
      }
      if (!sameReleaseSigner(release, ...releaseNamedBy(operator))) throw new Error(`${RELEASE_RECORD_FILE} is for another release signer than the operator's pins name`);
      let record = issuanceRecord();
      if (!DRY && (!record.approver || !record.standing)) return { state: 'waiting', detail: 'key A or the standing wire is not recorded: run issuance-approver and issuance-standing first' };
      const windowed = callerWindow(record);
      if (windowed !== record) { record = windowed; writeIssuanceRecord(record); }
      // 1. The tokens that ask the signer are the ones that ask the station: each party pins the digest, so a move
      //    in either direction changes no secret. The signer's own token for the release signer is new.
      const tokens = custodyTokens([ISSUANCE_CUSTODY.station, 'ESTATE_PUBLICATION_TOKEN', DIRECT_CUSTODY.release], 'the estate\'s signer Worker: who asks it (authority Worker, vault) and its token for the release signer');
      const { facts, standIns } = await issuanceFacts(operator, operator.issuance.issuerCallerSha256 ?? sha256Hex(custody()[ISSUANCE_CUSTODY.evidenceIssuer] ?? `not-minted:${ISSUANCE_CUSTODY.evidenceIssuer}`));
      if (standIns.length) console.log(`  STAND-INS in the settings below: ${standIns.join('; ')}`);
      const stand = (keptName: string) => sha256Hex(custody()[keptName] ?? `not-minted:${keptName}`);
      const plan = issuerHostPlan({
        estate: request.id, estateName: d.name ?? request.name ?? request.id, homeOrigin: facts.homeOrigin, chainId: TOWN.chain.id,
        ...(TOWN.descriptor ? { descriptorEpoch: TOWN.descriptor.epoch } : {}),
        resolver: rv.PROFILE_RESOLVER ?? '', entryPoint: rv.ENTRY_POINT ?? '', issuer: facts.issuer as never, operator,
        tokens: { callerSha256: stand('ESTATE_MEMBERSHIP_ISSUER_TOKEN'), operatorSha256: stand('ESTATE_ISSUER_OPERATOR_TOKEN'), senderSha256: stand('ISSUER_SENDER_TOKEN'), publicationSha256: sha256Hex(tokens.ESTATE_PUBLICATION_TOKEN!),
          ...(operator.approverSha256 ? {} : { approverSha256: stand(ISSUANCE_CUSTODY.host) }) },
        vault: names.vault, runtime: names.runtime, signerService: n.worker,
      });
      const acc = operator.direct.accreditors;
      const signerFacts = {
        estate: request.id, kmsBaseUrl: rv.AKCS_BASE_URL ?? '', tenantId: operator.direct.tenantId,
        authorityPins: stationAuthorityOf({ ...facts, record: { ...facts.record, callers: record.callers ?? facts.record.callers } }, { issuance: operator.issuance }, undefined).authority.pins as never,
        publication: plan.station.publication as never, release, callers: (record.callers ?? facts.record.callers)!,
        issueCallerSha256: sha256Hex(tokens[ISSUANCE_CUSTODY.station]!), publicationCallerSha256: sha256Hex(tokens.ESTATE_PUBLICATION_TOKEN!),
        ...(acc ? { accreditors: { tenant: acc.tenant, maxPerHour: acc.maxPerHour, entries: acc.entries, callerSha256: acc.callerSha256 } } : {}),
      };
      const config = signerConfigOf(signerFacts);
      // What the Worker will parse: refuse here, never there. (A dry run with stand-ins has no real wire to parse.)
      if (!standIns.length) (await import('../../apps/agent-runtime/src/evidence/estate-signer.ts')).estateSignerConfig(JSON.stringify(config));
      // 2. The callers at the shared key service: each for one signing purpose and this estate's key purposes.
      const pins = plan.station.publication.pins;
      const keyIds = { jose: operator.publication.keys['es256-vc-jose'].akcsKeyId, sdJwt: operator.publication.keys['es256-sd-jwt'].akcsKeyId, revision: operator.publication.keys.revision.akcsKeyId };
      const shape = { facets: pins.lists as unknown as readonly [string, string], publicationKeyId: pins.publicationKeyId };
      const callerPlan = signerCallerPlan({ estate: request.id, tenantId: operator.direct.tenantId, ...shape, ...(acc ? { accreditors: { tenant: acc.tenant, purposes: acc.purposes } } : {}) });
      const commands = signerCallerCommands(TOWN.kms, callerPlan, Object.values(keyIds));
      if (DRY) {
        would(`read the key service's status for the tenant ${operator.direct.tenantId}: the three status keys must be there under ${[...shape.facets, shape.publicationKeyId].join(', ')}`);
        for (const c of callerPlan) would(`bind the caller ${c.subject} in ${c.tenant}, if absent: ${c.signing} over ${c.purposes.join(', ')}${c.evidence ? ', evidence required' : ''}; then mint its token into the custody file (never printed)`);
      } else {
        // The control plane reads the state and binds every caller it can state. A caller the key service must
        // demand issuance evidence of (`issue`) is bound on the node: the control plane's request has no such field.
        const control = controlOf();
        const read = () => signerCallerWork(control ? controlSignerState(control, callerPlan.map((c) => c.tenant), Object.values(keyIds)) : parseSignerKmsState(cvm(commands.status)), callerPlan, keyIds, shape);
        const work = read();
        for (const role of work.absent) {
          const c = callerPlan.find((x) => x.role === role)!;
          // The control plane binds every caller, the one that must show issuance evidence included (faithkms
          // ADR-0016). A key service older than that refuses the evidence field: that caller is then bound on the node.
          let bound = false;
          if (control) try { controlEnsure(control, c.tenant, { callers: [signerCallerSpec(c)] }); bound = true; } catch (e) { if (!c.evidence) throw e; console.log(`  ${c.subject}: the control plane did not bind it (${(e as Error).message.slice(0, 120)}); binding on the node`); }
          if (!bound) cvm(commands.bind[role]);
          // Read back, never assumed: a caller that must show evidence is bound that way or the step stops.
          if (bound && c.evidence && !controlSignerState(control!, [c.tenant], []).callers.some((x) => x.tenant === c.tenant && x.subject === c.subject && x.evidence === true))
            throw new Error(`the caller ${c.subject} is bound without the evidence requirement`);
        }
        if (work.absent.length && read().absent.length) throw new Error('the key service did not bind the signer\'s callers');
        // Each caller's token is minted in the caller's own tenant: the accreditor caller lives in the accreditors'
        // tenant, not the estate's, and the control plane mints per tenant (the node's mint command never asked).
        for (const c of callerPlan) if (!custody()[DIRECT_CUSTODY[c.role]]) keepInCustody(DIRECT_CUSTODY[c.role], mintToken(cvm, TOWN.kms, c.tenant, c.subject), `the signer Worker's caller at the key service: ${c.signing} only`);
      }
      // 3. The estate's row for the release signer. The operator installs the file and reloads the process: no deploy here.
      const { estateCredentialRowsAt } = await import('../../apps/agent-runtime/src/estate-credential-types.ts');
      const row = releaseRowOf(signerFacts, sha256Hex(tokens[DIRECT_CUSTODY.release]!), estateCredentialRowsAt(facts.homeOrigin).map((r) => r.signedType));
      const nextRelease = withReleaseRow(release, row);
      if (JSON.stringify(nextRelease) !== JSON.stringify(release) || DRY) {
        writeOrShow(RELEASE_RECORD_FILE, `${JSON.stringify(nextRelease, null, 2)}\n`);
      }
      releaseInstall(nextRelease);
      // 4. The signer Worker, with a chain reader of its own.
      writeWorkerSettings(n.file, signerWorkerConfig({ estate: request.id, template: readFileSync('apps/agent-runtime/wrangler.estate-signer.toml', 'utf8'), config, townFinalityService: operator.townFinalityService, releaseVpcServiceId: nextRelease.vpcServiceId, townEpoch, publicFetch: !!TOWN.deployment,
        ...(record.accountEmail ? { accountEmailRuntime: names.runtime } : {}) }));
      const all = { ...custody(), ...tokens, [DIRECT_CUSTODY.rpc]: readerAddress(n.worker, DIRECT_CUSTODY.rpc) } as Record<string, string | undefined>;
      const list = [...SIGNER_SECRETS, ...(acc ? [['AKCS_ACCREDITOR_TOKEN', DIRECT_CUSTODY.accreditor] as const] : [])];
      const values = Object.fromEntries(list.map(([secret, keptName]) => [secret, all[keptName] ?? (DRY ? 'dry' : '')]));
      const absent = Object.entries(values).filter(([, v]) => !v).map(([name]) => name);
      if (absent.length) throw new Error(`${n.worker}: the custody file has no value for ${absent.join(', ')}`);
      await deployPrivateWorker(n.file, values);
      const signer = { worker: n.worker, tenantId: operator.direct.tenantId, callers: Object.fromEntries(callerPlan.map((c) => [c.role, c.subject])), release: nextRelease.vpcServiceId };
      if (JSON.stringify(record.signer) !== JSON.stringify(signer)) writeIssuanceRecord({ ...record, signer });
      return { state: 'done', detail: `${n.worker} is ${DRY ? 'planned' : 'deployed'}; nothing asks it yet. The release signer answers it once the operator has installed the row (and, for a tenant new to the release keys, the key service's tenant list). Then move the estate with --only signing-route --to direct` };
    },
  },
  'signing-route': {
    title: 'Move the estate between the station and its signer Worker (--to direct | --to station)',
    run: async () => {
      const to = arg('to');
      if (to !== 'direct' && to !== 'station') return { state: 'waiting', detail: 'say where: --to direct (the estate\'s signer Worker) or --to station (the estate station on the operator\'s host)' };
      const operator = operatorPins(to === 'station' ? ['publication.vpcServiceId', 'issuance.vpcServiceId'] : ['direct']);
      if (!operator?.issuance) return { state: 'waiting', detail: 'set ESTATE_ISSUER_PINS_FILE to the operator\'s pins' };
      const record = issuanceRecord();
      if (argv.includes('--initial')) {
        if (to !== 'direct') throw Error('--initial requires --to direct');
        const issuer = decl().issuer;
        if (!issuer || issuer.statusMode !== 'vault' || issuer.chainId !== TOWN.chain.id) throw Error('declare the vault issuer on this town first');
        const files = issuanceWorkerFiles(request.id);
        const next = initialDirectRecord(record, {
          operator, release: parseReleaseRecord(readFileSync(RELEASE_RECORD_FILE, 'utf8')),
          issuer: issuer.agent.toLowerCase(), chainId: TOWN.chain.id, now: Math.floor(Date.now() / 1000),
          hostConfigured: issuerHostConfigured(readFileSync(TOML_PATHS.vault, 'utf8'), request.id),
          authorityConfigured: existsSync(files.authority) || existsSync(files.approver),
        });
        if (record.signing !== next.signing) writeIssuanceRecord(next);
        return { state: 'done', detail: 'initial direct route selected. No Worker deployed. Continue with issuer-host and issuance-workers.' };
      }
      const next = routedRecord(record, to);
      const n = signerNames(request.id);
      const stationIds = { publication: operator.publication.vpcServiceId, issuance: operator.issuance.vpcServiceId };
      if (to === 'station' && (!stationIds.publication || !stationIds.issuance)) return { state: 'waiting', detail: 'the operator\'s pins name no VPC service for this estate: it has no station to go back to' };
      const files = issuanceWorkerFiles(request.id);
      if (!existsSync(files.authority)) return { state: 'waiting', detail: `${files.authority} is not here: run issuance-workers first` };
      const vaultToml = readFileSync(TOML_PATHS.vault, 'utf8'), authorityToml = readFileSync(files.authority, 'utf8');
      const movedVault = routeIssuerPublication(vaultToml, request.id, to === 'direct' ? { direct: n.worker } : { station: stationIds.publication! });
      const movedAuthority = routeAuthorityConfig(authorityToml, to === 'direct' ? { direct: n.worker } : { station: stationIds.issuance! });
      if (movedVault === vaultToml && movedAuthority === authorityToml && JSON.stringify(next) === JSON.stringify(record) && !argv.includes('--redeploy'))
        return { state: 'done', detail: `the estate's settings are already on ${to === 'direct' ? 'its signer Worker' : 'the station'}; nothing was deployed (--redeploy deploys them again)` };
      // The record first: every step that stages a binding reads it, so none can stage the other arrangement.
      if (JSON.stringify(next) !== JSON.stringify(record)) writeIssuanceRecord(next);
      if (movedVault !== vaultToml) { if (DRY) would(`replace this estate's ESTATE_PUBLICATION binding and ESTATE_SIGNING in ${TOML_PATHS.vault}`); else writeFileSync(TOML_PATHS.vault, movedVault); }
      if (movedAuthority !== authorityToml) { if (DRY) would(`replace the issuing-signature binding and BROKER_STATION in ${files.authority}`); else writeFileSync(files.authority, movedAuthority); }
      // Two deploys. Each Worker is on one arrangement at every moment; between the two, issuing and publishing are
      // on different ones, and both are installed.
      await together([() => wranglerAsync(['deploy', '-c', basename(files.authority)], { cwd: dirname(files.authority) }), () => deployWorker('vault')]);
      if (!DRY) state.operatorNotes = [...state.operatorNotes.filter((x) => !x.startsWith('Estate signing:')), `Estate signing: ${request.id} is on ${to === 'direct' ? `its signer Worker ${n.worker}` : 'the estate station on the operator\'s host'}.`];
      return { state: 'done', detail: `${names.vault} and ${issuanceWorkerNames(request.id).authority} now ask ${to === 'direct' ? n.worker : 'the estate station on the operator\'s host'}${DRY ? ' (planned)' : ''}` };
    },
  },
  accredit: {
    title: 'Confirm the town accreditation of the registered estate',
    run: async () => accreditation({
      part: PART, town: TOWN.town, chainId: TOWN.chain.id, epoch: TOWN.descriptor?.epoch,
      registry: TOWN.deployment?.attestationRegistry, estate: request.id, requestId: request.requestId,
      agent: PART === 'finish' ? reportedResult().agents?.estate : decl().agents?.estate,
    }, { pins: process.env.TOWN_ACCREDITATION_PINS, dry: DRY }),
  },
  'town-name': {
    title: `Register its .${TOWN.estateNameRoot} name on ${TOWN.chain.name} (the town)`,
    run: async () => {
      const agent = reportedResult().agents?.estate;
      if (!agent) throw new Error('the owner\'s build reported no estate agent');
      // The town's own chain access (TOWN_RPC_URL: the gateway with the town's app token) — never the estate's token.
      if (!registerEstateName(agent, process.env.TOWN_RPC_URL ?? '')) return 'waiting';
      state.nameRegistered = true;
    },
  },
  town: {
    title: `List it in ${TOWN.displayName}`,
    run: async () => {
      const facts = OWN
        ? (() => { const r = reportedResult(); return { homeOrigin: r.homeOrigin, hosts: r.hosts as unknown as Hosts, estateName: state.nameRegistered ? `${request.id}.${TOWN.estateNameRoot}` : undefined }; })()
        : (() => { const d = decl(); return { homeOrigin: `https://${d.homeHost}`, hosts: d.hosts as Hosts, estateName: d.estateNameRegistered ? d.estateName : undefined }; })();
      if (TOWN.registry) return listInRegistry(facts);
      const path = join(AP_TOWN, TOWN.manifest);
      const yaml = readFileSync(path, 'utf8');
      if (!new RegExp(`^  - id: ${request.id}\\s*$`, 'm').test(yaml)) {
        writeFileSync(path, addEstateRow(yaml, townRow({ id: request.id, name: request.name, homeOrigin: facts.homeOrigin, hosts: facts.hosts, workers: names, vercelProject: names.home, repo: REPO, sameAccount: !OWN, townName: TOWN.displayName, nameRoots: TOWN.nameRoots, ...(facts.estateName ? { estateName: facts.estateName } : {}) }), request.id));
      }
      ctx.sh('pnpm', ['gen:town'], { cwd: AP_TOWN });
      ctx.sh('pnpm', ['check'], { cwd: AP_TOWN });
      // The lanes became service bindings in whichever town Workers read them; redeploy exactly those (none, for an
      // estate on another account: it has no lanes).
      const changed = ctx.sh('git', ['diff', '--name-only', '--', 'apps'], { cwd: AP_TOWN }).split('\n').filter((f) => f.endsWith('wrangler.toml'));
      ctx.sh('git', ['add', '-A'], { cwd: AP_TOWN });
      // A re-run finds the row already listed and nothing to commit: that is done, not a failure.
      if (DRY || ctx.sh('git', ['status', '--porcelain'], { cwd: AP_TOWN }).trim()) {
        ctx.sh('git', ['-c', 'user.name=createestate', '-c', `user.email=createestate@${new URL(TOWN.townOrigin).host}`, 'commit', '-m', `town: list the ${request.id} estate (one-click, request ${request.requestId})`], { cwd: AP_TOWN });
        ctx.sh('git', ['push', 'origin', 'HEAD'], { cwd: AP_TOWN });
      }
      const twe = TOWN.hosted.townWorkerEnv;
      for (const f of changed) {
        const dir = join(AP_TOWN, f.replace(/\/wrangler\.toml$/, ''));
        const pkgJson = existsSync(join(dir, 'package.json')) ? JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) : {};
        if (pkgJson.scripts?.[`deploy:${twe}`]) ctx.sh('pnpm', [`deploy:${twe}`], { cwd: dir });
        else ctx.sh('npx', ['--no', 'wrangler', 'deploy', '--env', twe], { cwd: dir });
      }
    },
  },
  names: {
    title: 'Let its people claim names',
    run: async () => {
      // Names rooted at AP Commons: this town's chain sells none (its typed roots are closed, spec 459 I1). The estate's
      // naming gate is trusted on Commons' registrars by the federation's approval, not here.
      if (namesAtCommons()) return { state: 'skipped', detail: `names live on AP Commons: the federation's approval trusts this estate's naming gate there (ap-studio federation approve ${request.id})` };
      if (!DRY && !process.env.NAMING_CLERK_PRIVATE_KEY) {
        // A descriptor town's naming gate is its governor's to approve; the build asks, it does not hold the key.
        if (TOWN.registry) { state.operatorNotes.push(`Naming gate for ${request.id}: ${TOWN.displayName}'s governor allows the estate's gate (NAMING_GATE in its custody file) on the priced roots. Until then its people can claim names on the permissionless roots only.`); return 'waiting'; }
        throw new Error('NAMING_CLERK_PRIVATE_KEY is missing from the town build environment; naming is not ready');
      }
      const args = ['tsx', 'scripts/add-naming-gate.mts', '--estate', request.id];
      if (OWN) {
        const gate = reportedResult().namingGate;
        if (!gate || !/^0x[0-9a-fA-F]{40}$/.test(gate)) throw new Error('the owner build reported no naming gate address');
        args.push('--gate', gate);
      } else {
        ensureNamingGate(LOCAL);
        await mustCheckpoint('names');
      }
      ctx.sh('npx', args, { secret: true });
    },
  },
  check: {
    title: 'Check it matches every other estate',
    run: async () => { ctx.sh('npx', ['tsx', 'scripts/check-estate-shape.mts', request.id]); },
  },
  save: {
    title: 'Save its configuration',
    run: async () => {
      const base = process.env.AP_HOME_REF || 'master';
      persist(`estate: ${request.id} — built (one-click, request ${request.requestId})`);
      // A town that publishes a descriptor keeps its estates in its own registry, and the Home and Workers were built
      // from this run: the configuration stays on the estate's own branch. Nothing lands on the default branch, so no
      // other Home rebuilds and no other estate's settings move.
      if (TOWN.deployment) {
        console.log(`  its configuration stays on branch estate/${request.id}; ${base} is unchanged (a ${TOWN.displayName} estate)`);
        return;
      }
      // The step state belongs to the estate's branch, not to the default branch.
      ctx.sh('git', ['rm', '--cached', '--quiet', '--ignore-unmatch', STATE_FILE]);
      ctx.sh('git', ['-c', 'user.name=createestate', '-c', `user.email=createestate@${new URL(TOWN.townOrigin).host}`, 'commit', '--allow-empty', '-m', `estate: ${request.id} (one-click, request ${request.requestId})`]);
      // The default branch has usually moved since the branch began: replay this estate's commits onto it. A conflict
      // stops the build with the files named, rather than force-pushing over somebody's work.
      ctx.sh('git', ['fetch', 'origin', base]);
      try {
        ctx.sh('git', ['-c', 'user.name=createestate', '-c', `user.email=createestate@${new URL(TOWN.townOrigin).host}`, 'rebase', `origin/${base}`]);
      } catch (e) {
        try { ctx.sh('git', ['rebase', '--abort']); } catch { /* nothing to abort */ }
        throw new Error(`the estate's configuration conflicts with ${base} — merge branch estate/${request.id} by hand (${(e as Error).message.split('\n')[0]})`);
      }
      ctx.sh('git', ['push', 'origin', `HEAD:${base}`]);
    },
  },
};

/**
 * A descriptor town lists its estates in its own registry (ap-town /api/registry): the row and the heartbeat token
 * the town reads the estate's Pulse with. No commit to ap-town, no town redeploy — the town's Workers read it within a minute.
 */
async function listInRegistry(facts: { homeOrigin: string; hosts: Hosts; estateName?: string }): Promise<void> {
  // One secret for every town this builder serves: {"<town>": "<registry writer token>"} (the town's operator
  // registered the token's sha256 with PUT /api/registry/writers). A new town is a new entry, not a new secret name.
  const tokens = (() => { try { return JSON.parse(process.env.TOWN_REGISTRY_TOKENS ?? '{}') as Record<string, string>; } catch { return {}; } })();
  // The builder's own secret first; else the token the town handed the site when it joined (no operator step).
  const token = tokens[TOWN.town] ?? request.townRegistryToken ?? '';
  if (!token && !DRY) throw new Error(`no registry writer token for ${TOWN.town}: the town gives one when it joins this site (ap-studio town join --site <site> --run), or its operator adds one to TOWN_REGISTRY_TOKENS`);
  const row = townRowObject({ id: request.id, name: request.name, homeOrigin: facts.homeOrigin, hosts: facts.hosts, workers: names, cloudflareHome: cloudHome, vercelProject: names.home, repo: REPO, sameAccount: false, townName: TOWN.displayName, nameRoots: TOWN.nameRoots, ...(facts.estateName ? { estateName: facts.estateName } : {}) });
  if (DRY || !token) { console.log(`[dry] PUT ${TOWN.registry}/estates/${request.id}`); return; }
  const put = async (path: string, body: unknown) => {
    const r = await fetch(`${TOWN.registry}${path}`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`${TOWN.displayName} refused ${path} (${r.status}): ${(await r.text()).slice(0, 300)}`);
  };
  await put(`/estates/${request.id}`, row);
  const hb = OWN ? undefined : localVars().TOWN_HEARTBEAT_TOKEN;
  if (hb) await put(`/estates/${request.id}/heartbeat`, { token: hb });
  else state.operatorNotes.push(`${request.id}'s heartbeat token is not in ${TOWN.displayName}'s registry: its Pulse shows it as unreadable until the token is written (PUT ${TOWN.registry}/estates/${request.id}/heartbeat).`);
}

/** The town's half of `<label>.estate`. False (and an operator note) when the contract script or root key is absent. */
function registerEstateName(agent: string, rpcUrl: string): boolean {
  const label = request.id;
  // The town's own way: naming.svc is the root's delegate and the clerk signs through the town relayer
  // (add-estate-name.mts). Exit 3 says that is not set up yet, and why, on stderr; anything else is a real failure and
  // stops the build. Not `secret`: the script never prints the key, and a hidden reason helps nobody.
  if (process.env.NAMING_CLERK_PRIVATE_KEY) {
    try {
      ctx.sh('npx', ['tsx', 'scripts/add-estate-name.mts', '--estate', label, '--agent', agent], { env: !process.env.TOWN_RPC_URL && rpcUrl ? { TOWN_RPC_URL: rpcUrl } : {} });
      return true;
    } catch (e) {
      if ((e as { status?: number }).status !== 3) throw e;
    }
  }
  const contracts = process.env.AGENTIC_CONTRACTS_DIR;
  const rootKey = process.env.ESTATE_ROOT_OWNER_KEY;
  if (!contracts || !rootKey || !rpcUrl || !existsSync(join(contracts, 'script/AddEstateName.s.sol'))) {
    state.operatorNotes.push(`Register ${label}.${TOWN.estateNameRoot}: in agenticprimitives/packages/contracts, as the naming root's owner — ESTATE_LABEL=${label} ESTATE_AGENT=${agent} forge script script/AddEstateName.s.sol:AddEstateName --rpc-url <${TOWN.chain.name} rpc> --broadcast. Until then the estate works; its agent simply has no .${TOWN.estateNameRoot} name.`);
    return false;
  }
  ctx.sh('forge', ['script', 'script/AddEstateName.s.sol:AddEstateName', '--rpc-url', rpcUrl, '--broadcast'], { cwd: contracts, env: { ESTATE_LABEL: label, ESTATE_AGENT: agent, PRIVATE_KEY: rootKey }, secret: true });
  return true;
}

/** Are this town's names rooted at AP Commons, another chain? Read from its signed federation block. */
function namesAtCommons(): boolean {
  const fed = parseFederationBlock(TOWN.federation);
  return !!fed && fed.coin.commonsChainId !== TOWN.chain.id;
}

/** Commit what this step changed to the estate's own branch, so a resumed build starts from it. */
function persist(message: string) {
  if (PART !== 'all' && PART !== 'estate') return; // the town's parts change nothing in ap-home
  if (!process.env.ESTATE_BRANCH && !DRY) return; // a local run: the files are simply on disk
  const branch = process.env.ESTATE_BRANCH ?? `estate/${request.id}`;
  const releaseFile = [RELEASE_RECORD_FILE];
  const credentialFiles = [issuanceWorkerFiles(request.id).approver, issuanceWorkerFiles(request.id).authority, signerNames(request.id).file];
  const files = [DECL, STATE_FILE, RECORD, ...Object.values(issuanceWorkerFiles(request.id)), signerNames(request.id).file, ...credentialFiles.map((f) => rulesFileOf(f).path), ...releaseFile, ...Object.values(TOML_PATHS), 'scripts/estate-shape.mts'].filter((f) => existsSync(f));
  ctx.sh('git', ['add', '-f', ...files]);
  ctx.sh('git', ['-c', 'user.name=createestate', '-c', `user.email=createestate@${new URL(TOWN.townOrigin).host}`, 'commit', '--allow-empty', '-m', message]);
  ctx.sh('git', ['push', 'origin', `HEAD:refs/heads/${branch}`]);
}

/** The key a checkpoint is sealed with: the town's BUILD_STATE_SECRET, or — on the owner's accounts — their build key. */
const stateSecret = (): string | undefined => (BUILD_KEY ? `build-key:${BUILD_KEY.enc.d}` : process.env.BUILD_STATE_SECRET);

async function checkpoint(): Promise<string | undefined> {
  const secret = stateSecret();
  if (!secret || !existsSync(LOCAL) || (PART !== 'all' && PART !== 'estate')) return undefined;
  return sealState(readFileSync(LOCAL, 'utf8'), secret, request.id);
}

/** Checkpoint the custody file and REQUIRE the site to confirm it (when there is a site to confirm it). */
async function mustCheckpoint(step: string) {
  const cp = await checkpoint();
  if (!cp || !SITE) return;
  const ok = await report({ step, state: 'running', detail: 'keys saved', checkpoint: cp }, { retries: 4 });
  if (!ok && !DRY) throw new Error('the site did not confirm the custody checkpoint — stopping rather than risk losing the only copy');
}

// ── run ─────────────────────────────────────────────────────────────────────────────────────────────────────
const report = reporter({ site: SITE, id: request.id, ...(typeof AUTH === 'string' ? { secret: AUTH } : AUTH ? { signer: AUTH } : {}) });

async function main() {
  console.log(`one-click estate ${request.id} ("${request.name}") — request ${request.requestId} — ${OWN ? `on its owner's accounts (${request.repo}), part ${PART}` : `on ${TOWN.displayName}'s accounts`}${DRY ? ' — DRY RUN' : ''}\n`);
  // The owner's build opens what the town sealed to it.
  if (PART === 'estate') {
    if (!SITE) throw new Error('the estate part needs the site, to fetch what the town sealed to it');
    const res = await signedGet(SITE, `/api/estates/${request.id}/town-package`, AUTH!);
    if (res.status === 404) throw new Error('the town has not opened your key vault yet — wait for it on the estate\'s page, then run this again');
    if (!res.ok) throw new Error(`the site would not return the town package (${res.status})`);
    townPackage = JSON.parse(await openSealedWith((await res.json()).sealed, BUILD_KEY!.enc)) as TownPackage;
    if (townPackage.estate !== request.id) throw new Error('that town package is for another estate');
  }
  // Resume with the SAME keys: fetch the sealed custody file an earlier attempt checkpointed, before anything runs.
  const secret = stateSecret();
  if ((PART === 'all' || PART === 'estate') && !existsSync(LOCAL) && SITE && AUTH && secret) {
    const sealed = await fetchCheckpoint(SITE, request.id, AUTH);
    if (sealed) {
      writeFileSync(LOCAL, await openState(sealed, secret, request.id), { mode: 0o600 });
      console.log('resumed with the custody file from the last attempt');
    }
  }
  // A resumed build of a descriptor town's estate gets the public-fetch flag even when its Worker settings were written
  // before the flag was (the first Front Range Town estate): the changed sections then redeploy below.
  if (!(DRY && ONLY) && TOWN.deployment && state.done.includes('workers-config') && (PART === 'all' || PART === 'estate')) publicFetch();
  const named = !!ONLY && ISSUER_ONLY.includes(ONLY);
  if (named && ONLY !== 'issuer-operator') {
    const effect = STEP_EFFECTS[ONLY!]!;
    console.log(`${ONLY}\n  reads:   ${effect.reads}\n  changes: ${effect.changes}`);
  }
  for (const id of named ? [ONLY!] : stepsFor(PART).filter((s) => s !== 'handover')) {
    const st = steps[id];
    if (!st) throw new Error(`no step ${id}`);
    if (ONLY && id !== ONLY) continue;
    // The chain token lives only in this process until bootstrap seals it into the local file, so chain access is
    // not "done" across a restart unless that file exists.
    // A deploy is done only for the settings it deployed: if this estate's Worker sections changed since (a corrected
    // setting, say), the run deploys again rather than leave the live estate on the old ones.
    // Accreditation can be withdrawn even when a previous build finished.
    // The issuer's steps read the live state every time: none is ever skipped as "already done".
    // `--only issuer --direct` moves a built estate's issuer to vault mode: it reads the live state and must run.
    const done = id !== 'accredit' && !named && !(id === 'issuer' && argv.includes('--direct')) && state.done.includes(id) && (id !== 'chain-access' || existsSync(LOCAL))
      && (id !== 'deploy' || state.deployedDigest === deployedDigest());
    if (id === 'deploy' && state.done.includes(id) && !done) console.log('its Worker settings changed since they were deployed — deploying again');
    if (done) { await report({ step: id, state: 'done', detail: 'already done' }); continue; }
    await report({ step: id, state: 'running' });
    try {
      if (state.owedDeploys?.includes('vault') && !DEFER.includes('vault')) await deployWorker('vault');
      const ret = (await st.run()) ?? 'done';
      await deployOwed();
      const outcome = typeof ret === 'string' ? ret : ret.state;
      const detail = typeof ret === 'string' ? undefined : ret.detail;
      // The checkpoint goes out — and is CONFIRMED — before git is told the step is done. Otherwise a lost report plus
      // a later failure would leave git saying "agents: done" with no custody file anywhere to resume with.
      const cp = await checkpoint();
      // The town's parts carry their operator notes on every report (there is no handover to carry them).
      const notes = PART === 'town' || PART === 'finish' ? { operatorNotes: state.operatorNotes } : {};
      const delivered = await report({ step: id, state: outcome, ...(detail ? { detail } : {}), checkpoint: cp, ...notes }, cp ? { retries: 4 } : {});
      if (cp && SITE && !delivered && !DRY) throw new Error('the site did not confirm the custody checkpoint — stopping rather than risk losing the only copy');
      // A dry run of one step by name records nothing as done: the estate's state file is the real build's.
      if (outcome === 'done' && id !== 'accredit' && !named && !(DRY && ONLY)) state.done.push(id);
      save();
      if (id !== 'save' && id !== 'types-export' && id !== 'issuer-pins') persist(`estate: ${request.id} — ${id}`);
    } catch (e) {
      save();
      await report({ step: id, state: 'failed', detail: (e as Error).message.slice(0, 400), checkpoint: await checkpoint() }, { retries: 4 });
      console.error(`\n✗ ${id} failed. Fix it and run part ${PART} again for request ${request.requestId}; every step is idempotent.`);
      process.exit(1);
    }
  }
  if (ONLY || !stepsFor(PART).includes('handover')) {
    printDry();
    console.log(`\n✓ part ${PART} of ${request.id} is done`);
    return;
  }

  // ── handover: the custody file, sealed to the owner, and nothing else leaves ──
  const d = decl();
  // The naming gate: a hosted estate's is its vault key, read from the live Home; an own-accounts estate's is the key
  // in its custody file. Never made here — a handover that generated a key would hand over one nothing trusts.
  let namingGate: string;
  if (useVaultGate()) {
    const r = DRY ? null : await ctx.http(`https://${d.homeHost}/connect/estate-services`);
    namingGate = DRY ? fakeAddr(`home-gate${request.id}`) : String((r && r.status === 200 ? (await r.json()).namingGate : '') ?? '');
    if (!/^0x[0-9a-fA-F]{40}$/.test(namingGate)) throw new Error('the Home does not report its vault gate; resume the home step before handover');
  } else {
    if (!localVars().NAMING_GATE_PRIVATE_KEY) throw new Error('the Home has no naming gate key; resume the agents and Home steps before handover');
    namingGate = ensureNamingGate(LOCAL).address;
  }
  const sealed = await sealForOwner(readFileSync(LOCAL, 'utf8'), request.ownerKey);
  const hb = localVars().TOWN_HEARTBEAT_TOKEN;
  // The town's ESTATE_HEARTBEAT_TOKENS is ONE JSON secret this build cannot read back, so it cannot merge into it.
  // The estate works without it; the town's Pulse simply does not chart it until an operator adds the entry.
  if (hb) state.operatorNotes.push(`Pulse (optional): add "${request.id}": "${hb}" to ESTATE_HEARTBEAT_TOKENS on ${TOWN.town}-town-agent.`);
  const delivered = await report({
    step: 'handover', state: 'done', detail: 'sealed to your key',
    result: { homeOrigin: `https://${d.homeHost}`, hosts: d.hosts, agents: d.agents, namingGate, custody: sealed, notes: state.notes, operatorNotes: state.operatorNotes },
  }, { retries: 4 });
  if (!delivered && !DRY) {
    console.error('\n✗ the sealed custody file could not be delivered — it is kept here; re-run to retry.');
    process.exit(1);
  }
  printDry();
  if (DRY) console.log(`\nsealed custody bundle: ${JSON.stringify(sealed).length} bytes for key ${sealed.kid}`);
  console.log(`\n✓ ${d.name} is built: Home ${`https://${d.homeHost}`}`);
}

function printDry() {
  if (DRY) console.log(`\nDRY RUN — ${ctx.recorded.length} commands that a real build would run:\n${ctx.recorded.map((l) => `  ${l}`).join('\n')}`);
}

await main();
