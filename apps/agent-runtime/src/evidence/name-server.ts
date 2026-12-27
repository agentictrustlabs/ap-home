// The naming station's private authority process (ap-federation spec 464).
// It is separate from the email one: its own policy directory, ledger, port,
// callers and custody tenants. The tunnel authenticates the service identity.
// This loopback listener additionally pins a separate rotating caller per role.
import {createServer} from 'node:http';
import {createHash,timingSafeEqual} from 'node:crypto';
import {openSync,closeSync,readFileSync,statSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {createNameBroker,issueBindings,namePins} from './name-broker.js';
import {emailWorkload,nameCaller,nameExchange,pilotExchange,pinWorkloadOrigin,requireBroker as check,time,workloadConfig} from './email-workload.js';
import {evidenceLedger} from './ledger.js';
import {publicationStations} from '../issuer-publication-stations.js';

process.umask(0o077);
const dir=process.env.NAME_POLICY_DIR??'/etc/ap-names';
const dbPath=process.env.NAME_LEDGER??'/var/lib/ap-names/authority.db';
check(isAbsolute(dir)&&isAbsolute(dbPath));
if(process.argv[2]==='--initialize') {
  closeSync(openSync(dbPath,'wx',0o600));
  const db=new DatabaseSync(dbPath);
  evidenceLedger(db,true);
  db.close();
  process.exit(0);
}
const read=(file:string)=>readFileSync(join(dir,file),'utf8').trim();
const config=()=>z.strictObject({pins:namePins,workload:workloadConfig}).parse(JSON.parse(read('broker.json')));
const callers=z.array(z.strictObject({role:z.enum(['holder','issuer','vault']),tokenHash:z.string().regex(/^[a-f0-9]{64}$/),
  validFrom:time,expiresAt:time})).min(3).max(6);
function lease(role:'holder'|'issuer'|'vault',raw:string|undefined) {
  const token=/^Bearer ([\w-]{43,256})$/.exec(raw??'')?.[1];
  check(token);
  const hash=createHash('sha256').update(token).digest();
  const permissions=callers.parse(JSON.parse(read('callers.json')));
  const matched=permissions.filter(c=>timingSafeEqual(hash,Buffer.from(c.tokenHash,'hex')));
  const grant=matched[0];
  check(matched.length===1&&grant&&grant.role===role&&grant.validFrom<=Date.now()&&grant.expiresAt>Date.now());
  return grant.expiresAt;
}
const c=config();
pinWorkloadOrigin(c.pins.baseUrl,c.workload);
check(c.workload.issuer!==c.pins.evidence.issuer && c.workload.audience!==c.pins.evidence.audience);
if(c.workload.mode==='isolated') check(c.workload.managed.publicKeyJwk.x!==c.pins.evidence.managed.publicKeyJwk.x);
const exchange=c.workload.mode==='pilot' ? pilotExchange(read('exchange.token'),fetch,nameCaller,nameExchange) : undefined;
const workload=emailWorkload(c.workload,exchange,Date.now,nameCaller);
check(statSync(dbPath).isFile());
const db=new DatabaseSync(dbPath);
const {consume}=evidenceLedger(db);
const broker=createNameBroker(c.pins,{consume,bind:issueBindings(db),workload,now:Date.now});
if(process.argv[2]==='--check'){
  callers.parse(JSON.parse(read('callers.json')));
  process.exit(0);
}
createServer({requestTimeout:10000,headersTimeout:5000},async(req,res)=>{
  res.setHeader('content-type','application/json');
  res.setHeader('cache-control','private, no-store');
  try {
    const role=req.url==='/v1/name-authority/holder'?'holder':req.url==='/v1/name-authority/issuer'?'issuer':req.url==='/v1/name-authority/vault'?'vault':null;
    check(role && req.method==='POST' && req.headers['content-type']==='application/json');
    const auth=req.headers['x-ap-authorization'];
    check(typeof auth==='string');
    const expiresAt=lease(role,auth);
    const chunks:Buffer[]=[];
    let len=0;
    for await(const chunk of req) {
      len+=chunk.length;
      check(len<=48*1024);
      chunks.push(chunk);
    }
    const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    const result=await broker(role,body,expiresAt);
    check(lease(role,auth)===expiresAt);
    res.end(JSON.stringify(result));
  } catch {
    res.writeHead(403).end('{"error":"approval_unavailable"}');
  }
}).listen(publicationStations.names.authorityPort,'127.0.0.1');
