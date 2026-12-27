// The estate station's private authority process (Ring 0 spec 465 §6.2.3). It
// runs on the custody-side host beside the email and naming stations, as its
// own process with its own policy directory, ledger, caller and token exchange.
// One route: `/v1/estate-authority/issue`, on the loopback port reserved for
// estate evidence. Its one caller is the estate authority Worker, over the
// installation's private network service.
//
// It holds what no Worker holds: the managed evidence key, the station's
// exchange bearer for the estate's tenant on the isolated key-service
// listener, and its own reader of the estate's chain. For each request it
// checks the badge, custody or the mailbox receipt, and both wires again
// (estate-evidence-broker.ts), then asks the listener for the one issuing
// signature and returns only that.
//
// It runs as its own user. Its paths are the operator's installation and can be set by environment:
//   $ESTATE_POLICY_DIR      default /etc/ap-estate-authority
//   $ESTATE_AUTHORITY_FILE  default authority.json (the configuration's file name in that directory)
//   $ESTATE_LEDGER          default /var/lib/ap-estate-authority/authority.db (`--initialize` creates it, once)
// systemd runs `--check` before each start.
//
// Files in the policy directory (0600, read at start; callers.json at each call):
//   authority.json  { pins, workload, chain: { finalityUrl, epoch? } }
//   callers.json    [{ role: "issue", tokenHash, validFrom, expiresAt }]  (1 or 2: rotation)
//   exchange.token  this process's bearer at the estate exchange's `vc` path (pilot workload mode only)
//   rpc.url         this host's own reader of the estate's chain
import {createServer} from 'node:http';
import {createHash,timingSafeEqual} from 'node:crypto';
import {openSync,closeSync,readFileSync,statSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {finalitySource,jsonRpc,pinnedChainPort} from '../../../vault/src/verified-chain.js';
import {estateAuthorityPort} from '../issuer-publication-stations.js';
import {privateEmailCustody} from './email-private-custody.js';
import {emailWorkload,estateCaller,estateExchange,origin,pilotExchange,pinWorkloadOrigin,requireBroker as check,time,workloadConfig} from './email-workload.js';
import {createEstateEvidenceBroker,estateEvidencePins} from './estate-evidence-broker.js';
import {evidenceLedger} from './ledger.js';
import {issueBindings} from './name-broker.js';
import {custodyAtVerifiedHead} from './operator-chain.js';

process.umask(0o077);
const dir=process.env.ESTATE_POLICY_DIR??'/etc/ap-estate-authority';
const dbPath=process.env.ESTATE_LEDGER??'/var/lib/ap-estate-authority/authority.db';
const configFile=process.env.ESTATE_AUTHORITY_FILE??'authority.json';
check(/^[\w.-]{1,64}\.json$/.test(configFile));
check(isAbsolute(dir)&&isAbsolute(dbPath));
if(process.argv[2]==='--initialize') {
  closeSync(openSync(dbPath,'wx',0o600));
  const db=new DatabaseSync(dbPath);
  evidenceLedger(db,true);
  db.close();
  process.exit(0);
}
const read=(file:string)=>readFileSync(join(dir,file),'utf8').trim();
const config=()=>z.strictObject({pins:estateEvidencePins,workload:workloadConfig,
  chain:z.strictObject({finalityUrl:origin,epoch:z.string().min(1).max(128).optional()})}).parse(JSON.parse(read(configFile)));
const callers=z.array(z.strictObject({role:z.literal('issue'),tokenHash:z.string().regex(/^[a-f0-9]{64}$/),
  validFrom:time,expiresAt:time})).min(1).max(2);
function lease(raw:string|undefined) {
  const token=/^Bearer ([\w-]{43,256})$/.exec(raw??'')?.[1];
  check(token);
  const hash=createHash('sha256').update(token).digest();
  const permissions=callers.parse(JSON.parse(read('callers.json')));
  const matched=permissions.filter(c=>timingSafeEqual(hash,Buffer.from(c.tokenHash,'hex')));
  const grant=matched[0];
  check(matched.length===1&&grant&&grant.validFrom<=Date.now()&&grant.expiresAt>Date.now());
  return grant.expiresAt;
}
const c=config();
pinWorkloadOrigin(c.pins.baseUrl,c.workload);
// The key-service token and the evidence token are two authorities with two keys.
check(c.workload.issuer!==c.pins.evidence.issuer && c.workload.audience!==c.pins.evidence.audience);
// This process is the station: it signs evidence with the host's managed key and its keys are on the isolated
// listener. Pins shaped for the direct arrangement (a named tenant, no managed key) are not this process's.
const managed='managed' in c.pins.evidence ? c.pins.evidence.managed : undefined;
check(managed && !c.pins.tenantId);
if(c.workload.mode==='isolated') check(c.workload.managed.publicKeyJwk.x!==managed.publicKeyJwk.x);
const callerOf=estateCaller(c.pins.estate);
const exchange=c.workload.mode==='pilot' ? pilotExchange(read('exchange.token'),fetch,callerOf,estateExchange) : undefined;
const workload=emailWorkload(c.workload,exchange,Date.now,callerOf);
// This host's own chain reads: its own node, at the town's verified head, pinned to that block.
const rpc=read('rpc.url');
check(/^https:\/\/\S+$/.test(rpc));
const chain=()=>pinnedChainPort({chainId:c.pins.chainId,rpc:jsonRpc(rpc),finality:finalitySource({url:c.chain.finalityUrl}),
  ...(c.chain.epoch?{epoch:c.chain.epoch}:{})});
check(statSync(dbPath).isFile());
const db=new DatabaseSync(dbPath);
const {consume}=evidenceLedger(db);
const broker=createEstateEvidenceBroker(c.pins,{consume,bind:issueBindings(db),workload,now:Date.now,
  custodies:custodyAtVerifiedHead(chain),fetch:c.workload.mode==='pilot'?privateEmailCustody():fetch});
if(process.argv[2]==='--check'){
  callers.parse(JSON.parse(read('callers.json')));
  process.exit(0);
}
createServer({requestTimeout:20000,headersTimeout:5000},async(req,res)=>{
  res.setHeader('content-type','application/json');
  res.setHeader('cache-control','private, no-store');
  try {
    check(req.url==='/v1/estate-authority/issue' && req.method==='POST' && req.headers['content-type']==='application/json');
    const auth=req.headers['x-ap-authorization'];
    check(typeof auth==='string');
    const expiresAt=lease(auth);
    const chunks:Buffer[]=[];
    let len=0;
    for await(const chunk of req) {
      len+=chunk.length;
      check(len<=96*1024);
      chunks.push(chunk);
    }
    const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    const result=await broker(body,expiresAt);
    check(lease(auth)===expiresAt);
    res.end(JSON.stringify(result));
  } catch {
    // No request, credential, wire or upstream error in a log or an answer.
    res.writeHead(403).end('{"error":"approval_unavailable"}');
  }
}).listen(estateAuthorityPort,'127.0.0.1');
