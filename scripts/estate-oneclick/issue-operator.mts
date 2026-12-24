// Run from an operator-owned, pinned ap-home checkout, never from the estate
// branch in a build job. No caller credential enters an argument, log or file.
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { azArgs, retryWhileBusy, type CvmRun } from './kms.mts';
import { loadTown } from './town.mts';
import { ISSUE_SECRET, issuePlan, issueRuntime, renewIssueCaller, type IssueTarget } from './issue-caller.mts';

function need(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error('Estate issuance refused. '+reason);
}

// VM Run Command retains stdout. Seal the one-hour pilot bearer to an
// ephemeral transport recipient inside the operator process before returning it.
export function sealedLease(run:CvmRun, command:string) {
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:4096});
  const publicPem=publicKey.export({type:'spki',format:'pem'}).toString();
  const out=run(command+` | openssl pkeyutl -encrypt -pubin -inkey <(cat <<'PUBLIC'
${publicPem}PUBLIC
) -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 | openssl base64 -A | sed 's/^/LEASE /'`,{secret:true});
  const sealed=/^LEASE ([a-zA-Z0-9+/]{683}=)\s*$/m.exec(out)?.[1];
  need(sealed,'The operator did not return a sealed lease.');
  return privateDecrypt({key:privateKey,oaepHash:'sha256'},Buffer.from(sealed,'base64')).toString().trim();
}

export function runtimeOperator(target:IssueTarget, apiToken:string, send=fetch) {
  const plan=issuePlan(target);
  const base='https://api.cloudflare.com/client/v4/accounts/'+target.accountId+'/workers/scripts/'+plan.runtime;
  const call=async (path:string,token?:string)=>{
    const res=await send(base+path,{
      redirect:'error',signal:AbortSignal.timeout(20_000),
      headers:{authorization:'Bearer '+apiToken,'content-type':'application/json'},
      ...(token ? {method:'PUT',body:JSON.stringify({name:ISSUE_SECRET,type:'secret_text',text:token})}:{}),
    });
    need(res.ok && !res.redirected,'Worker binding request failed.');
    const data=await res.json();
    need(data.success===true && data.result,'Worker binding was not confirmed.');
    return data.result;
  };
  return {
    async runtime(installed:boolean){
      const active=(await call('/deployments')).deployments?.[0]?.versions;
      need(active?.length===1 && active[0].percentage===100 && /^[a-f0-9-]{36}$/.test(active[0].version_id),
        'Require one active runtime version.');
      const version=await call('/versions/'+active[0].version_id);
      return issueRuntime(target,'0x'+version.resources.script.etag,version.resources.bindings,installed);
    },
    async install(token:string){
      const updated=await call('/secrets',token);
      need(updated.name===ISSUE_SECRET && updated.type==='secret_text','Issue secret write unconfirmed.');
    },
  };
}

async function main() {
  const [file,apply,...extra]=process.argv.slice(2);
  need(file && isAbsolute(file) && (!apply || apply==='--run') && !extra.length,
    'Usage: issue-operator.mts /absolute/operator-profile.json [--run]');
  const stat=lstatSync(file);
  need(stat.isFile() && (stat.mode & 0o022)===0 && [0,process.getuid!()].includes(stat.uid),
    'Use a protected operator profile.');
  const profile=JSON.parse(readFileSync(file,'utf8'));
  const {target,revision,akcsSha256,pins}=profile;
  need(Object.keys(profile).sort().join(' ')==='akcsSha256 pins revision target' &&
       /^[a-f0-9]{40}$/.test(revision) && /^[a-f0-9]{64}$/.test(akcsSha256) && pins?.[target.town],
    'Pin the operator revision, AKCS release and town accreditation.');
  const plan=issuePlan(target);
  if (!apply) return console.log(JSON.stringify({preview:true,...plan}));
  need(!process.env.CI && !process.env.GITHUB_ACTIONS && !process.env.TOWN_PROFILE_FILE,
    'Use the protected town operator checkout.');
  const cwd=fileURLToPath(new URL('../../',import.meta.url));
  const env={HOME:process.env.HOME,PATH:process.env.PATH,AZURE_CONFIG_DIR:process.env.AZURE_CONFIG_DIR};
  const exec=(cmd:string,args:string[])=>execFileSync(cmd,args,
    {cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:180_000,env});
  need(exec('git',['rev-parse','HEAD']).trim()===revision &&
    !exec('git',['status','--porcelain','--untracked-files=normal']).trim(),'Use the clean pinned release.');
  const cf=process.env.CLOUDFLARE_API_TOKEN;
  need(cf && cf.trim()===cf,'Missing operator Cloudflare credentials.');
  const {kms}=loadTown('faithchain');
  const run:CvmRun=retryWhileBusy((script:string)=>exec('az',azArgs(kms,`bash -eo pipefail <<'ISSUE_OPERATOR'
pid="$(systemctl show akcs.service --property=MainPID --value)"
test "$pid" -gt 1
test "$(sha256sum "/proc/$pid/exe" | cut -d' ' -f1)" = "${akcsSha256}"
test "$(sha256sum "$(type -P akcs)" | cut -d' ' -f1)" = "${akcsSha256}"
${script}
ISSUE_OPERATOR`)));
  const result=await renewIssueCaller(target,kms,{run,lease:cmd=>sealedLease(run,cmd),
    ...runtimeOperator(target,cf),pins:JSON.stringify(pins)});
  console.log(JSON.stringify(result));
}

if (process.argv[1]===fileURLToPath(import.meta.url)) main().catch(error=>{
  // Shell errors can contain arguments and subprocess output. Never forward them.
  console.error(error instanceof Error && error.message.startsWith('Estate issuance refused. ')
    ? error.message : 'Estate issuance unavailable. Verify operator access, release pins and custody service health.');
  process.exitCode=1;
});
