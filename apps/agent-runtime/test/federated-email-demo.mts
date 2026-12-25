// Loopback only. This uses the real Home card, private handlers, issuer and
// credential verifier with an isolated test estate, custodian and mailbox.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { compileEmailDemoPage } from '../../home/test/credential-demo.mjs';
import { federatedHome } from '../src/federated-home-bindings.js';
import { createEmailHolderWorker } from '../src/federated-holder-worker.js';
import { type HolderMailbox } from '../src/federated-holder.js';
import { createTrustWorker } from '../src/federated-trust-worker.js';
import { FEDERATED_HOME, type JourneyAction } from '../src/federated-credentials.js';
import { disposableCustodian } from './federated-journey-services.mts';
import { fixtureTrustOptions } from './federated-trust-fixture.mts';

const mailbox = 'one@example.invalid';
type DemoRecord = {revision:number; connection?:{request:string; challenge:string}};
function checkout(name: string) {
  const value = process.env['AP_ISSUER_' + name];
  if (!value) throw Error('Set AP_ISSUER_CORE, AP_ISSUER_FEDERATION and AP_ISSUER_STUDIO to trusted local checkouts');
  return resolve(value);
}

async function estate(session: string) {
  const dir = resolve(checkout('FEDERATION'), 'packages/federated-email');
  const { coreFixture } = await import(pathToFileURL(resolve(dir, 'test/real-core.mts')).href);
  const { interactiveIssuer } = await import(pathToFileURL(resolve(checkout('FEDERATION'), 'apps/federated-email/test/interactive.mts')).href);
  const f = await coreFixture(checkout('CORE'), checkout('STUDIO'));
  try {
    const { subject, estate, origin, audience, limits, validUntil } = f.request;
    const identity = {subject, estate, origin};
    const scope = {...identity, audience};
    const { now, profiles:{ EmailVerified } } = f.config;
    const keys = await disposableCustodian();
    let address: HolderMailbox | null = null;
    let record: DemoRecord | null = null;
    const holder = createEmailHolderWorker({
      HOLDER_SITE:JSON.stringify({estate,origin,audience,chainId:44,emailIssuer:EmailVerified.account.split(':')[2]}),
      HOLDER_SESSION:{
      verifySession:async token=> token === session ?
        {...identity, credential:'test-passkey', role:'custody-grade', validUntil} : null},
      HOLDER_CUSTODY:{hasCustody:async principal=>principal.subject===subject && principal.credential==='test-passkey'},
      HOLDER_POLICY:{authorize:async (_,intent)=>({ decision:'match', intentDigest:f.vc.credentialDigestOf(intent),
        delegationDigest:f.vc.credentialDigestOf({scope}), consentDigest:f.vc.credentialDigestOf({scope,intent}), validUntil })},
      HOLDER_MAILBOX:{
        async read(s) { assert.deepEqual(s,scope); return structuredClone(address); },
        async compareAndSet(s,_,revision,next) {
          assert.deepEqual(s,scope);
          if (next.email!==mailbox || revision!==(address?.revision??0)) return false;
          address = structuredClone(next);
          return true;
        },
      },
      HOLDER_SIGNER:{sign:keys.sign}, HOLDER_EVIDENCE:{verify:keys.verify},
    },now);
    function matches(request:Record<string,unknown>) {
      if (!address || address.email!==mailbox) return false;
      const {request:ref, holder, mailboxVersion, validUntil} = address;
      assert.deepEqual(request, {...scope, request:ref, holder, mailboxVersion, validUntil, limits});
      return true;
    }
    const {issuers,receipts} = await interactiveIssuer(f,{
      async redeem(proof:string, action:unknown) {
        const request = {...await keys.consume(proof,action,now()),limits};
        return matches(request) ? request : null;
      },
      current:async (request:Record<string,unknown>)=>matches(request) && f.state.active,
      async mailbox(request:Record<string,unknown>) {
        assert.ok(matches(request) && address);
        return {request:address.request, mailboxVersion:address.mailboxVersion, address:address.email};
      },
    },(to:string,code:string)=>{
      assert.equal(to,mailbox);
      f.state.code = code;
    });
    const {tokenList: _issuerSlot, ...publicEmail} = EmailVerified;
    const profiles = {EmailVerified:publicEmail};
    const trust = await fixtureTrustOptions(f, checkout('CORE'));
    trust.profiles = profiles;
    delete trust.publication.pins.NameRegistered;
    const profile = JSON.stringify({audience,profiles});
    const env = {
      FEDERATED_CREDENTIALS_PROFILE:profile,
      FEDERATED_ISSUERS:issuers, FEDERATED_RECEIPTS:receipts,
      FEDERATED_HOLDER:holder, FEDERATED_TRUST:createTrustWorker({
        CHAIN_ID:'44', FEDERATED_CREDENTIALS_PROFILE:profile,
        FEDERATED_TRUST_PINS:JSON.stringify(trust.publication.pins),
        TRUST_FACETS:{resolveFacet:trust.readers.resolveFacet},
        TRUST_GRANTS:{resolveProtectedRole:trust.readers.resolveProtectedRole},
        TRUST_HEADS:{current:trust.publication.current},
        TRUST_PUBLICATIONS:{read:trust.publication.read},
        TRUST_REVISIONS:{verifyStatusRevision:trust.publication.verifyStatusRevision},
      },now),
    };
    // Only this isolated inbox can observe the test issuer's ephemeral rows.
    // Never expose a consumed, exhausted, replaced or expired PIN.
    const live = f.db.prepare(`SELECT expires FROM mailbox_attempt
      WHERE request=? AND challenge=? AND verified IS NULL AND remaining>0 AND expires>?`);
    function inbox(value:DemoRecord|null) {
      const c = value?.connection;
      const row = c && live.get(c.request,c.challenge,now());
      return row ? {code:f.state.code,expiresInMs:Number(row.expires)-now()} : {code:'',expiresInMs:0};
    }
    const epoch = now();
    return {
      advance(elapsed:number) {
        // The signed revision and the three fixture status lists must share
        // the same whole-second validFrom/validUntil boundaries.
        f.state.time = Math.max(now(),epoch + Math.floor(elapsed/1000)*1000);
        return now()<validUntil;
      },
      inbox:()=>inbox(record), close:()=>f.db.close(),
      async act(action:JourneyAction) {
        if (action.action==='send' && action.email!==mailbox) throw Error('only_synthetic_mail');
        let staged = record;
        const home = federatedHome(env,identity,session,{
          async read(type) { assert.equal(type,FEDERATED_HOME); return structuredClone(staged); },
          async write(type,value) {
            assert.equal(type,FEDERATED_HOME);
            const next = value as DemoRecord;
            assert.equal(next.revision,(staged?.revision??0)+1);
            staged=structuredClone(next);
            // Confirmation is a durable checkpoint even if saving the offer
            // fails. Only sends are staged until the test mailbox acknowledges.
            if (action.action!=='send' && action.action!=='resend') record=staged;
          },
        },now);
        const view = await home.act(action);
        // The issuer deliberately returns an indistinguishable challenge when
        // throttled. Don't overwrite a usable inbox challenge in this demo.
        if ((action.action==='send' || action.action==='resend') && !inbox(staged).code) {
          staged = record;
          if (!inbox(record).code) throw Error('no_active_test_code');
          return home.act({action:'status'});
        }
        record=staged;
        return view;
      },
    };
  } catch (error) { f.db.close(); throw error; }
}

export async function startEmailDemo(port=0, clock:()=>number=()=>performance.now()) {
  const session = crypto.randomUUID();
  const page = await compileEmailDemoPage(session);
  let service = await estate(session);
  let started:number|undefined;
  let queue = Promise.resolve();
  // All tabs share one synthetic person. Advance the fixture once per action
  // and keep the time identical across its holder, issuer and trust checks.
  function run(action?:JourneyAction) {
    const result = queue.then(async ()=>{
      const at = Math.floor(clock());
      assert.ok(Number.isSafeInteger(at));
      if (started!==undefined && !service.advance(at-started)) {
        const previous = service;
        service = await estate(session);
        previous.close();
        started = undefined;
      }
      if (!action) return service.inbox();
      const view = await service.act(action);
      if (action.action==='send') started ??= at;
      return view;
    });
    queue = result.then(()=>{},()=>{});
    return result;
  }
  let host = '', token = '';
  const server = createServer(async (req,res)=>{
    res.setHeader('cache-control','no-store');
    res.setHeader('x-content-type-options','nosniff');
    res.setHeader('content-security-policy',"default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('content-type','application/json');
    const refuse = (status:number) => { res.writeHead(status); res.end('{"error":"refused"}'); };
    try {
      const origin = 'http://'+host;
      if (!host || req.headers.host!==host || (req.headers.origin && req.headers.origin!==origin) ||
        ![undefined,'none','same-origin'].includes(req.headers['sec-fetch-site'])) return refuse(403);
      if (req.method==='GET') {
        if (req.url==='/') {
          res.setHeader('content-type','text/html; charset=utf-8');
          return res.end(page);
        }
        if (req.url==='/a2a/auth/csrf') return res.end(JSON.stringify({token}));
        if (req.url==='/test-mailbox') return res.end(JSON.stringify(await run()));
      }
      if (req.method!=='POST' || req.url!=='/a2a/session/federated-credentials') return refuse(404);
      if (req.headers.authorization!=='Bearer '+session || req.headers.origin!==origin ||
          req.headers['x-csrf-token']!==token || req.headers['content-type']!=='application/json') return refuse(403);
      let body='';
      for await (const chunk of req) {
        body+=chunk;
        if (body.length>4096) return refuse(413);
      }
      const action = JSON.parse(body);
      if (!action || typeof action.action!=='string') return refuse(409);
      res.end(JSON.stringify(await run(action)));
    } catch { refuse(409); }
  });
  server.on('close',()=>{ void queue.then(()=>service.close()); });
  server.listen(port,'127.0.0.1');
  await once(server,'listening');
  const a = server.address();
  assert(a && typeof a==='object');
  host='127.0.0.1:'+a.port;
  const origin='http://'+host;
  token = Buffer.from(JSON.stringify({origin,ts:Math.floor(Date.now()/1000)})).toString('base64url')+'.'+crypto.randomUUID();
  return {origin,close:()=>server.close()};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const {origin} = await startEmailDemo(Number(process.argv[2]??0));
  console.log('Open '+origin+'/ in your browser. Only '+mailbox+' is accepted. Stop with Ctrl+C to discard the session.');
}
