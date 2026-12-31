// Cloudflare Home for estates whose Home the operator reserved. Secrets use stdin and stay on the
// single estate Worker across builds. Only public browser settings reach Next.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { getAddress } from 'viem';
import { WORKSPACES, fillIn, pairs, refusal, rename, roundTrips, standIns, templateExists, templateInputs, templateKey, type EstateFacts } from './home-template.mts';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { privateSignInHomeForChain } from '../../apps/shared/src/private-sign-in-homes.js';

type Settings = Record<string, string>;
const home = resolve('apps/home');
const binary = resolve(home, 'node_modules/.bin/wrangler');
const cfg = resolve(home, 'wrangler.local.json');
function run(args: string[], input?: string) {
  const metadata = args.includes('--json');
  try {
    return execFileSync(binary, args, { cwd:home, input, encoding:'utf8',
      stdio: ['pipe','pipe',input || metadata ? 'pipe' : 'inherit'], maxBuffer: 32*1024*1024 });
  } catch (e) {
    if (input) throw Error('Failed to install Home secrets');
    if (metadata) throw Error('Failed to inspect the deployed Home');
    throw e;
  }
}

export function homeSecrets(name: string) {
  const list = JSON.parse(run(['secret','list','--name',name])) as {name:string}[];
  return new Set(list.map(v=>v.name));
}

export function installSettings(name: string, settings: Settings) {
  // NEXT_PUBLIC_* values are embedded by Next. The contracts manifest can
  // exceed the individual Worker secret limit, and contains only public data.
  const runtime = Object.fromEntries(Object.entries(settings).filter(([k])=>!k.startsWith('NEXT_PUBLIC_')));
  if (Object.keys(runtime).length) run(['secret','bulk','--name',name], JSON.stringify(runtime));
}

type Binding = {name:string;type:string;text?:string;id?:string;service?:string;entrypoint?:string};
// Only these per-Home send caps survive a rebuild. Never export secret
// bindings or carry other live settings into the generated Wrangler file.
export function emailSendLimits(bindings: Binding[]): Settings {
  const vars: Settings = {};
  for (const name of ['SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_HOUR', 'SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_DAY']) {
    const matches = bindings.filter(b => b.type === 'plain_text' && b.name === name);
    if (!matches.length) continue;
    const text = matches[0]?.text;
    if (matches.length !== 1 || typeof text !== 'string' || !/^\d+$/.test(text.trim()) ||
        !Number.isSafeInteger(Number(text)) || Number(text) <= 0) {
      throw Error(name + ' must be a positive whole number');
    }
    vars[name] = text.trim();
  }
  return vars;
}

export function reservation(id:string,town:string,bindings:Binding[]) {
  const read=(key:string)=>bindings.find(b=>b.type==='plain_text' && b.name===key)?.text;
  const db=bindings.find(b=>b.name==='HOME_AUTH' && b.type==='d1')?.id;
  const host=read('AP_HOME_DOMAIN');
  if (!db || !host || !/^[a-z0-9.-]+$/.test(host) || read('AP_HOME_ESTATE')!==id ||
      read('AP_HOME_TOWN')!==town || read('AP_HOME_STORAGE')!=='d1') {
    throw Error('Home reservation does not match this estate, town and database');
  }
  return {host,db};
}

/**
 * The Home's generated Wrangler config, whole. Pure: the tracked template, what the live Home reserves, and what the
 * build names. The config is rebuilt from the template on every build and deployed without `--keep-vars`, so a
 * binding or a plain variable lives only if it is named here:
 *   `services`  the Home's mailbox challenge and declared private services
 *   `vars`      the declaration's release variables of the Home (estate-shape.mts `ReleaseBindings.home.vars`)
 * A declared variable may not take the name of a Worker secret: the upload would be refused, or the secret shadowed.
 */
export function homeConfig(template:Record<string,unknown>,id:string,town:string,bindings:Binding[],
    services:{binding:string;service:string}[]=[],vars:Settings={}) {
  const name=id+'-home';
  const {host,db}=reservation(id,town,bindings);
  const own=['AP_HOME_DOMAIN','AP_HOME_TOWN','AP_HOME_ESTATE','AP_HOME_STORAGE','SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_HOUR','SIGNIN_LIMIT_EMAIL_SEND_PER_ADDRESS_DAY'];
  for (const [key,value] of Object.entries(vars)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || own.includes(key) || key.startsWith('NEXT_PUBLIC_') || typeof value!=='string' || !value)
      throw Error('Invalid Home variable '+key);
    if (bindings.some(b=>b.name===key && b.type!=='plain_text')) throw Error('The Home already holds '+key+' as a secret or a binding');
  }
  const config:Record<string,unknown>={...template,name,vars:{...(template.vars as Settings), ...vars, ...emailSendLimits(bindings), AP_HOME_DOMAIN:host,AP_HOME_TOWN:town,AP_HOME_ESTATE:id},
    d1_databases:[{binding:'HOME_AUTH',database_name:name+'-auth',database_id:db}]};
  if (services.some(b=>!/^[A-Z][A-Z0-9_]*$/.test(b.binding) || !/^[a-z0-9-]{1,63}$/.test(b.service) || b.service===name || Object.hasOwn(vars,b.binding)))
    throw Error('Invalid Home service binding');
  // A rebuild cannot silently detach an enrolled Home from its original private service.
  const gate = bindings.filter(b => b.name === 'PRIVATE_AGENT_GATE');
  if (gate.length > 1 || gate.some(b => b.type !== 'service' || b.service !== id+'-private-agent' || b.entrypoint) ||
      ((gate.length || bindings.some(b => b.name === 'AP_PRIVATE_AGENT_REQUIRED')) && vars.AP_PRIVATE_AGENT_REQUIRED !== '1'))
    throw Error('The live private agent binding conflicts with the declared Home release');
  if (services.length) config.services=services.map(({binding,service})=>({binding,service}));
  checkHomeConfig(config,name);
  return {config,host};
}

async function homeSettings(id:string):Promise<Response> {
  const account=process.env.CLOUDFLARE_ACCOUNT_ID;
  const token=process.env.CLOUDFLARE_API_TOKEN;
  if(!account || !token) throw Error('Missing Cloudflare account or token');
  const base='https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/';
  return fetch(base+'scripts/'+id+'-home/settings',{headers:{authorization:'Bearer '+token},redirect:'error'});
}

/** The live Home's bindings, names and public values (Cloudflare returns no secret value). One GET. */
export async function liveHomeBindings(id:string):Promise<Binding[]> {
  const response=await homeSettings(id);
  if(!response.ok) throw Error('Reserve the Home first with ap-studio estate cloudflare ('+response.status+')');
  return ((await response.json()) as {result:{bindings:Binding[]}}).result.bindings;
}

/** The numbered pilot estates. Cloudflare from their first build, before declarations recorded the provider. */
export const apSeries=(id:string)=>/^ap[1-9][0-9]*-estate$/.test(id);

/** An express choice of Home provider, from the request or the operator. Anything else stops the build. */
export function expressHome(...said:unknown[]):'cloudflare'|'vercel'|undefined {
  const given=said.filter(v=>v!==undefined && v!==null && v!=='');
  for(const v of given) if(v!=='cloudflare' && v!=='vercel') throw Error('The Home provider is cloudflare or vercel');
  if(new Set(given).size>1) throw Error('The request and the operator name different Home providers');
  return given[0] as 'cloudflare'|'vercel'|undefined;
}

/**
 * WHICH HOME AN ESTATE GETS. Cloudflare, whatever the estate is called, unless Vercel is expressly chosen. The
 * Home's host is its passkey domain and cannot change, so there is no fallback: a Cloudflare Home that the
 * operator has not reserved (`ap-studio estate cloudflare`) stops the build at its address step.
 *   an owner's own build, or a saved Vercel project   stays as it is
 *   an estate already declared                       what its declaration says (none recorded: Vercel, but
 *                                                    Cloudflare for the numbered pilot estates)
 *   a new estate                                     Vercel only when expressly chosen, otherwise Cloudflare
 */
export function cloudHomeChosen(o:{id:string;own:boolean;vercelProjectId?:string;
    declared?:{homeProvider?:string}|null;express?:'cloudflare'|'vercel'}):boolean {
  if(o.own || o.vercelProjectId) return false;
  if(o.declared) {
    const was=o.declared.homeProvider==='cloudflare' || (!o.declared.homeProvider && apSeries(o.id));
    if(o.express && (o.express==='cloudflare')!==was) throw Error('Refusing a change of Home provider');
    return was;
  }
  return o.express!=='vercel';
}

export async function prepareCloudflare(id:string,town:string,expected?:string,services:{binding:string;service:string}[]=[],vars:Settings={}) {
  const {config,host}=homeConfig(JSON.parse(readFileSync(resolve(home,'wrangler.jsonc'),'utf8')),id,town,await liveHomeBindings(id),services,vars);
  if(expected && expected!==host) throw Error('Refusing a change of passkey domain');
  writeFileSync(cfg,JSON.stringify(config),{mode:0o600});
  run(['d1','execute','HOME_AUTH','--remote','--config',cfg,'--file','app/_lib/broker.sql','--yes']);
  return host;
}

// Account-first entry needs the estate's own private gate. Only opt in the
// reviewed Cloudflare builds. Google readiness is checked at request time.
export function signInBuildInputs(cloud: boolean, estate: string, host: string, chainId: number): Settings {
  const home = privateSignInHomeForChain(chainId);
  if (cloud && (estate === 'ap1-estate' || estate === 'ap3-estate') &&
      home?.estate === estate && home.iss === 'https://' + host) {
    return { NEXT_PUBLIC_CREDENTIAL_METHODS: 'google,email,wallet', NEXT_PUBLIC_ACCOUNT_FIRST_HOME: '1',
      // Spec 471: apps before deployment. Each of these estates' private gates lists them (`PRIVATE_APPS`).
      NEXT_PUBLIC_RESERVED_APPS: '1' };
  }
  return { NEXT_PUBLIC_CREDENTIAL_METHODS: 'email' };
}

/**
 * THE HOME'S PUBLIC BUILD INPUTS, held to the estate's record (`estates/<id>.home-build.json`). Next writes every
 * `NEXT_PUBLIC_*` value into the browser code at build time, and the three `DEMO_*_URL` values into its rewrites, so a
 * build that lacks one silently ships another estate's default (the Home MCP delegates fall back to the first
 * estate's). Nothing live can be read back to compare, so the record is the comparison: a build may add an input, and
 * may not drop or change a recorded one. To change one on purpose, edit the record in the same change.
 */
export const HOME_BUILD_URLS = ['DEMO_A2A_URL','DEMO_EDGE_URL','DEMO_MCP_URL'] as const;
export const homeBuildFile = (id:string) => 'estates/'+id+'.home-build.json';
export const homeBuildInputs = (params:Settings):Settings => Object.fromEntries(Object.entries(params)
  .filter(([key,value])=>(key.startsWith('NEXT_PUBLIC_') || (HOME_BUILD_URLS as readonly string[]).includes(key)) && value!=null && value!=='')
  .sort(([a],[b])=>a<b?-1:a>b?1:0));
export function checkHomeBuildInputs(recorded:Settings|undefined, params:Settings) {
  const inputs=homeBuildInputs(params);
  if (Object.keys(inputs).some(k=>/PRIVATE|SECRET|TOKEN|_KEY$/.test(k))) throw Error('A Home build input is named like a secret');
  if (!recorded) return {inputs,added:Object.keys(inputs)};
  const dropped=Object.keys(recorded).filter(k=>!Object.hasOwn(inputs,k));
  const changed=Object.keys(recorded).filter(k=>Object.hasOwn(inputs,k) && inputs[k]!==recorded[k]);
  if (dropped.length || changed.length) throw Error('The Home build differs from its recorded public inputs'+
    (dropped.length ? '; missing: '+dropped.join(', ') : '')+(changed.length ? '; changed: '+changed.join(', ') : '')+
    '. Fix the build\'s inputs, or change the record on purpose');
  return {inputs,added:Object.keys(inputs).filter(k=>!Object.hasOwn(recorded,k))};
}

// Signed sign-in mail uses redirect:'error'. Workers reject the request before
// delivery if this option is disabled, even when the Home itself is healthy.
function requireRedirectError(flags:unknown, source:string) {
  if (!Array.isArray(flags) || !flags.includes('fetch_redirect_error') || flags.includes('no_fetch_redirect_error'))
    throw Error(source+' must enable fetch_redirect_error for signed Home email');
}

export function checkHomeConfig(config:{name?:string;compatibility_flags?:unknown;vars?:Settings;services?:{binding:string;service:string;entrypoint?:string}[]}, name:string) {
  if (config?.name!==name) throw Error('Generated Home config belongs to a different Worker');
  requireRedirectError(config.compatibility_flags,'Generated Home config');
  const gate = config.services?.filter(b => b.binding === 'PRIVATE_AGENT_GATE') ?? [];
  const required = config.vars?.AP_PRIVATE_AGENT_REQUIRED;
  if ((gate.length || required !== undefined) && (required !== '1' || gate.length !== 1 || gate[0]!.entrypoint ||
      !name.endsWith('-home') || gate[0]!.service !== name.slice(0,-5)+'-private-agent'))
    throw Error('A private Home requires AP_PRIVATE_AGENT_REQUIRED=1 and its own PRIVATE_AGENT_GATE');
}

const versionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function checkHomeDeployment(name:string, output:string|null, inspect:(args:string[])=>string=run) {
  // A settings-only update has no deploy output and can run in a fresh checkout.
  const expected = output===null ? null : /^Current Version ID:[ \t]*(\S+)\s*$/mi.exec(stripVTControlCharacters(output))?.[1];
  if (expected!==null && !versionId.test(expected ?? '')) throw Error('Missing Home version ID after deploy');
  // Never print provider metadata, which may include bindings and account details.
  function read(...args:string[]) {
    try { return JSON.parse(inspect([...args,'--name',name,'--json'])); }
    catch { throw Error('Could not read deployed Home metadata'); }
  }
  const versions = read('deployments','status')?.versions;
  const id = versions?.[0]?.version_id;
  if (!Array.isArray(versions) || versions.length!==1 || typeof id!=='string' || !versionId.test(id) ||
      (expected!==null && expected!==id) || versions[0].percentage!==100)
    throw Error('The new Home version is not serving all traffic');
  const version = read('versions','view',id);
  if (version?.id!==id) throw Error('Unexpected Home version in Cloudflare response');
  requireRedirectError(version.resources?.script_runtime?.compatibility_flags,'Deployed Home');
  return id;
}

/**
 * What a Home build is made from, as one digest: the commit, every uncommitted change to tracked files, every
 * untracked file's name, size and time, and the public inputs. Null outside a git checkout (the build then always runs).
 */
export function homeBuildStamp(inputs: Settings, git:(args:string[])=>string = (args)=>execFileSync('git',args,{encoding:'utf8',maxBuffer:1<<28})): string|null {
  try {
    const untracked = git(['ls-files','--others','--exclude-standard','--','apps','deployments']).split('\n').filter(Boolean)
      .filter(p=>!/(^|\/)wrangler[^/]*\.(toml|json|jsonc)$/.test(p) && !p.includes('/estate-rules/'))
      .map(p=>{ try { const st=statSync(p); return p+':'+st.size+':'+st.mtimeMs; } catch { return p; } });
    // Each Worker's wrangler file carries the estates' sections, which the commissioning steps edit: no Home build reads them.
    // The folders a Home build reads, as git names their content: a commit that changes only scripts or documents
    // leaves a built Home (and the template) good.
    const source = git(['rev-parse','HEAD:apps','HEAD:deployments','HEAD:pnpm-lock.yaml','HEAD:package.json']).trim();
    const diff = git(['diff','HEAD','--','apps','deployments','pnpm-lock.yaml','package.json',':(exclude,glob)**/wrangler*.toml',':(exclude,glob)**/wrangler*.json*']);
    return createHash('sha256').update(JSON.stringify([source,diff,untracked,inputs])).digest('hex');
  } catch { return null; }
}

/** Where built templates are kept: outside every checkout, so a fresh one finds them. */
export const templateHome = () => process.env.AP_HOME_TEMPLATES ?? resolve(homedir(), '.cache', 'ap-home-templates');

/** This estate's Home from the template, in `out`. Null when it is there; otherwise why it is not (the caller builds from source). */
export function fillFromTemplate(name: string, inputs: Settings, out: string, build: (inputs: Settings) => void): string | null {
  const id = name.endsWith('-home') ? name.slice(0, -5) : '', chain = Number(inputs.NEXT_PUBLIC_CHAIN_ID);
  const addresses = ['NEXT_PUBLIC_HOME_MCP_ACT_DELEGATE', 'NEXT_PUBLIC_HOME_MCP_DELEGATE', 'NEXT_PUBLIC_INTERACTIONS_SERVICE_SA'].map((k) => inputs[k]).filter((a): a is string => !!a);
  if (!id || !Number.isSafeInteger(chain) || !inputs.NEXT_PUBLIC_CONNECT_DOMAIN || !inputs.NEXT_PUBLIC_BRAND_NAME || !inputs.NEXT_PUBLIC_ESTATE_NAME) return 'this estate\'s inputs do not name its id, chain, host and names';
  if (new Set(addresses.map((a) => a.toLowerCase())).size !== addresses.length) return 'two of its addresses are the same';
  const facts: EstateFacts = { id, homeHost: inputs.NEXT_PUBLIC_CONNECT_DOMAIN, brand: inputs.NEXT_PUBLIC_BRAND_NAME, estateName: inputs.NEXT_PUBLIC_ESTATE_NAME, addresses,
    ...(inputs[WORKSPACES] ? { workspaces: inputs[WORKSPACES] } : {}) };
  const no = refusal(facts);
  if (no) return 'the template cannot stand in for ' + no;
  const stand = standIns(getAddress, addresses.length), list = pairs(facts, stand, chain), t = templateInputs(inputs, facts, stand, chain);
  const off = roundTrips(inputs, t, list, facts, chain);
  if (off) return 'filling the template in would not give back ' + off;
  const source = homeBuildStamp({});
  if (!source) return 'this is not a git checkout, so the source cannot be told apart';
  const dir = resolve(templateHome(), templateKey(source, t));
  if (!templateExists(dir)) {
    console.log('Building the Home template for this source and town (once; estates after this one are filled in from it)');
    rmSync(out, { recursive: true, force: true });
    build(t);
    mkdirSync(templateHome(), { recursive: true });
    const staging = dir + '.building-' + process.pid;
    rmSync(staging, { recursive: true, force: true }); cpSync(out, staging, { recursive: true });
    rmSync(dir, { recursive: true, force: true }); renameSync(staging, dir);
  } else console.log('The Home template for this source and town is on disk: filling it in');
  const r = fillIn(dir, out, list, stand);
  if (r.left.length) { rmSync(out, { recursive: true, force: true }); return 'a stand-in was left in ' + r.left.slice(0, 3).join(', '); }
  const renamed = rename(dir, out);
  console.log(`Filled in: ${r.changed} files, ${r.recounted} counted texts, ${Object.keys(renamed).length} files renamed after their content`);
  return null;
}

export function deployCloudflare(name: string, params: Settings) {
  // Every public build input comes from `params` and nothing from this process: a DEMO_*_URL exported in the
  // operator's shell would otherwise build another estate's addresses into this Home.
  const allowed = ['PATH','HOME','CI','PNPM_HOME','TMPDIR'];
  const build = (inputs: Settings) => execFileSync(resolve(home,'node_modules/.bin/opennextjs-cloudflare'), ['build'], {
    cwd:home,env:{ ...Object.fromEntries(Object.entries(process.env).filter(([key])=>allowed.includes(key))), ...inputs, NODE_OPTIONS:'--max-old-space-size=5120', NEXT_TELEMETRY_DISABLED:'1', AP_HOME_STORAGE:'d1' },
    stdio:'inherit',
  });
  const out = resolve(home,'.open-next');
  // BUILT ONCE, FILLED IN (home-template.mts). The Home is built with a stand-in for each value that is this
  // estate's own, kept under the digest of its source and its other inputs, and this estate's Home is that build
  // with its values filled in: seconds, where a build is minutes. Anything the filling cannot vouch for (a value of
  // a shape it does not know, a stand-in left over) and the Home is built from source, as before.
  // ESTATE_HOME_BUILD=source builds from source regardless.
  const filled = process.env.ESTATE_HOME_BUILD === 'source' ? 'asked for a build from source' : fillFromTemplate(name, homeBuildInputs(params), out, build);
  if (filled !== null) {
    console.log('The Home is built from source: ' + filled);
    // THE BUILD IS REUSED when nothing it reads has changed: a step that adds a binding or a setting deploys it again.
    const stamp = resolve(out,'.estate-build-stamp'), now = homeBuildStamp(homeBuildInputs(params));
    if (now && existsSync(stamp) && existsSync(resolve(out,'worker.js')) && readFileSync(stamp,'utf8')===now)
      console.log('The Home build on disk is for this source and these inputs: deploying it without building again');
    else {
      rmSync(stamp,{force:true});
      build(homeBuildInputs(params));
      if (now) writeFileSync(stamp,now);
    }
  }
  checkHomeConfig(JSON.parse(readFileSync(cfg,'utf8')),name);
  // No dry run first: a deploy that Cloudflare refuses changes nothing, and the rehearsal bundled the Home a second time.
  const output=run(['deploy','--config',cfg,'--name',name]);
  console.log('Verified Home version '+checkHomeDeployment(name,output));
}

export async function waitForHome(host: string) {
  const origin = 'https://'+host;
  for (let i=0; i<30; i++) {
    const r = await fetch(origin+'/.well-known/openid-configuration',{redirect:'error',signal:AbortSignal.timeout(8000)}).catch(()=>null);
    if (r?.ok && (await r.json() as {issuer:string}).issuer === origin) return;
    await new Promise(ok=>setTimeout(ok,3000));
  }
  throw Error('The deployed Home did not confirm its own issuer');
}
