// Cloudflare Home for new AP-series estates. Secrets use stdin and stay on the
// single estate Worker across builds. Only public browser settings reach Next.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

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

type Binding = {name:string;type:string;text?:string;id?:string};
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

/** `services`: the Home's private service bindings (the mailbox challenge Worker, `MAILBOX_CHALLENGE`). The
 *  generated config is rebuilt from the template on every build, so a binding lives only if the build names it. */
export async function prepareCloudflare(id:string,town:string,expected?:string,services:{binding:string;service:string}[]=[]) {
  const name=id+'-home';
  const account=process.env.CLOUDFLARE_ACCOUNT_ID;
  const token=process.env.CLOUDFLARE_API_TOKEN;
  if(!account || !token) throw Error('Missing Cloudflare account or token');
  const base='https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/';
  const response=await fetch(base+'scripts/'+name+'/settings',{headers:{authorization:'Bearer '+token},redirect:'error'});
  if(!response.ok) throw Error('Reserve the Home first with ap-studio estate cloudflare ('+response.status+')');
  const {bindings}=((await response.json()) as {result:{bindings:Binding[]}}).result;
  const {host,db}=reservation(id,town,bindings);
  if(expected && expected!==host) throw Error('Refusing a change of passkey domain');
  const config=JSON.parse(readFileSync(resolve(home,'wrangler.jsonc'),'utf8'));
  Object.assign(config,{name,vars:{...config.vars, ...emailSendLimits(bindings), AP_HOME_DOMAIN:host,AP_HOME_TOWN:town,AP_HOME_ESTATE:id},
    d1_databases:[{binding:'HOME_AUTH',database_name:name+'-auth',database_id:db}]});
  if (services.some(b=>!/^[A-Z][A-Z0-9_]*$/.test(b.binding) || !/^[a-z0-9-]{1,63}$/.test(b.service) || b.service===name))
    throw Error('Invalid Home service binding');
  if (services.length) config.services=services.map(({binding,service})=>({binding,service}));
  checkHomeConfig(config,name);
  writeFileSync(cfg,JSON.stringify(config),{mode:0o600});
  run(['d1','execute','HOME_AUTH','--remote','--config',cfg,'--file','app/_lib/broker.sql','--yes']);
  return host;
}

// Signed sign-in mail uses redirect:'error'. Workers reject the request before
// delivery if this option is disabled, even when the Home itself is healthy.
function requireRedirectError(flags:unknown, source:string) {
  if (!Array.isArray(flags) || !flags.includes('fetch_redirect_error') || flags.includes('no_fetch_redirect_error'))
    throw Error(source+' must enable fetch_redirect_error for signed Home email');
}

export function checkHomeConfig(config:{name?:string;compatibility_flags?:unknown}, name:string) {
  if (config?.name!==name) throw Error('Generated Home config belongs to a different Worker');
  requireRedirectError(config.compatibility_flags,'Generated Home config');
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

export function deployCloudflare(name: string, params: Settings) {
  const allowed = ['PATH','HOME','CI','PNPM_HOME','TMPDIR','DEMO_A2A_URL','DEMO_EDGE_URL','DEMO_MCP_URL'];
  const env = Object.fromEntries(Object.entries({...process.env,...params}).filter(([key])=>allowed.includes(key)||key.startsWith('NEXT_PUBLIC_') && Object.hasOwn(params,key)));
  execFileSync(resolve(home,'node_modules/.bin/opennextjs-cloudflare'), ['build'], {
    cwd:home,env:{ ...env, NODE_OPTIONS:'--max-old-space-size=5120', NEXT_TELEMETRY_DISABLED:'1', AP_HOME_STORAGE:'d1' },
    stdio:'inherit',
  });
  checkHomeConfig(JSON.parse(readFileSync(cfg,'utf8')),name);
  run(['deploy','--config',cfg,'--dry-run']);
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
