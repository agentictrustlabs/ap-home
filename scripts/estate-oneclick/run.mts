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

import { prepareCloudflare, deployCloudflare, checkHomeDeployment, installSettings, waitForHome } from './cloudflare-home.mts';
import { existsSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes, createHash, generateKeyPairSync } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { buildDeclaration, workerNames, type Hosts } from './declaration.mts';
import { stampEnvBlock, appendBlock, fillPlaceholders, TOML_PATHS, commonRuntimeKeys, type App } from './env-blocks.mts';
import { townRow, townRowObject, addEstateRow } from './town-row.mts';
import { sealForOwner, openSealedWith, keyFingerprint } from './custody.mts';
import { reporter, type StepState } from './progress.mts';
import { sealState, openState, fetchCheckpoint, fetchApproved, signedGet, signedPost } from './checkpoint.mts';
import { ID_RE, RESERVED_IDS } from './declaration.mts';
import { deriveHomeVars, deriveVars, isTownBaseline, readDeclarations, townVarsFromDeployment, wranglerVars } from '../estate-shape.mts';
import { accreditation } from './accredit.mts';
import { loadTown, resolveTown } from './town.mts';
import { azArgs, hostedVault, ensureHomeGate, ensureIssuerVault, ensureKeyVault, estateTenantLabel, mintEstateToken, retryWhileBusy, withEgress, ISSUER_KEY_SUFFIXES, type AzRun, type CvmRun, type IssuerVault } from './kms.mts';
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
import { ensureRevisionVault, REVISION_KEY_SUFFIXES, readStatus } from './kms.mts';
import { ESTATE_ISSUER_STEPS, ESTATE_ISSUER_STEP_EFFECTS, enrolOutcome, facetTypesWork, foundedOutcome, issuerHostPlan, operatorRequest, parseOperatorIssuerPins, type EstateIssuerStep, type OperatorAct } from './estate-issuer-steps.mts';
import { stageIssuerHost, stageIssuerRuntime, stageMembershipBindings } from './estate-membership.mts';

// ── inputs ──────────────────────────────────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (k: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const DRY = argv.includes('--dry-run');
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
  hosting: Hosting; repo?: string; workersSubdomain?: string; buildKey?: { enc: JsonWebKey; sig: JsonWebKey };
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
if (typeof request.id !== 'string' || !ID_RE.test(request.id) || RESERVED_IDS.has(request.id)) die(`"${request.id}" is not a usable estate id`);
if (!/^0x[0-9a-f]{40}$/.test(String(request.requestedBy))) die('requestedBy must be a lowercased Smart Agent address');
if (!/^req_[A-Za-z0-9]{6,40}$/.test(String(request.requestId))) die('requestId is malformed');
if (request.ownerKey?.kty !== 'RSA' || !request.ownerKey.n || (request.ownerKey as { d?: string }).d) die('ownerKey must be an RSA public key');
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
const tenantLabel = estateTenantLabel(TOWN.town, TOWN.chain.id, request);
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
  const kms = { tenant: false, callers: new Set<string>(), keys: {} as Record<string, string> };
  const cvmOut = (s: string) => `Enable succeeded: \n[stdout]\n${s}\n\n[stderr]\n`;
  return {
    recorded,
    sh: (cmd, args, o = {}) => {
      const line = `${o.cwd ? `(cd ${o.cwd}) ` : ''}${cmd} ${args.join(' ')}${o.input !== undefined ? '  <<< [stdin]' : ''}`;
      recorded.push(line);
      const joined = args.join(' ');
      if (cmd === 'az') {
        const script = args[args.indexOf('--scripts') + 1] ?? '';
        if (/ status 2>/.test(script)) return cvmOut(`KMS ${JSON.stringify({ tenant: kms.tenant, label: kms.tenant ? tenantLabel : undefined, issuerPurposes: ['ES256_STATUS_SHA256'], callers: [...kms.callers], keys: kms.keys, runtime: kms.callers.has(request.id+"-runtime") ? {callerId:fakeUuid("runtime"), signingPurposes:TOWN.kms.runtimeSigningPurposes.split(",")} : null })}`);
        if (script.includes('create-tenant')) kms.tenant = true;
        for (const m of script.matchAll(/bind-caller .*?--subject (\S+)/g)) kms.callers.add(m[1]);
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
type State = { done: string[]; issuerRevision?: { keyId: string; akcsKeyId: string; publicKeyJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string } }; deployedDigest?: string; homeHost?: string; vercelProjectId?: string; kvStoreId?: string; kvConnected?: boolean; gatewayTokenHash?: string; nameRegistered?: boolean; federationHome?: string; issuerDeployed?: string; issuerTokenInstalled?: boolean; notes: string[]; operatorNotes: string[] };
const state: State = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : { done: [], notes: [], operatorNotes: [] };
const save = () => writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);

const DECL = `estates/${request.id}.estate.json`;
const decl = (): any => JSON.parse(readFileSync(DECL, 'utf8'));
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
const names = workerNames(request.id);
// The operator has reserved the exact hostname and a fresh D1 store for this series.
// A saved Vercel project always retains its original origin.
const cloudHome = !OWN && !state.vercelProjectId && /^ap[1-9][0-9]*-estate$/.test(request.id);
if (cloudHome && !TOWN.deployment) throw Error('Cloudflare Home requires a descriptor town');
let verifiedGateId: string | undefined; // in memory only. A resumed Home rechecks its own vault.
let cloudBuild: Record<string,string> | undefined;
const localVars = (): Record<string, string> => Object.fromEntries(readFileSync(LOCAL, 'utf8').split('\n').filter((l) => /^[A-Z_0-9]+=/.test(l)).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^'(.*)'$/, '$1')]; }));
const ctx = makeCtx();
const wrangler = (args: string[], o: Parameters<Ctx['sh']>[2] = {}) => ctx.sh('npx', ['--no', 'wrangler', ...args], o);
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
  const pc = createPublicClient({ transport: http(rpcUrl) });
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
  const pc = createPublicClient({ transport: http(rpcUrl) });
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
const deployWorker = (app: App) => wrangler(['deploy', '--env', request.id, '-c', 'wrangler.toml'], { cwd: dirname(TOML_PATHS[app]) });
/** One script on the town's key-custody CVM. */
const cvm: CvmRun = retryWhileBusy((script: string, o?: { secret?: boolean }) => ctx.sh('az', azArgs(TOWN.kms, script), { secret: o?.secret }), { log: (l) => console.log(l) });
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
function existingD1(name: string): string | null {
  if (DRY) return null;
  try {
    const list = JSON.parse(wrangler(['d1', 'list', '--json'])) as Array<{ name: string; uuid: string }>;
    const hit = list.find((d) => d.name === name);
    return hit ? hit.uuid : null;
  } catch { return null; }
}
/** A KV namespace's title: `<worker>-<binding, kebab-case>` (`grace-chapel-runtime-bridge-nonces`) — the Worker is in it,
 *  so two Workers with the same binding name never share a namespace. Created WITHOUT --env, because wrangler 4 titles
 *  an env namespace `<env>-<BINDING>`, which has no Worker in it. */
const kvTitle = (app: App, binding: string) => `${names[app]}-${binding.toLowerCase().replace(/_/g, '-')}`;
function existingKv(app: App, binding: string): string | null {
  if (DRY) return null;
  try {
    const list = JSON.parse(wrangler(['kv', 'namespace', 'list'])) as Array<{ id: string; title: string }>;
    const hit = list.find((k) => k.title === kvTitle(app, binding));
    return hit ? `id = "${hit.id}"` : null;
  } catch { return null; }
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
  townWrangler(['kv', 'key', 'put', '--binding', 'TOKENS', '--env', TOWN.chainGateway.env, '--remote', `t:${hash}`, JSON.stringify({ app: `${request.id}-runtime`, readRps: 20, writeRps: 20 })], { cwd: gw });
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
  townWrangler(['kv', 'key', 'put', '--namespace-id', kv, '--remote', `t:${hash}`, JSON.stringify({ app: `${request.id}-runtime`, readRps: 20, writeRps: 20 })], o);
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
      deployCloudflare(names.home,cloudBuild);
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
const ISSUER_ONLY: readonly string[] = [...ESTATE_ISSUER_STEPS, 'issuer-operator'];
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
/** Public stand-ins for a dry run with no operator pins file: shapes only, and no real service is named. */
function dryOperatorPins() {
  return { observerId: `eip155:1:${fakeAddr('observer')}`, commonsEpoch: 'ep_dry_commons', townEpoch: 'ep_dry_town', predicate: `0x${createHash('sha256').update('predicate').digest('hex')}`,
    accreditation: { uid: `0x${createHash('sha256').update('accreditation').digest('hex')}`, chainId: TOWN.chain.id }, rootDigest: `0x${createHash('sha256').update('root').digest('hex')}`,
    commonsFinalityUrl: 'https://commons-finality.invalid', observerUrl: 'https://observer.invalid', townFinalityService: 'town-finality', accreditationService: 'town-accreditation',
    approverSha256: createHash('sha256').update('approver').digest('hex'), evidence: { issuer: 'https://revision-evidence.invalid', audience: 'dry', vpcServiceId: fakeUuid('vpc') } };
}
type Step = { title: string; run: () => Promise<Outcome | void> };

/** The chain token lives only in this variable until bootstrap seals it into the custody file. Never in process.env. */
let chainToken: string | undefined;

const steps: Record<string, Step> = {
  'town-access': {
    title: 'Open its key vault and its chain access (the town)',
    run: async () => {
      if (request.townPackage) return 'done'; // delivered already; the owner's build has it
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
        state.homeHost = DRY ? request.id+'.example.org' : await prepareCloudflare(request.id,TOWN.town);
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
      for (const app of Object.keys(TOML_PATHS) as App[]) {
        const path = TOML_PATHS[app];
        let toml = readFileSync(path, 'utf8');
        const ids: Record<string, string> = {};
        for (const m of toml.matchAll(/database_name\s*=\s*"([^"]+)"\s*\n\s*database_id\s*=\s*"(__D1_[A-Z_0-9]+__)"/g)) {
          const out = existingD1(m[1]) ?? wrangler(['d1', 'create', m[1]]);
          const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(out)?.[1];
          if (!uuid) throw new Error(`could not read the id of D1 ${m[1]}`);
          ids[m[2]] = uuid;
        }
        for (const m of toml.matchAll(/binding\s*=\s*"([^"]+)"\s*\n\s*id\s*=\s*"(__KV_[A-Z_0-9]+__)"/g)) {
          const out = existingKv(app, m[1]) ?? wrangler(['kv', 'namespace', 'create', kvTitle(app, m[1]), '-c', path]);
          const id = /id\s*=\s*"?([0-9a-f]{32})"?/.exec(out)?.[1];
          if (!id) throw new Error(`could not read the id of KV ${m[1]}`);
          ids[m[2]] = id;
        }
        if (Object.keys(ids).length) { toml = fillPlaceholders(toml, ids); writeFileSync(path, toml); }
        // The vault's and the runtime's audit archives (2026-12-03; aims-w2 H10): each bucket, then the lock rule that makes an archived object permanent.
        // `bucket create` of an existing bucket and `lock add` of an existing rule are not errors; anything else is.
        for (const m of toml.matchAll(new RegExp(`bucket_name\\s*=\\s*"(${request.id}-(?:vault|runtime)-audit-archive)"`, 'g'))) {
          try { wrangler(['r2', 'bucket', 'create', m[1]]); } catch (e) { if (!/already exists/i.test(String(e))) throw e; }
          try { wrangler(['r2', 'bucket', 'lock', 'add', m[1], 'audit-archive-immutable', 'audit_events/', '--retention-indefinite', '-y']); } catch (e) { if (!/already exists|same name/i.test(String(e))) throw e; }
        }
        for (const q of new Set([...toml.matchAll(/queue\s*=\s*"([^"]*)"/g)].map((m) => m[1]).filter((q) => q.endsWith(`-${request.id}`)))) {
          try { wrangler(['queues', 'create', q]); } catch (e) { if (!/already exists/i.test(String(e))) throw e; }
        }
      }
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
      putSecret('vault', 'AKCS_TOKEN', tokens.vault);
      putSecret('runtime', 'AKCS_TOKEN', tokens.runtime);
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
      const full = readFileSync(LOCAL, 'utf8');
      const forbidden = /^(A2A_MASTER_PRIVATE_KEY|A2A_INTERACTIONS_SESSION_PRIVATE_KEY)=.*$/gm;
      try {
        writeFileSync(LOCAL, full.replace(forbidden, ''), { mode: 0o600 });
        ctx.sh('bash', ['scripts/set-estate-secrets.sh', request.id, ...(cloudHome ? ['--bulk'] : [])], { secret: true });
      } finally {
        writeFileSync(LOCAL, full, { mode: 0o600 });
      }
      // The model keys. HOSTED: the town's. OWN: the owner's own model key; the town's model gateway is optional
      // (the runtime uses it only when ORCHESTRATION_GATEWAY is on AND it has an app key).
      const gemini = env('GEMINI_API_KEY', !DRY && !OWN);
      if (gemini) putSecret('runtime', 'GEMINI_API_KEY', gemini);
      else if (OWN) state.notes.push('No model key: add an ESTATE_GEMINI_API_KEY secret to your GitHub and re-run, or set it on the runtime yourself — until then its agents cannot answer in words.');
      // Optional for every estate: without it the runtime talks to Gemini directly (its declared ORCHESTRATION_LLM).
      // Each estate should get its OWN app key from the gateway, never a copy of another estate's.
      const inference = env('INFERENCE_APP_KEY', false);
      if (inference) putSecret('runtime', 'INFERENCE_APP_KEY', inference);
      else if (!DRY) state.operatorNotes.push(`No model-gateway key: ${request.id}'s agents use Gemini directly. To route them through the town's gateway, issue it an app key and set INFERENCE_APP_KEY on ${names.runtime}.`);
      putSecret('runtime', 'A2A_INTERNAL_MARKER', randomBytes(24).toString('base64url'));
      // Kept with the estate's other secrets (so a resumed build installs the SAME one, and the owner has it).
      let heartbeat = localVars().TOWN_HEARTBEAT_TOKEN;
      if (!heartbeat) {
        heartbeat = randomBytes(24).toString('base64url');
        writeFileSync(LOCAL, `${readFileSync(LOCAL, 'utf8').replace(/\n?$/, '\n')}# the town's Pulse reads this estate's heartbeat with it\nTOWN_HEARTBEAT_TOKEN=${heartbeat}\n`, { mode: 0o600 });
      }
      putSecret('runtime', 'TOWN_HEARTBEAT_TOKEN', heartbeat);
      // Spec 445 — three secrets the generation-4 code reads: the runtime's wake secret (shared with its container) and
      // export digest salt, and the vault's Stage-2 rate-limit secret. Kept in the estate's local file like the heartbeat,
      // so a resumed build installs the SAME values. (The first three test estates were built without them.)
      for (const [app, key] of [['runtime', 'AP_RUNTIME_WAKE_SECRET'], ['runtime', 'EXPORT_DIGEST_SALT'], ['vault', 'STAGE2_RATE_LIMIT_SECRET']] as const) {
        let value = localVars()[key];
        if (!value) {
          value = randomBytes(32).toString('hex');
          writeFileSync(LOCAL, `${readFileSync(LOCAL, 'utf8').replace(/\n?$/, '\n')}${key}=${value}\n`, { mode: 0o600 });
        }
        putSecret(app, key, value);
      }
    },
  },
  deploy: {
    title: 'Deploy its services',
    run: async () => {
      // Dependencies were installed by the workflow BEFORE any secret was in the environment, never here.
      deployWorker('vault');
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
      wrangler(['d1', 'migrations', 'apply', vaultDb, '--remote', '--env', request.id, '-c', TOML_PATHS.vault]);
      // The runtime's preflight asks the vault's /health — on a first deploy, before its address answers, it would refuse.
      await waitForHealth(`${decl().hosts.vault}/health`);
      for (const app of ['runtime', 'edge', 'homeMcp'] as App[]) deployWorker(app);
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
      if (cloudHome) {
        if (!DRY) await prepareCloudflare(request.id,TOWN.town,d.homeHost);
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
        NEXT_PUBLIC_HOME_ORIGIN: home, NEXT_PUBLIC_CONNECT_DOMAIN: d.homeHost, NEXT_PUBLIC_BRAND_NAME: d.name, NEXT_PUBLIC_ESTATE_NAME: d.name,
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
        NEXT_PUBLIC_TOWN_NAMING_ORIGIN: TOWN.naming, NEXT_PUBLIC_TOWN_AGENT_ORIGIN: TOWN.townOrigin, NEXT_PUBLIC_AGENT_NAME_PARENTS: TOWN.nameRoots.join(','),
        // runbook §5 ⚠ — every other default is the first estate's; this one strands a person on sign-out if left.
        NEXT_PUBLIC_LOGOUT_RP_APPS: 'none',
        // Google refuses a Home it has not been told about, so a new Home offers email only until Google is set up
        // (then delete this setting on the Vercel project). NEXT_PUBLIC_ENABLE_DEMO_PEOPLE is set by demo-people.mts.
        NEXT_PUBLIC_CREDENTIAL_METHODS: 'email',
        // A hosted rebuild must not restore an earlier demo roster.
        ...deriveHomeVars(d), DEMO_PERSONAS_ENABLED: 'false', DEMO_PERSONA_SYSTEM_SIGNING: 'false', NEXT_PUBLIC_ENABLE_DEMO_PEOPLE: 'false',
        ...gateVars.plain,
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
      if (!d.agents.registry && !OWN) {
        if (DRY) { ctx.recorded.push(`ensureRegistryAgent --estate ${request.id}   (in process)`); }
        else {
          const v = localVars();
          if (!v.RPC_URL || !v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY || !v.A2A_MASTER_PRIVATE_KEY) throw new Error('the custody file lacks RPC_URL, the interactions key or the relay key — re-run from agents');
          const { ensureRegistryAgent } = await import('../lib/estate-registry-agent.mts');
          const deployment = TOWN.deployment ?? ((await import('@agenticprimitives/contracts/deployments')).getDeployments((process.env.DEPLOYMENT ?? 'faithchain') as never) as unknown as Record<string, unknown>);
          const r = await ensureRegistryAgent({ estate: request.id, rpcUrl: v.RPC_URL, chainId: TOWN.chain.id, deployment, interactionsKey: v.A2A_INTERACTIONS_SESSION_PRIVATE_KEY as `0x${string}`, relayKey: v.A2A_MASTER_PRIVATE_KEY as `0x${string}`, paymasterService: paymasterServiceOf(process.env), log: (l) => console.log(l) });
          d.agents.registry = r.registry;
          writeDecl(d);
        }
      }
      // A town rooted at AP Commons (its federation block names Commons as another chain): `.estate` lives there, open
      // to anyone, so the build claims it for the estate agent itself (spec 459 I1) — no root owner, no waiting.
      if (namesAtCommons()) {
        if (DRY) { ctx.recorded.push(`claim ${request.id}.estate on AP Commons for ${d.agents.estate}`); return 'done'; }
        const { claimCommonsEstateName } = await import('./commons-name.mts');
        const r = await claimCommonsEstateName({ label: request.id, agent: d.agents.estate as `0x${string}`, log: (l) => console.log(`  ${l}`) });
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
          ?? ((await import('@agenticprimitives/contracts/deployments')).getDeployments((process.env.DEPLOYMENT ?? 'faithchain') as never) as unknown as Record<string, unknown>);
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
        const r = await ctx.http(`https://${d.homeHost}/connect/estate-services`);
        const findings = publishedFindings(r.status === 200 ? await r.json() : null, want);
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
        ?? ((await import('@agenticprimitives/contracts/deployments')).getDeployments((process.env.DEPLOYMENT ?? 'faithchain') as never) as unknown as Record<string, unknown>);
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
        const pc = createPublicClient({ chain, transport: http(v.RPC_URL) });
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
      let vault: IssuerVault;
      let issuerToken: string | undefined;
      if (DRY) {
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
      if (!vault.caller || !issuerToken) return { state: 'waiting', detail: `issuer keys ${keyNames} are in the key vault; ${vault.caller ? 'no issuer token' : vault.blocked}` };
      const keys = vault.keys;

      // 2. The facets over those keys (spec 304), one per suite. A key already published keeps its validFrom, so the
      //    same document — and the same anchor — comes out on every run.
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      const { estateIssuerFacet, parseEstateIssuer } = await import('../../apps/shared/src/estate-issuer.ts');
      const declared = parseEstateIssuer(d.issuer ? JSON.stringify(d.issuer) : undefined);
      let jwks: Record<EstateIssuerSuite, { kty: 'EC'; crv: 'P-256'; x: string; y: string }>;
      if (DRY) jwks = Object.fromEntries(ESTATE_ISSUER_SUITES.map((s) => [s, { kty: 'EC', crv: 'P-256', x: createHash('sha256').update(`x${s}`).digest('base64url'), y: createHash('sha256').update(`y${s}`).digest('base64url') }])) as typeof jwks;
      else jwks = await (await import('../lib/vault-accounts.mts')).issuerPublicJwks(rv, issuerToken, keys);
      const now = new Date();
      const facets = ESTATE_ISSUER_SUITES.map((suite) => ({
        suite, akcsKeyId: keys[suite],
        facet: estateIssuerFacet({ agent, estate: request.id, suite, publicKeyJwk: jwks[suite], validFrom: facetValidFrom(declared?.facets as never, suite, jwks[suite], now) }),
      }));

      // 3. On chain, through the vault: the agent typed a service, each facet signed by it and anchored by it.
      let issuer: import('../../apps/shared/src/estate-issuer.ts').EstateIssuerV1;
      if (DRY) {
        ctx.recorded.push(`issuerOnChain --estate ${request.id} --agent ${agent} --facets ${facets.map((f) => f.facet.keyId).join(',')} --run   (in process, through the key vault)`);
        issuer = { type: 'ap.estate-issuer.v1', statusMode: 'bootstrap', agent, chainId: TOWN.chain.id, attestationRegistry: fakeAddr('registry') as `0x${string}`, facets: [] };
      } else {
        const v = localVars();
        if (!v.RPC_URL) throw new Error('the custody file lacks RPC_URL — re-run from chain-access');
        const deployment = TOWN.deployment
          ?? ((await import('@agenticprimitives/contracts/deployments')).getDeployments((process.env.DEPLOYMENT ?? 'faithchain') as never) as unknown as Record<string, unknown>);
        const { issuerOnChain } = await import('../lib/issuer-chain.mts');
        const base = { estate: request.id, rpcUrl: v.RPC_URL, chainId: TOWN.chain.id, deployment, agent, facets, declared, log: (l: string) => console.log(`  ${l}`) };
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
      if (issuer.statusMode === 'bootstrap' && work.includes('token')) { putSecret('runtime', 'AKCS_ISSUER_TOKEN', issuerToken); state.issuerTokenInstalled = true; save(); }
      if (work.includes('deploy-runtime')) {
        deployWorker('runtime');
        state.issuerDeployed = createHash('sha256').update(issuerJson).digest('hex');
        if (state.done.includes('deploy')) state.deployedDigest = deployedDigest();
        save();
      }
      if (DRY) return 'done';

      // 5. The check (§8.3): what a stranger's software would do, from the Home's public URLs and this build's own
      //    chain reads.
      await waitForHealth(`${d.hosts.runtime}/health`);
      const { checkIssuerPublication, readIssuerResource } = await import('../lib/issuer-check.mts');
      const check = await checkIssuerPublication({
        issuer, homeOrigin: `https://${d.homeHost}`, rpcUrl: localVars().RPC_URL, usv: rv.UNIVERSAL_SIGNATURE_VALIDATOR,
        fetchText: readIssuerResource,
      });
      const outcome = issuerOutcome(check);
      if (outcome.state === 'failed') throw new Error(outcome.detail);
      state.notes = [...state.notes.filter((n) => !n.startsWith('Issuer:')), `Issuer: ${check.did} — its DID document is at https://${d.homeHost}/a/${agent}/did.json and its status lists under https://${d.homeHost}/status/ (signed in the key vault, re-signed daily by the runtime's hourly cron).${outcome.state === 'waiting' ? ` Waiting: ${outcome.detail}` : ''}`];
      return outcome;
    },
  },
  // ── THE ESTATE ISSUER (Ring 0 spec 465 §6.2, docs/runbooks/connect-credential-acts.md "Builder steps") ──────────
  // Six steps and one command, run one at a time with `--only <step>`. None is in the one-click list. Each reads
  // first, does only what is missing, and says in a dry run what it would change outside this checkout
  // (estate-issuer-steps.mts `ESTATE_ISSUER_STEP_EFFECTS`). They take the town from this build's own resolution, so a
  // town from a signed descriptor works as one with a committed profile.
  'issuer-types': {
    title: 'Name every credential type on the issuer\'s facets',
    run: async () => {
      const missing = facetTypesWork(decl().issuer);
      if (!missing.length) return { state: 'done', detail: 'both facets already name every credential type the estate issues' };
      // The `issuer` step builds each facet from the estate's type table and signs and anchors what the chain lacks.
      console.log(`  facets to sign and anchor again: ${missing.join(', ')}`);
      const outcome = await steps.issuer!.run();
      const left = facetTypesWork(decl().issuer);
      if (left.length && !DRY) return { state: 'waiting', detail: `the issuer step did not publish ${left.join(', ')} yet: ${typeof outcome === 'object' ? outcome.detail : outcome ?? ''}` };
      return 'done';
    },
  },
  'issuer-revision': {
    title: 'Make the revision key and its caller in the key service',
    run: async () => {
      const vault = withEgress(az, cvm, TOWN.kms, request.id, () => ensureRevisionVault(cvm, TOWN.kms, request.id, tenantLabel), REVISION_KEY_SUFFIXES);
      if (!vault.caller) return { state: 'waiting', detail: `revision key ${vault.publicationKeyId} is in the key service; its caller is not usable: ${vault.blocked}` };
      let publicKeyJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
      if (DRY) publicKeyJwk = { kty: 'EC', crv: 'P-256', x: createHash('sha256').update('xrev').digest('base64url'), y: createHash('sha256').update('yrev').digest('base64url') };
      else {
        const token = mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-issuer-revision`);
        publicKeyJwk = (await (await import('../lib/vault-accounts.mts')).issuerPublicJwks(wranglerVars(TOML_PATHS.runtime, request.id), token, { revision: vault.keyId })).revision;
      }
      state.issuerRevision = { keyId: vault.publicationKeyId, akcsKeyId: vault.keyId, publicKeyJwk };
      save();
      return { state: 'done', detail: `revision key ${vault.publicationKeyId} and caller ${request.id}-issuer-revision. The key service signs with it only under its [revision_evidence] verifier: the operator's revision broker must be installed and pinned there.` };
    },
  },
  'issue-caller': {
    title: 'Check the credential-signing caller (the operator binds it)',
    run: async () => {
      // Binding `<estate>-issue` is the operator's own ceremony, from a pinned operator checkout, never a build job
      // (issue-operator.mts says why). This step only reads whether it is there.
      const bound = DRY ? false : readStatus(cvm, TOWN.kms, request.id).callers.includes(`${request.id}-issue`);
      if (bound) return { state: 'done', detail: `${request.id}-issue is bound; its one-hour token is renewed by the operator's ceremony` };
      return { state: 'waiting', detail: `${request.id}-issue is not bound. From the operator's pinned checkout: pnpm exec tsx scripts/estate-oneclick/issue-operator.mts /absolute/operator-profile.json (a preview), then the same with --run` };
    },
  },
  'issuer-host': {
    title: 'Install the issuer host: status mode vault, bindings, callers, both Workers',
    run: async () => {
      const d = decl();
      const pinsFile = process.env.ESTATE_ISSUER_PINS_FILE;
      if (!pinsFile && !DRY) return { state: 'waiting', detail: 'set ESTATE_ISSUER_PINS_FILE to the operator\'s public pins for this estate (estate-issuer-steps.mts `OperatorIssuerPins`)' };
      const operator = parseOperatorIssuerPins(pinsFile ? readFileSync(pinsFile, 'utf8') : JSON.stringify(dryOperatorPins()));
      if (!state.issuerRevision) return { state: 'waiting', detail: 'run issuer-revision first' };
      const rv = wranglerVars(TOML_PATHS.runtime, request.id);
      // The five tokens. Minted once, kept in the estate's custody file (0600, sealed with the build's checkpoint),
      // installed as Worker secrets. Only their digests go into settings.
      const TOKENS = { caller: 'ESTATE_MEMBERSHIP_ISSUER_TOKEN', operator: 'ESTATE_ISSUER_OPERATOR_TOKEN', sender: 'ISSUER_SENDER_TOKEN', evidence: 'REVISION_EVIDENCE_TOKEN' } as const;
      let local = localVars();
      const fresh: string[] = [];
      for (const name of Object.values(TOKENS)) if (!local[name]) fresh.push(`${name}=${randomBytes(32).toString('base64url')}`);
      if (fresh.length) {
        writeFileSync(LOCAL, `${readFileSync(LOCAL, 'utf8').replace(/\n?$/, '\n')}# the estate issuer's callers (docs/runbooks/connect-credential-acts.md)\n${fresh.join('\n')}\n`, { mode: 0o600 });
        local = localVars();
      }
      const sha = (v: string) => createHash('sha256').update(v).digest('hex');
      const plan = issuerHostPlan({
        estate: request.id, estateName: d.name ?? request.name ?? request.id, homeOrigin: `https://${d.homeHost}`, chainId: TOWN.chain.id,
        ...(TOWN.descriptor ? { descriptorEpoch: TOWN.descriptor.epoch } : {}),
        resolver: rv.PROFILE_RESOLVER ?? '', entryPoint: rv.ENTRY_POINT ?? '', issuer: d.issuer, tenantId: rv.AKCS_TENANT_ID ?? request.id,
        revision: state.issuerRevision, operator,
        tokens: { callerSha256: sha(local[TOKENS.caller]!), operatorSha256: sha(local[TOKENS.operator]!), senderSha256: sha(local[TOKENS.sender]!), evidenceSha256: sha(local[TOKENS.evidence]!) },
        vault: names.vault, runtime: names.runtime,
      });
      // 1. Settings, this estate's blocks only. A value already there under another setting stops the step.
      writeFileSync(TOML_PATHS.vault, stageIssuerHost(readFileSync(TOML_PATHS.vault, 'utf8'), plan.vault));
      writeFileSync(TOML_PATHS.runtime, stageIssuerRuntime(stageMembershipBindings(readFileSync(TOML_PATHS.runtime, 'utf8'), request.id, names.vault), plan.runtime));
      const recordJson = JSON.stringify(plan.record);
      if (JSON.stringify(d.issuer) !== recordJson) writeDecl({ ...d, issuer: plan.record });
      if (rv.ISSUER !== recordJson) setVar('runtime', 'ISSUER', recordJson);
      // 2. Secrets. The two status callers' tokens come from the key service and go to the VAULT; the runtime's own
      //    status caller is removed, because a runtime that serves the vault's lists must hold none.
      const listToken = DRY ? 'dry' : mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-issuer`);
      const revisionToken = DRY ? 'dry' : mintEstateToken(cvm, TOWN.kms, request.id, tenantLabel, `${request.id}-issuer-revision`);
      putSecret('vault', 'ISSUER_SENDER_TOKEN', local[TOKENS.sender]!);
      putSecret('vault', 'REVISION_EVIDENCE_TOKEN', local[TOKENS.evidence]!);
      putSecret('vault', 'AKCS_ISSUER_TOKEN', listToken);
      putSecret('vault', 'AKCS_ISSUER_REVISION_TOKEN', revisionToken);
      putSecret('runtime', 'ESTATE_MEMBERSHIP_ISSUER_TOKEN', local[TOKENS.caller]!);
      if (state.issuerTokenInstalled) {
        wrangler(['secret', 'delete', 'AKCS_ISSUER_TOKEN', '--env', request.id, '-c', TOML_PATHS.runtime], { input: 'y\n' });
        state.issuerTokenInstalled = false;
        save();
      }
      // 3. Both Workers. The vault first: the runtime's new bindings name its entrypoints.
      deployWorker('vault');
      deployWorker('runtime');
      if (state.done.includes('deploy')) state.deployedDigest = deployedDigest();
      state.issuerDeployed = createHash('sha256').update(recordJson).digest('hex');
      state.operatorNotes = [...state.operatorNotes.filter((n) => !n.startsWith('Estate issuer:')),
        `Estate issuer: the vault secret COMMONS_RPC_URL is the operator's to set (it carries a reader token). Add this estate to the revision broker on the operator's machine (broker.json estates[], with the operator's own rpcUrl and finalityUrl) and restart it: ${JSON.stringify(plan.broker)}. Open the enrolment with issuer-enrol.`];
      save();
      return { state: 'done', detail: 'the issuer host is installed in the vault Worker; the runtime sends its commitments and serves its lists' };
    },
  },
  'issuer-enrol': {
    title: 'Enrol the issuer at sequence 1',
    run: async () => {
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
  const files = [DECL, STATE_FILE, ...Object.values(TOML_PATHS), 'scripts/estate-shape.mts'].filter((f) => existsSync(f));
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
  if (TOWN.deployment && state.done.includes('workers-config') && (PART === 'all' || PART === 'estate')) publicFetch();
  const named = !!ONLY && ISSUER_ONLY.includes(ONLY);
  if (named && ONLY !== 'issuer-operator') {
    const effect = ESTATE_ISSUER_STEP_EFFECTS[ONLY as EstateIssuerStep];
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
    const done = id !== 'accredit' && !named && state.done.includes(id) && (id !== 'chain-access' || existsSync(LOCAL))
      && (id !== 'deploy' || state.deployedDigest === deployedDigest());
    if (id === 'deploy' && state.done.includes(id) && !done) console.log('its Worker settings changed since they were deployed — deploying again');
    if (done) { await report({ step: id, state: 'done', detail: 'already done' }); continue; }
    await report({ step: id, state: 'running' });
    try {
      const ret = (await st.run()) ?? 'done';
      const outcome = typeof ret === 'string' ? ret : ret.state;
      const detail = typeof ret === 'string' ? undefined : ret.detail;
      // The checkpoint goes out — and is CONFIRMED — before git is told the step is done. Otherwise a lost report plus
      // a later failure would leave git saying "agents: done" with no custody file anywhere to resume with.
      const cp = await checkpoint();
      // The town's parts carry their operator notes on every report (there is no handover to carry them).
      const notes = PART === 'town' || PART === 'finish' ? { operatorNotes: state.operatorNotes } : {};
      const delivered = await report({ step: id, state: outcome, ...(detail ? { detail } : {}), checkpoint: cp, ...notes }, cp ? { retries: 4 } : {});
      if (cp && SITE && !delivered && !DRY) throw new Error('the site did not confirm the custody checkpoint — stopping rather than risk losing the only copy');
      if (outcome === 'done' && id !== 'accredit' && !named) state.done.push(id);
      save();
      if (id !== 'save') persist(`estate: ${request.id} — ${id}`);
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
