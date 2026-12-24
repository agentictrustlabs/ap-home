import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync,constants,fstatSync,mkdtempSync,openSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,relative,resolve } from 'node:path';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import type { InstallationPlan } from './estate-publication.mts';

export function publicationConfig(p:InstallationPlan) {
  return {name:p.pins.service,main:'./apps/agent-runtime/src/estate-publication-worker.ts',
    compatibility_date:'2026-06-01',compatibility_flags:['nodejs_compat'],
    workers_dev:false,preview_urls:false,routes:[],vars:{INSTALLATION:p.installation},
    vpc_services:[{binding:'PUBLICATION_VPC',service_id:p.pins.vpcServiceId}]};
}

function callerFile(path:string,out:string) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    if (!stat.isFile() || stat.uid!==process.getuid?.() || (stat.mode&0o077)!==0 || stat.size>1024)
      throw Error('unsafe_publisher_caller_file');
    const input=JSON.parse(readFileSync(fd,'utf8'));
    if (Object.keys(input).join()!=='PUBLICATION_CALLER' || typeof input.PUBLICATION_CALLER!=='string' ||
        !/^[\w-]{43,128}$/.test(input.PUBLICATION_CALLER)) throw Error('invalid_publisher_caller_file');
    writeFileSync(out,JSON.stringify(input),{mode:0o600,flag:'wx'});
  } finally { closeSync(fd); }
}

type InstallOptions={
  approve:string;
  callerFile:string;
  get:(path:string)=>Promise<any>;
  verify:(version:string,moduleHash:string)=>Promise<void>;
};

export async function installPublisher(plan:InstallationPlan,run?:InstallOptions) {
  const root=process.cwd();
  const folder=mkdtempSync(join(tmpdir(),'estate-publisher-'));
  const config=publicationConfig(plan);
  const {name,main,compatibility_date,compatibility_flags,...env}=config;
  const key='split';
  try {
    // One explicitly named, private Worker. The fixed source is always built
    // from the same checkout as the deploy guard. No caller enters preview.
    writeFileSync(join(folder,'package.json'),JSON.stringify({name,private:true}));
    writeFileSync(join(folder,'wrangler.toml'),[
      'name = '+JSON.stringify(name),'main = '+JSON.stringify(relative(folder,resolve(main))),
      'compatibility_date = '+JSON.stringify(compatibility_date),'compatibility_flags = '+JSON.stringify(compatibility_flags),
      'workers_dev = false','preview_urls = false','routes = []','[env.split]',
      'name = '+JSON.stringify(name),'workers_dev = false','preview_urls = false','routes = []','[env.split.vars]',
      'INSTALLATION = '+JSON.stringify(env.vars.INSTALLATION),'[[env.split.vpc_services]]',
      'binding = "PUBLICATION_VPC"','service_id = '+JSON.stringify(plan.pins.vpcServiceId),'',
    ].join('\n'));
    const build=(args:string[])=>{
      const result=spawnSync(process.execPath,[join(root,'scripts/wrangler-deploy.mjs'),'--env',key,...args],
        {cwd:folder,env:{...process.env,WRANGLER_SEND_METRICS:'false',CI:'true',PATH:join(root,'node_modules/.bin')+':'+process.env.PATH},
          timeout:120000,stdio:'pipe'});
      if(result.status!==0) throw Error('private_worker_build_or_install_failed');
    };
    build(['--dry-run','--outdir','compiled']);
    const moduleHash=createHash('sha256').update(readFileSync(join(folder,'compiled','estate-publication-worker.js'))).digest('hex');
    const approval=credentialDigestOf({installation:plan.installation,config,moduleHash});
    const report={name,approval,moduleHash};
    if(!run)return {...report,state:'preview'};
    if(run.approve!==approval)throw Error('private_worker_approval_changed');
    if(spawnSync(process.execPath,['scripts/guard-deploy.mjs'],{stdio:'pipe'}).status!==0)throw Error('deploy_guard_refused');
    const scripts=await run.get('scripts');
    if(!Array.isArray(scripts)||scripts.some(s=>s.id===name))throw Error('private_worker_already_exists');
    const file=join(folder,'caller.json');
    callerFile(run.callerFile,file);
    build(['--secrets-file',file]);
    const latest=await run.get('scripts/'+name+'/deployments');
    const version=latest.deployments[0]?.versions[0]?.version_id;
    if(!version)throw Error('unconfirmed_private_deployment');
    await run.verify(version,moduleHash);
    return {...report,version,state:'installed'};
  } finally {rmSync(folder,{recursive:true,force:true});}
}
