// THE RELEASE SIGNER'S PROCESS (release-signer.ts; Ring 0 spec 465 §6.2.3, the direct arrangement).
//
// ONE process on the operator's host for every estate on a key service. It listens on loopback, plain HTTP, on the
// port reserved for it (`releaseSignerPort`); the estates' signer Workers reach it through one shared private
// network service. It signs with two managed keys that only this host's assigned identity can use, so no private
// key is in a file or in this process. It holds no key-service caller.
//
// It runs as its own user. Its paths are the operator's installation and can be set by environment:
//   $RELEASE_POLICY_DIR   default /etc/ap-issuance-release
//   $RELEASE_FILE         default release.json (the configuration's file name in that directory)
//
// release.json (0600, public values only):
//   { evidence: { issuer, audience, managed: { keyUrl, clientId, publicKeyJwk } },
//     revision: { issuer, audience, managed: { keyUrl, clientId, publicKeyJwk } },
//     estates:  [ one row per estate: release-signer.ts `ReleaseEstateRow` ],
//     presenters: [ optional, one per estate that signs presentations: `ReleasePresenterRow` ] }
//
// Adding an estate: append its row and `systemctl reload` (SIGHUP). A reload takes new rows and nothing else: a
// file that does not parse, or that names another issuer, audience or key, is refused and the running rows stay.
//
//   --check            parse the configuration and exit (systemd runs it before each start and each reload)
//   --probe <estate>   print one probe token for that estate's facet and exit (release-signer.ts `releaseProbe`):
//                      the operator's negative test of the key service's tenant scope. Redirect it to a file.
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {releaseSignerPort} from '../issuer-publication-stations.js';
import {createManagedEs256} from './managed-es256.js';
import {RELEASE_SIGNER_ORIGIN,createReleaseSigner,releaseProbe,releaseSignerConfig,releaseSignerRequest,reloadedReleaseConfig,type ReleaseSigner,type ReleaseSignerConfig,type ReleaseSignerPorts} from './release-signer.js';

process.umask(0o077);
const dir=process.env.RELEASE_POLICY_DIR??'/etc/ap-issuance-release';
const file=process.env.RELEASE_FILE??'release.json';
function check(ok:unknown):asserts ok { if(!ok) throw Error('release_not_configured'); }
check(isAbsolute(dir) && /^[\w.-]{1,64}\.json$/.test(file));

type Managed={keyUrl:string;clientId:string;publicKeyJwk:{kty:string;crv:string;x:string;y:string}};
type Authority={issuer:string;audience:string;managed:Managed};
const exact=(v:unknown,want:string)=>!!v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).sort().join()===want;
/** The file: the two authorities with their managed keys, and the rows. The managed key's public half is the one the
 *  tokens' `kid` is made from and the one the key service pins. */
function load():{config:ReleaseSignerConfig;managed:{evidence:Managed;revision:Managed}} {
  const raw=JSON.parse(readFileSync(join(dir,file),'utf8')) as {evidence:Authority;revision:Authority;estates:unknown;presenters?:unknown};
  check(exact(raw,'estates,evidence,revision')||exact(raw,'estates,evidence,presenters,revision'));
  for(const a of [raw.evidence,raw.revision]) check(exact(a,'audience,issuer,managed') && exact(a.managed,'clientId,keyUrl,publicKeyJwk'));
  const authority=(a:Authority)=>({issuer:a.issuer,audience:a.audience,publicKeyJwk:a.managed.publicKeyJwk});
  const config=releaseSignerConfig({evidence:authority(raw.evidence),revision:authority(raw.revision),estates:raw.estates,...(raw.presenters===undefined?{}:{presenters:raw.presenters})});
  // Two managed keys, never one key under two names.
  check(raw.evidence.managed.keyUrl!==raw.revision.managed.keyUrl);
  return {config,managed:{evidence:raw.evidence.managed,revision:raw.revision.managed}};
}
const started=load();
// `createManagedEs256` checks the key address, the identity and the public half, and verifies each signature under
// that public half before it is used.
const ports:ReleaseSignerPorts={now:()=>Math.floor(Date.now()/1000),
  evidence:createManagedEs256(started.managed.evidence),revision:createManagedEs256(started.managed.revision)};
if(process.argv[2]==='--check') process.exit(0);
if(process.argv[2]==='--probe') {
  const estate=process.argv[3];
  check(typeof estate==='string' && /^[a-z][a-z0-9-]{1,30}$/.test(estate) && process.argv.length===4);
  process.stdout.write(await releaseProbe(started.config,ports,estate)+'\n');
  process.exit(0);
}
check(process.argv.length===2);
let running=started.config;
let signer:ReleaseSigner=createReleaseSigner(running,ports);
process.on('SIGHUP',()=>{
  try {
    const next=reloadedReleaseConfig(running,load().config);
    signer=createReleaseSigner(next,ports);
    running=next;
    console.warn(JSON.stringify({kind:'release_signer_reloaded',estates:next.estates.length}));
  } catch {
    // The running rows stay. Nothing of the file is logged.
    console.warn(JSON.stringify({kind:'release_signer_reload_refused'}));
  }
});
createServer({requestTimeout:20000,headersTimeout:5000},async(req,res)=>{
  let answer:Response;
  try {
    const chunks:Buffer[]=[];
    let length=0;
    for await(const chunk of req) {
      length+=chunk.length;
      if(length>8192) throw Error('too long');
      chunks.push(chunk);
    }
    // Only what the signer reads goes on: the method, the path, the content type and the caller's own header. The
    // private link's other headers are not the caller's and are not consulted.
    const header=(name:string)=>{const v=req.headers[name]; return typeof v==='string'?v:'';};
    answer=await releaseSignerRequest(new Request(RELEASE_SIGNER_ORIGIN+(req.url??'/'),{method:req.method??'GET',
      headers:{'content-type':header('content-type'),'x-ap-authorization':header('x-ap-authorization')},
      ...(req.method==='POST'?{body:Buffer.concat(chunks)}:{})}),()=>signer);
  } catch {
    answer=Response.json({error:'release_refused'},{status:403,headers:{'cache-control':'no-store'}});
  }
  res.writeHead(answer.status,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'}).end(await answer.text());
}).listen(releaseSignerPort,'127.0.0.1');
