// Exercise the shared /profile screen, including the real profile store,
// consent control, field editors, image conversion and record schemas.
// The session, transport and ordinary activation services are local fakes.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home=new URL('../',import.meta.url);
const {build}=createRequire(createRequire(new URL('../../package.json',home)).resolve('tsx'))('esbuild');
const origin='https://home.example.test';
const agent='0x'+'a'.repeat(40);
const earlier=origin+'/a2a/interactions/'+agent+'/personal.record';

async function bundle(wire) {
  const result=await build({
    stdin:{resolveDir:fileURLToPath(home),loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client';
      import Profile from './app/(portal)/profile/page';
      import { personProfileDigest, personProfileTerms } from '@ap-home/shared/person-access';
      window.prepare=(method,override={})=>{
        const created=Math.floor(Date.now()/1000);
        const grant={...personProfileTerms,operations:['record.get','record.put'],owner:window.owner,
          method,iss:location.origin,created,expires:created+600,chainId:34348,controller:null,
          kmsKeyRef:'akcs:vault-kek:'+window.owner,
          enrollment:'0x'+'b'.repeat(64),nonce:'0x'+'c'.repeat(64),sessionId:'0x'+'d'.repeat(64),...override};
        return {op:'profile.prepare',grant,digest:personProfileDigest(grant)};
      };
      const root=createRoot(document.getElementById('root'));
      window.owner='${agent}';
      window.trace=[];
      window.active=false;
      window.view=mode=>{
        window.mode=mode;
        root.render(<Profile key={mode}/>);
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
        export const signWithPasskey=ordinary, remoteSignerActive=ordinary, isRemotePersonaSession=ordinary, personalSign=ordinary;
        export const GoogleSignInPanel=()=> <div>Google sign-in setup</div>;
        export const csrfHeaders=()=>({'x-csrf':'ordinary'});
        export const ensureCsrfToken=async()=>trace('ordinary csrf');
        export const saveProfileForm=async args=>trace('ordinary save',args);
        export const useSession=()=>({
          agentAddress:window.mode==='wrong'?'0x'+'b'.repeat(40):window.owner,
          reserved:window.mode==='deployed'?undefined:{agent:window.owner,method:'email',expires:2300000000},
          session:window.mode==='deployed'||window.mode==='mixed'?{token:'ordinary',via:'email'}:null,
          profile:null, refreshPersonName:()=>trace('refresh'),
        });
        export const personProfileEnabled=async agent=>{trace('enabled',agent);return window.active};
        export const disablePersonProfile=async agent=>{
          trace('disable',agent);
          if(window.refuse) throw Error('denied');
          window.active=false;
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

test('the current owner approves profile access before reading, edits the same fields and handles conflicts',async t=>{
  const {page,open,button,trace,requests}=await surface(t);
  await open('reserved');
  const allow=button('Allow for this session');
  await expect(allow).toBeVisible();
  await expect(page.getByText('Google sign-in setup')).toHaveCount(0);
  assert.deepEqual(await trace(),[['enabled',agent]]);
  await page.evaluate(()=>{window.refuse=true});
  await allow.click();
  await expect(page.getByRole('alert')).toContainText('not confirmed');
  assert.equal((await trace()).length,2);
  await page.evaluate(()=>{window.refuse=false});
  await allow.click();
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
  assert.deepEqual((await trace()).map(a=>a[0]),['enabled','allow','allow','enabled','record.get']);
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
  await expect(allow).toBeVisible();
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
  assert.deepEqual((await trace()).map(a=>a[0]),['enabled','record.get']);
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

test('real personal A2A client rejects mismatched consent terms and sends exact review and revision commands',async t=>{
  const {page,open,button}=await surface(t,true);
  const path=origin+'/a2a/interactions/'+agent+'/';
  const calls=[];
  let access=false,plan;
  await page.route(path+'*',async route=>{
    const r=route.request(),headers=r.headers();
    assert.equal(r.method(),'POST');
    assert.equal(headers['x-home-agent'],agent);
    assert.equal(headers['x-home-private'],'reserved-v1');
    assert.equal(headers.authorization,undefined);
    const op=r.url().slice(path.length),body=r.postDataJSON();
    calls.push({op,body});
    if (op==='profile.prepare') return route.fulfill({json:plan});
    if (op==='profile.enable') access=true;
    if (op==='profile.disable') access=false;
    if (op.startsWith('profile.'))
      return route.fulfill({json:{op,enabled:access,expires:access?plan.grant.expires:null}});
    assert.equal(access,true);
    if (op==='record.get') return route.fulfill({json:{ok:true,revision:0,record:null}});
    if (op==='record.put') return route.fulfill({json:{ok:true,revision:1}});
    throw Error('unexpected operation');
  });
  await open('reserved');
  const allow=button('Allow for this session');
  await expect(allow).toBeVisible();
  assert.deepEqual(calls,[{op:'profile.status',body:{}}]);
  plan=await page.evaluate(()=>window.prepare('email',{chainId:9999}));
  await allow.click();
  await expect(page.getByRole('alert')).toContainText('not confirmed');
  assert.deepEqual(calls.map(c=>c.op),['profile.status','profile.prepare']);
  plan=await page.evaluate(()=>window.prepare('email'));
  await allow.click();
  await expect(page.getByLabel('First name')).toBeVisible();
  assert.deepEqual(calls[3],{op:'profile.enable',body:{nonce:plan.grant.nonce,confirm:true}});
  assert.deepEqual(calls[5],{op:'record.get',body:{recordType:'impact-profile'}});
  await page.getByLabel('First name').fill('Ada');
  await button('Save').click();
  await expect(page.getByRole('status').filter({hasText:'Saved to your encrypted vault'})).toBeVisible();
  assert.deepEqual(calls[6],{op:'record.put',body:{recordType:'impact-profile',revision:0,record:{v:1,contact:{firstName:'Ada'}}}});
  await button('Turn off profile access').click();
  await button('Confirm turn off').click();
  await expect(allow).toBeVisible();
  assert.deepEqual(calls.slice(7),[{op:'profile.disable',body:{}}]);
});
