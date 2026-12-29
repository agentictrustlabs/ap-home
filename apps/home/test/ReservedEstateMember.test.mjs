// Intercept every request. The personal A2A endpoint stands in for the issuer
// and status verifier. Chromium runs the real Home card, request validation,
// wallet adapter and download with a disposable EIP-191 controller.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { issueVcJwt, bitstringStatusEntries } from '@agenticprimitives/verifiable-credentials';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');
const { tsImport } = await import(require.resolve('tsx/esm/api'));
const { estateCredentialType } = await tsImport('../agent-runtime/src/estate-credential-types.ts',home.href);
const origin = 'https://ap1.agenticprimitives.net';
const owner = '0x' + 'a'.repeat(40);
const hash = () => '0x' + crypto.randomUUID().replaceAll('-', '').repeat(2);

async function fixture(t) {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import { reservedTerms, reservedRequestDigest } from '@ap-home/shared/person-access';
      import { ReservedEstateMember } from './src/components/portal/ReservedEstateMember';
      import { requestPerson } from './src/home/person-request';
      const root = createRoot(document.getElementById('root'));
      window.render = (session, summary) => flushSync(() => root.render(
        session ? <ReservedEstateMember session={session} summary={summary}/> : null
      ));
      window.hidden = (agent) => requestPerson(agent,{op:'enroll.current'}).then(() => false, () => true);
      window.terms = reservedTerms;
      window.prepare = values => {
        const proof = {...reservedTerms,...values};
        return {op:'member.prepare', proof, digest:reservedRequestDigest(proof)};
      };
      window.ethereum = { request: req => window.promptDevice(req) };
    ` },
    platform:'browser', bundle:true, write:false, jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"','process.env.NEXT_PUBLIC_ACCOUNT_FIRST_HOME':'"1"','process.env':'{}'},
    plugins:[{name:'fixture',setup(b){
      b.onResolve({filter:/\/(passkey|chain)$/}, x=>x.path.startsWith('.') ? {path:'fixture',namespace:'test'} : undefined);
      b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:`
        export const CHAIN_ID=3432073, CHAIN_NAME='fixture', DEFAULT_RPC_URL='', PERMISSIONLESS_SUBREGISTRIES={};
        export const loadPasskey=()=>null, signWithPasskey=()=>{ throw Error('unavailable'); };
        export const signWithDiscoverablePasskey=digest=>window.promptDevice({method:'passkey',params:[digest]});
      `}));
    }}],
  });
  const browser = await chromium.launch();
  t.after(()=>browser.close());
  const page = await browser.newPage({serviceWorkers:'block', viewport:{width:375,height:844}});
  page.setDefaultTimeout(4000);
  const wallet = privateKeyToAccount(generatePrivateKey()), controller = wallet.address.toLowerCase();
  const calls=[], prompts=[], errors=[];
  const service = { state:'approval', prepare:{}, controller, chainId:'0x'+(3432073).toString(16) };
  const request = 'member.issue';
  const now = () => Math.floor(Date.now()/1000);
  let challenge, signed, session;
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('promptDevice', async ({method,params})=>{
    prompts.push(method);
    if (method==='eth_accounts') return [service.controller];
    if (method==='eth_chainId') return service.chainId;
    if (!['personal_sign','passkey'].includes(method)) { errors.push(method); throw Error('unexpected'); }
    assert.deepEqual(params,method==='passkey' ? [challenge.digest] : [challenge.digest,controller]);
    if (service.cancel) throw Error('synthetic cancel');
    if (service.hold) await service.hold;
    signed = method==='passkey' ? '0x12ab34' : await wallet.signMessage({message:{raw:service.wrongDigest ? hash() : challenge.digest}});
    return signed;
  });
  await page.route('**/*',async route=>{
    const req = route.request(), path = new URL(req.url()).pathname;
    if (req.url()===origin+'/credentials' && req.isNavigationRequest())
      return route.fulfill({contentType:'text/html',body:'<!doctype html><div id="root"></div>'});
    const op=path.split('/').at(-1);
    if (!['member.check','member.prepare',request].includes(op) ||
        req.url()!==origin+'/a2a/interactions/'+owner+'/'+op || req.method()!=='POST') {
      errors.push('unexpected route '+path);
      return route.abort();
    }
    const headers=await req.allHeaders();
    assert.equal(headers.origin,origin);
    assert.equal(headers.authorization,undefined);
    assert.equal(headers['x-home-private'],'reserved-v1');
    assert.equal(headers['x-home-agent'],owner);
    calls.push(op);
    if (op===request) {
      assert.ok(signed);
      assert.deepEqual(req.postDataJSON(),{nonce:challenge.proof.nonce,signature:signed});
      service.state=service.after ?? 'ready';
    } else assert.deepEqual(req.postDataJSON(),{});
    if (service.refuse===op) return route.fulfill({status:403,json:{error:'private diagnostic'}});
    if (op==='member.prepare') {
      const created=now();
      challenge=await page.evaluate(v=>window.prepare(v),{
        owner,method:session.method,controller:session.method==='siwe-eoa'?controller:null,
        initializationDigest:hash(),enrollment:hash(),sessionId:hash(),nonce:hash(),
        created,expires:created+300,...service.prepare,
      });
      return route.fulfill({json:{...challenge,...service.override}});
    }
    const {state,credential}=service;
    return route.fulfill({json:{op,state,...(state==='ready' && {credential})}});
  });
  await page.goto(origin+'/credentials');
  await page.addScriptTag({content:outputFiles[0].text});
  const terms=await page.evaluate(()=>window.terms);
  // Use the same badge builder as the issuer, but a disposable local issuer key.
  // No network, status URL, account deployment or private gate is needed.
  const keys=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  const facet={subjectAgent:terms.issuer,keyId:'issue',suite:'es256-vc-jose',
    publicKeyJwk:await crypto.subtle.exportKey('jwk',keys.publicKey),credentialTypes:['OpenBadgeCredential']};
  const signer={alg:'ES256',sign:async bytes=>new Uint8Array(await crypto.subtle.sign(
    {name:'ECDSA',hash:'SHA-256'},keys.privateKey,bytes))};
  async function file(row='reserved',member=owner) {
    const vc=estateCredentialType(row).build({
      homeOrigin:origin,issuerDid:'did:web:'+new URL(origin).host+':a:'+terms.issuer,member,
      chainId:terms.chainId,estateName:'Test Estate',id:crypto.randomUUID(),from:now()-10,
      credentialStatus:bitstringStatusEntries({index:5,revocationList:origin+'/status/issue/revocation/0',
        suspensionList:origin+'/status/issue/suspension/0'}),
    });
    return issueVcJwt(vc,{facet,signer});
  }
  service.credential=await file();
  const show=async(method,options={},summary=false,first=false)=>{
    session=method && {agent:owner,method,expires:now()+600,...options};
    await page.evaluate(([k,v])=>v ? sessionStorage.setItem(k,v) : sessionStorage.clear(),['ap.estate-member.asked',!first && session ? String(session.expires) : '']);
    await page.evaluate(([s,summary])=>window.render(s,summary),[session,summary]);
  };
  const button=name=>page.getByRole('button',{name,exact:true});
  const visible=text=>expect(page.getByText(text,{exact:true})).toBeVisible();
  t.after(()=>assert.deepEqual(errors,[]));
  return {page,show,service,button,visible,calls,prompts,file};
}

test('Estate Member asks MetaMask once, checks status again before an exact download and refuses suspension', async t=>{
  const {page,show,service,button,visible,calls,prompts}=await fixture(t);
  await show('siwe-eoa');
  await visible('Your approval needed');
  await expect(page.getByText(/MetaMask or another Ethereum app/)).toBeVisible();
  await expect(page.getByText(/does not authorize payments/)).toBeVisible();
  assert.deepEqual(calls,['member.check']);
  assert.deepEqual(prompts,[]);
  assert.equal(await page.evaluate(agent=>window.hidden(agent),owner),true);
  await button('Request Estate Member').evaluate(b=>{b.click();b.click();});
  await visible('Verified now');
  assert.deepEqual(calls,['member.check','member.prepare','member.issue']);
  assert.deepEqual(prompts.filter(p=>p==='personal_sign'),['personal_sign']);
  const download=page.waitForEvent('download');
  await button('Download credential').click();
  const saved=await download;
  assert.equal(saved.suggestedFilename(),'estate-member.vc.jwt');
  assert.equal(await readFile(await saved.path(),'utf8'),service.credential);
  assert.equal(calls.at(-1),'member.check');
  service.state='suspended';
  await button('Download credential').click();
  await visible('Suspended');
  await expect(button('Download credential')).toHaveCount(0);
  for (const state of ['revoked','expired','pending','unavailable']) {
    service.state=state;
    await button('Check again').click();
    await visible(state[0].toUpperCase()+state.slice(1));
    await expect(button('Request Estate Member')).toHaveCount(0);
  }
  assert.equal(await page.evaluate(()=>localStorage.length+sessionStorage.length),1);
});

test('Email and Google automatically check, passkey requires a click, bad replies never enable export', async t=>{
  const {page,show,service,button,visible,calls,prompts,file}=await fixture(t);
  service.state='ready';
  await show('email',{},true);
  await visible('Verified now');
  await expect(page.getByRole('link')).toHaveAttribute('href','/credentials');
  await show('google');
  await visible('Verified now');
  assert.deepEqual(calls,['member.check','member.check']);
  assert.deepEqual(prompts,[]);
  for(const credential of [undefined,'a.b.c',await file('member'),await file('reserved','0x'+'c'.repeat(40))]) {
    service.credential=credential;
    await button('Check again').click();
    await visible('Couldn’t verify');
    await expect(button('Download credential')).toHaveCount(0);
  }
  service.state='approval';
  service.credential=await file();
  await show('passkey');
  await visible('Your approval needed');
  assert.deepEqual(prompts,[]);
  await button('Request Estate Member').click();
  await visible('Verified now');
  assert.deepEqual(prompts,['passkey']);
  assert.deepEqual(calls.slice(-3),['member.check','member.prepare','member.issue']);
});

test('Refuse changed terms, stale proof, switched wallet, cancellation, and a signature completing after sign-out', async t=>{
  const {page,show,service,button,visible,calls,prompts}=await fixture(t);
  await show('siwe-eoa');
  const reject=async()=>{
    await button('Request Estate Member').click();
    await visible('Couldn’t verify');
    await expect(page.getByText('private diagnostic')).toHaveCount(0);
    await button('Check again').click();
    await visible('Your approval needed');
  };
  service.refuse='member.prepare';
  await reject();
  service.refuse=null;
  const now=Math.floor(Date.now()/1000);
  for(const prepare of [{owner:'0x'+'c'.repeat(40)},{created:now-310,expires:now-10},{method:'passkey',controller:null}]) {
    service.prepare=prepare;
    await reject();
  }
  service.prepare={};
  service.override={digest:hash()};
  await reject();
  service.override={};
  const chain=service.chainId;
  service.chainId='0x1';
  await reject();
  service.chainId=chain;
  const expected=service.controller;
  service.controller='0x'+'e'.repeat(40);
  await reject();
  service.controller=expected;
  assert.ok(!prompts.includes('personal_sign'));
  service.cancel=true;
  await reject();
  service.cancel=false;
  service.wrongDigest=true;
  await reject();
  service.wrongDigest=false;
  let release;
  service.hold=new Promise(resolve=>{release=resolve;});
  await button('Request Estate Member').click();
  await expect.poll(()=>prompts.filter(p=>p==='personal_sign').length).toBe(3);
  await show(null);
  release();
  await show('email',{expires:now-1});
  await visible('Couldn’t verify');
  assert.ok(!calls.includes('member.issue'));
});

test('A pending issuance completes on a status check with no further approval, and a short session cannot start a request',async t=>{
  const {show,service,button,visible,calls,prompts}=await fixture(t);
  await show('passkey',{expires:Math.floor(Date.now()/1000)+120});
  await visible('Session ending');
  await expect(button('Request Estate Member')).toHaveCount(0);
  await show('siwe-eoa');
  await visible('Your approval needed');
  service.after='pending';
  await button('Request Estate Member').click();
  await visible('Pending');
  service.state='ready';
  await expect(button('Download credential')).toBeVisible({timeout:8000});
  assert.deepEqual(calls,['member.check','member.check','member.prepare','member.issue','member.check']);
  assert.equal(prompts.filter(op=>op==='personal_sign').length,1);
});

test('A new sign-in is asked for the signature once by itself, and declining leaves the button',async t=>{
  for (const [method,sign] of [['siwe-eoa','personal_sign'],['passkey','passkey']]) {
    const {page,show,visible,calls,prompts}=await fixture(t);
    await show(method,{},true,true);
    await visible('Verified now');
    assert.deepEqual(calls,['member.check','member.prepare','member.issue']);
    assert.deepEqual(prompts.filter(p=>p===sign),[sign]);
    assert.equal(await page.evaluate(()=>localStorage.length+sessionStorage.length),1);
  }
  const {show,service,button,visible,calls,prompts}=await fixture(t);
  const expires=Math.floor(Date.now()/1000)+600;
  service.cancel=true;
  await show('siwe-eoa',{expires},false,true);
  await visible('Your approval needed');
  assert.deepEqual(calls,['member.check','member.prepare','member.check']);
  await show(null);
  await show('siwe-eoa',{expires});
  await visible('Your approval needed');
  assert.equal(prompts.filter(p=>p==='personal_sign').length,1);
  service.cancel=false;
  await button('Request Estate Member').click();
  await visible('Verified now');
});
