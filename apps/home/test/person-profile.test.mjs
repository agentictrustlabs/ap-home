// Exercise the shared /profile screen, including the real profile store,
// session access, field editors, image conversion and record schemas.
// The session, transport and ordinary activation services are local fakes.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home=new URL('../',import.meta.url);
const {build}=createRequire(createRequire(new URL('../../package.json',home)).resolve('tsx'))('esbuild');
// The profile schema pins the origin, chain and delegate as one tuple.
// Chromium intercepts every request before navigation and blocks service workers.
const origin='https://www.faithnet.me';
const agent='0x'+'a'.repeat(40);
const earlier=origin+'/a2a/interactions/'+agent+'/personal.record';

async function bundle(wire) {
  const result=await build({
    stdin:{resolveDir:fileURLToPath(home),loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client';
      import Profile from './app/(portal)/profile/page';
      import { ensurePersonProfile } from './src/home/person-interactions';
      window.ensure=ensurePersonProfile;
      import { personProfileDigest, personProfileTerms, faithnetTerms, reservedTerms } from '@ap-home/shared/person-access';
      window.expiry=Math.floor(Date.now()/1000)+600;
      window.prepare=(method,home=faithnetTerms)=>{
        const created=Math.floor(Date.now()/1000);
        const grant={...personProfileTerms,operations:['record.get','record.put'],owner:window.owner,
          method,iss:home.iss,delegate:home.issuer,created,expires:window.expiry,chainId:home.chainId,
          controller:method==='siwe-eoa'?'0x'+'e'.repeat(40):null,
          kmsKeyRef:'akcs:vault-kek:'+window.owner,
          enrollment:'0x'+'b'.repeat(64),nonce:'0x'+'c'.repeat(64),sessionId:'0x'+'d'.repeat(64)};
        return {op:'profile.prepare',grant,digest:personProfileDigest(grant)};
      };
      window.foreignPlan=method=>window.prepare(method,reservedTerms);
      const root=createRoot(document.getElementById('root'));
      window.owner='${agent}';
      window.trace=[];
      window.active=false;
      let visit=0;
      window.view=mode=>{
        window.mode=mode;
        window.reserved=mode==='deployed'?undefined:{agent:window.owner,
          method:['google','siwe-eoa','passkey'].includes(mode)?mode:'email',expires:window.expiry};
        root.render(<Profile key={++visit}/>);
      };
    `},
    platform:'browser',bundle:true,write:false,jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"','process.env':'{}'},
    plugins:[{name:'fixtures',setup(b){
      b.onResolve({filter:/\/(context\/session|home\/onboarding|home\/person-interactions|home\/profile-harness|lib\/sso-cookie|lib\/chain|lib\/passkey|lib\/wallet|lib\/remote-signer|chat\/use-avatar|GoogleSignInPanel|csrf)$/},
        x=>x.path.startsWith('.') && !(wire && x.path.endsWith('/home/person-interactions'))
          ?{path:'fixture',namespace:'mock'}:undefined);
      b.onLoad({filter:/.*/,namespace:'mock'},()=>({resolveDir:fileURLToPath(home),loader:'tsx',contents:`
        const trace=(...args)=>window.trace.push(args);
        const ordinary=()=>{trace('unexpected ordinary operation');throw Error('unexpected ordinary operation')};
        export const CHAIN_ID=34348, SESSION_KEY='ordinary', activateInteractionsIfNeeded=ordinary,
          resolveVia=ordinary, isKmsVia=ordinary, setOwnPhoto=ordinary, readSsoCookie=ordinary;
        export const loadPasskey=()=>true, signWithDiscoverablePasskey=ordinary,
          remoteSignerActive=()=>false, isRemotePersonaSession=()=>false;
        const sign=(...args)=>{
          trace('sign', ...args);
          if (window.refuse) throw Error('cancelled');
          return '0x'+'AB'.repeat(65);
        };
        export const signWithPasskey=async digest=>sign('passkey',digest);
        export const personalSign=async (controller,digest)=>sign('siwe-eoa',digest,controller);
        export const GoogleSignInPanel=()=> <div>Google sign-in setup</div>;
        export const csrfHeaders=()=>({'x-csrf':'ordinary'});
        export const ensureCsrfToken=async()=>trace('ordinary csrf');
        export const saveProfileForm=async args=>trace('ordinary save',args);
        export const useSession=()=>({
          agentAddress:window.mode==='wrong'?'0x'+'b'.repeat(40):window.owner,
          reserved:window.reserved,
          session:window.mode==='deployed'||window.mode==='mixed'?{token:'ordinary',via:'email'}:null,
          profile:null, refreshPersonName:()=>trace('refresh'),
        });
        export const ensurePersonProfile=async session=>{
          trace('ensure',session.agent);
          if(!window.manual && session.method==='email') window.active=true;
          return window.active;
        };
        export const disablePersonProfile=async agent=>{
          trace('disable',agent);
          if(window.refuse) throw Error('denied');
          window.active=false;window.manual=true;
        };
        export const enablePersonProfile=async session=>{
          trace('allow',session.agent);
          if(window.refuse) throw Error('denied');
          window.active=true;
        };
        export const personInteraction=async (agent,op,body)=>{
          trace(op,agent,body);
          if (!window.active || agent!==window.owner) throw Error('denied');
          if (op==='record.get') return {ok:true,revision:window.revision??0,record:window.record??null};
          if(window.stale) throw Error('stale');
          window.revision=body.revision+1; window.record=body.record;
          return {ok:true,revision:window.revision};
        };
      `}));
    }}],
  });
  return result.outputFiles[0].text;
}

async function surface(t,wire=false) {
  const script=await bundle(wire),browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({serviceWorkers:'block',viewport:{width:390,height:830}});
  const errors=[],requests=[];
  const old={id:crypto.randomUUID(),title:'Earlier name',revision:2,body:JSON.stringify({
    version:2,kind:'profile',fields:{location:'France',about:'Independent reader'},
  })};
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const r=route.request();
    if (r.url()===origin+'/profile') return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'});
    requests.push(r.url());
    if (r.url()===earlier && r.headers()['x-home-agent']===agent) {
      const cmd=r.postDataJSON().command,{id,title,revision}=old;
      const ok=result=>route.fulfill({json:{op:'personal.record',result}});
      if (cmd.kind==='profile' && cmd.action==='list') return ok({
        action:'list',kind:'profile',records:[{id,title,revision}]});
      if (cmd.kind==='profile' && cmd.action==='get' && cmd.id===id) return ok({
        action:'get',kind:'profile',record:old});
    }
    if (r.url()===origin+'/a2a/interactions/'+agent+'/record.get' && r.headers()['x-csrf']==='ordinary') {
      return route.fulfill({json:{ok:true,record:{v:1,contact:{firstName:'Ana'},attestations:{kept:{key:'untouched'}}}}});
    }
    errors.push('unexpected operation');return route.abort();
  });
  await page.goto(origin+'/profile');
  await page.addStyleTag({content:await readFile(new URL('app/globals.css',home),'utf8')});
  await page.addScriptTag({content:script});
  // A valid normal session in this browser must not be picked up by the reserved page.
  await page.evaluate(()=>localStorage.setItem('ordinary',JSON.stringify({token:'ordinary'})));
  t.after(()=>assert.deepEqual(errors,[]));
  return {page,requests,button:name=>page.getByRole('button',{name,exact:true}),
    open:mode=>page.evaluate(m=>window.view(m),mode),trace:()=>page.evaluate(()=>window.trace)};
}

test('the owner opens Profile directly, edits the original fields and handles conflicts',async t=>{
  const {page,open,button,trace,requests}=await surface(t);
  await open('reserved');
  await expect(page.getByText('Google sign-in setup')).toHaveCount(0);
  await expect(page.getByLabel('First name')).toBeVisible();
  await expect(page.getByLabel(/display name|pronouns|time zone/i)).toHaveCount(0);
  assert.deepEqual(requests,[]);
  await page.getByLabel('First name').fill('Ana');
  await page.getByLabel('Last name').fill('Sun');
  await page.getByLabel('Email').fill('ana@example.test');
  await page.getByLabel('Phone').fill('555 0101');
  await page.getByLabel('Organization name').fill('Reading club');
  await page.getByLabel('Organization country').fill('France');
  await page.getByRole('radio',{name:'City'}).click();
  await page.getByLabel('Country',{exact:true}).fill('France');
  await page.getByLabel('City',{exact:true}).fill('Paris');
  await button('View earlier private profile').click();
  await expect(page.getByLabel('About you',{exact:true})).toHaveValue('');
  await button('Copy About you into draft').click();
  await expect(page.getByLabel('About you',{exact:true})).toHaveValue('Independent reader');
  await expect(page.getByLabel('First name')).toHaveValue('Ana');
  const photo=await page.evaluate(()=>document.createElement('canvas').toDataURL().split(',')[1]);
  await page.getByTestId('profile-photo-input').setInputFiles({name:'sample.png',mimeType:'image/png',buffer:Buffer.from(photo,'base64')});
  await expect(button('Change photo')).toBeVisible();
  assert.deepEqual((await trace()).map(a=>a[0]),['ensure','record.get','refresh']);
  await button('Save').click();
  await expect(page.getByRole('status').filter({hasText:'Saved to your encrypted vault'})).toBeVisible();
  const saved=(await trace()).find(a=>a[0]==='record.put');
  assert.equal(saved[1],agent);
  assert.equal(saved[2].revision,0);
  assert.equal(saved[2].recordType,'impact-profile');
  const {photo:data,...fields}=saved[2].record.contact;
  assert.match(data,/^data:image\/jpeg;base64,/);
  assert.deepEqual(fields,{firstName:'Ana',lastName:'Sun',email:'ana@example.test',phone:'555 0101',about:'Independent reader',
    country:'France',city:'Paris',location:{precision:'locality',country:'France',locality:'Paris'},
    organizationName:'Reading club',organizationCountry:'France'});
  await button('Remove').click();
  await page.evaluate(()=>{window.stale=true});
  await page.getByLabel('Last name').fill('Unsaved');
  await button('Save').click();
  await expect(page.getByRole('alert')).toContainText('Save unconfirmed');
  await expect(page.getByLabel('Last name')).toHaveValue('Unsaved');
  await expect(button('Save')).toBeDisabled();
  const failed=(await trace()).at(-1);
  assert.equal(failed[2].revision,1);
  assert.equal('photo' in failed[2].record.contact,false);
  await button('Discard changes and reload').click();
  await expect(page.getByLabel('Last name')).toHaveValue('Sun');
  await button('Turn off profile access').click();
  await button('Cancel').click();
  await expect(page.getByLabel('Last name')).toHaveValue('Sun');
  await button('Turn off profile access').click();
  await button('Confirm turn off').click();
  await expect(button('Enable')).toBeVisible();
  await expect(page.locator('form')).toHaveCount(0);
  assert.deepEqual((await trace()).slice(-2),[['disable',agent],['refresh']]);
  assert.equal(await page.evaluate(()=>localStorage.length),1);
  assert.deepEqual(requests,[earlier,earlier]);
});

test('ambiguous sessions and invalid records fail closed without offering a blank form',async t=>{
  const {page,open,trace}=await surface(t);
  for (const mode of ['wrong','mixed']) {
    await open(mode);
    await expect(page.getByRole('alert')).toContainText('unavailable');
  }
  assert.deepEqual(await trace(),[]);
  await page.evaluate(()=>{window.active=true;window.revision=3;window.record={v:1,contact:{photo:'https://elsewhere.test/'}}});
  await open('reserved');
  await expect(page.getByRole('alert')).toContainText('could not read');
  await expect(page.locator('form')).toHaveCount(0);
  assert.deepEqual((await trace()).map(a=>a[0]),['ensure','record.get']);
});

test('deployed profile keeps its established save, stored attestations and Google panel',async t=>{
  const {page,open,trace,button,requests}=await surface(t);
  await open('deployed');
  await expect(page.getByText('Google sign-in setup')).toBeVisible();
  await expect(page.getByLabel('First name')).toHaveValue('Ana');
  await page.getByLabel('First name').fill('Mae');
  await button('Save').click();
  await expect(page.getByRole('status').filter({hasText:'Saved to your encrypted vault'})).toBeVisible();
  const calls=await trace();
  assert.deepEqual(calls.map(a=>a[0]),['ordinary csrf','ordinary save','refresh']);
  assert.deepEqual(calls[1][1].profile,{v:1,contact:{firstName:'Mae'},attestations:{kept:{key:'untouched'}}});
  assert.deepEqual(requests,[origin+'/a2a/interactions/'+agent+'/record.get']);
});

// Serve only the owner-scoped personal endpoint. Exercise the production
// browser client, grant validation and reply parsing for each sign-in method.
async function wireProfile(t,method) {
  const ui=await surface(t,true);
  const {page}=ui;
  const path=origin+'/a2a/interactions/'+agent+'/';
  const calls=[];
  const expires=await page.evaluate(()=>window.expiry);
  const model={access:false,manual:false,fail:null,plan:await page.evaluate(m=>window.prepare(m),method)};
  await page.route(path+'*',async route=>{
    const r=route.request(),headers=r.headers();
    assert.equal(r.method(),'POST');
    assert.equal(headers['x-home-agent'],agent);
    assert.equal(headers['x-home-private'],'reserved-v1');
    assert.equal(headers.authorization,undefined);
    const op=r.url().slice(path.length),body=r.postDataJSON();
    calls.push({op,body});
    if (model.fail===op) return route.fulfill({status:403,json:{error:'refused'}});
    const ok=json=>route.fulfill({json});
    if (op==='profile.prepare') return ok(model.plan);
    if (op==='profile.status') return ok({op,enabled:model.access,expires:model.access?(model.returnExpiry??expires):null,...(model.manual?{manual:true}:{})});
    if (op==='profile.open' || op==='profile.enable') {
      if (op==='profile.open' && (model.manual || !['email','google'].includes(method))) {
        return route.fulfill({status:403,json:{error:'manual'}});
      }
      model.manual=false;
      model.access=true;
      return ok({op,enabled:true,expires:model.returnExpiry??expires});
    }
    if (op==='profile.disable') {
      model.access=false;
      model.manual=true;
      return ok({op,enabled:false,expires:null});
    }
    assert.equal(model.access,true);
    if (op==='record.get') return ok({ok:true,revision:0,record:null});
    if (op==='record.put') return ok({ok:true,revision:1});
    throw Error('unexpected operation');
  });
  return {...ui,model,calls,ops:()=>calls.map(c=>c.op)};
}

for (const method of ['email','google']) {
  test(method+' opens only the owner’s profile, keeps the editor, and respects Turn off across visits',async t=>{
    const {page,open,button,calls,ops,trace,model}=await wireProfile(t,method);
    await page.evaluate(()=>{
      // Catch a transient approval screen as well as one that blocks the form.
      const observer=new MutationObserver(()=>{
        if (/Allow for this session|Allow Home to read|For up to 15 minutes|Enable profile access/.test(document.body.innerText)) {
          window.approvalShown=true;
        }
      });
      observer.observe(document.getElementById('root'),{subtree:true,childList:true,characterData:true});
      window.stopObserver=()=>observer.disconnect();
    });
    await open(method);
    const first=page.getByLabel('First name');
    await expect(first).toBeVisible();
    assert.equal(await page.evaluate(()=>{window.stopObserver();return !!window.approvalShown}),false);
    await expect(button('Enable')).toHaveCount(0);
    assert.deepEqual(calls,[{op:'profile.status',body:{}},{op:'profile.open',body:{}},
      {op:'record.get',body:{recordType:'impact-profile'}}]);
    await first.fill('Ada');
    await button('Save').click();
    await expect(page.getByRole('status').filter({hasText:'Saved to your encrypted vault'})).toBeVisible();
    assert.deepEqual(calls[3],{op:'record.put',body:{recordType:'impact-profile',revision:0,record:{v:1,contact:{firstName:'Ada'}}}});
    await button('Turn off profile access').click();
    await button('Confirm turn off').click();
    await expect(button('Enable')).toBeVisible();
    assert.deepEqual(calls[4],{op:'profile.disable',body:{}});
    await open(method);
    await expect.poll(()=>calls.length).toBe(6);
    await expect(button('Enable')).toBeVisible();
    await expect(first).toHaveCount(0);
    assert.deepEqual(calls[5],{op:'profile.status',body:{}});
    await button('Enable').click();
    await expect(first).toBeVisible();
    assert.deepEqual(calls.slice(6),[{op:'profile.prepare',body:{}},
      {op:'profile.enable',body:{nonce:model.plan.grant.nonce,confirm:true}},
      {op:'record.get',body:{recordType:'impact-profile'}}]);
    assert.deepEqual((await trace()).filter(([action])=>action!=='refresh'),[]);
    assert.equal(ops().filter(op=>op==='profile.open').length,1);
  });
}

for (const method of ['passkey','siwe-eoa']) {
  test(method+' requires Enable and a signature, validates reviewed terms and respects cancellation',async t=>{
    const {page,open,button,calls,ops,trace,model}=await wireProfile(t,method);
    await open(method);
    const enable=button('Enable');
    await expect(enable).toBeVisible();
    await expect(page.locator('form')).toHaveCount(0);
    assert.deepEqual(calls,[{op:'profile.status',body:{}}]);
    assert.deepEqual(await trace(),[]);
    const plan=model.plan;
    // Even a well-formed plan for another Home must fail before signing.
    model.plan=await page.evaluate(m=>window.foreignPlan(m),method);
    await enable.click();
    await expect(page.getByRole('alert')).toBeVisible();
    assert.deepEqual(ops(),['profile.status','profile.prepare']);
    assert.deepEqual(await trace(),[]);
    model.plan=plan;
    await page.evaluate(()=>{window.refuse=true});
    await enable.click();
    await expect.poll(async()=>(await trace()).length).toBe(1);
    await expect(page.getByRole('alert')).toBeVisible();
    assert.deepEqual(ops(),['profile.status','profile.prepare','profile.prepare']);
    await expect(page.locator('form')).toHaveCount(0);
    await page.evaluate(()=>{window.refuse=false});
    await enable.click();
    await expect(page.getByLabel('First name')).toBeVisible();
    const signature=['sign',method,plan.digest,...(method==='siwe-eoa'?[plan.grant.controller]:[])];
    assert.deepEqual((await trace()).slice(0,2),[signature,signature]);
    assert.deepEqual(calls.slice(3),[{op:'profile.prepare',body:{}},
      {op:'profile.enable',body:{nonce:plan.grant.nonce,confirm:true,signature:'0x'+'ab'.repeat(65)}},
      {op:'record.get',body:{recordType:'impact-profile'}}]);
  });
}

test('unconfirmed profile access never falls back to a read, a blank editor, or another identity',async t=>{
  const {page,open,model,ops,trace}=await wireProfile(t,'google');
  model.fail='profile.status';
  await open('google');
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.locator('form')).toHaveCount(0);
  assert.deepEqual(ops(),['profile.status']);
  model.fail='profile.open';
  await open('google');
  await expect.poll(()=>ops()).toEqual(['profile.status','profile.status','profile.open']);
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.locator('form')).toHaveCount(0);
  assert.deepEqual(ops(),['profile.status','profile.status','profile.open']);
  model.fail=null;
  model.returnExpiry=model.plan.grant.expires-1;
  await open('google');
  await expect.poll(()=>ops().length).toBe(5);
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.locator('form')).toHaveCount(0);
  assert.deepEqual(ops().slice(3),['profile.status','profile.open']);
  assert.deepEqual(await trace(),[]);
});

test('overlapping requests share only their active session check and never cache an earlier opening',async t=>{
  const {page,ops,model}=await wireProfile(t,'email');
  assert.deepEqual(await page.evaluate(()=>{
    window.reserved={agent:window.owner,method:'email',expires:window.expiry};
    return Promise.all([window.ensure(window.reserved),window.ensure(window.reserved)]);
  }),[true,true]);
  assert.deepEqual(ops(),['profile.status','profile.open']);
  assert.equal(await page.evaluate(()=>window.ensure(window.reserved)),true);
  assert.deepEqual(ops(),['profile.status','profile.open','profile.status']);
  model.returnExpiry=model.plan.grant.expires-1;
  assert.equal(await page.evaluate(()=>window.ensure(window.reserved).then(()=>false,()=>true)),true);
  model.manual=true;
  model.access=false;
  assert.equal(await page.evaluate(()=>window.ensure(window.reserved)),false);
  assert.deepEqual(ops().slice(3),['profile.status','profile.status']);
});
