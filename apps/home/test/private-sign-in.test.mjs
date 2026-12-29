// A browser follows Home's actual normal or explicit email sign-in surface.
// The disposable endpoints model the already tested service cookie contract.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home = new URL('../',import.meta.url);
const { build } = createRequire(createRequire(new URL('../../package.json',home)).resolve('tsx'))('esbuild');

async function browserBundle() {
  const { outputFiles } = await build({
    stdin:{resolveDir:fileURLToPath(home),loader:'tsx',contents:`
      import { createRoot } from 'react-dom/client';
      import { EmailAuthCard } from './src/components/portal/EmailAuthCard';
      import { PrivateAgentSignIn } from './src/components/PrivateAgentSignIn';
      import { AgentHome } from './src/components/portal/AgentHome';
      const root = createRoot(document.getElementById('root'));
      root.render(document.body.hasAttribute('data-reserved') ? <AgentHome/> : location.pathname === '/' ? <EmailAuthCard/> : <PrivateAgentSignIn/>);
    `},
    platform:'browser',bundle:true,write:false,jsx:'automatic',loader:{'.css':'empty'},
    define:{'process.env.NODE_ENV':'"production"','process.env':'{}'},
    plugins:[{name:'fixtures',setup(b) {
      b.onResolve({filter:/^(next\/(link|navigation)|\.\/SidebarFootMenu)$/},()=>({path:'router',namespace:'test-router'}));
      b.onLoad({filter:/.*/,namespace:'test-router'},()=>({resolveDir:fileURLToPath(home),loader:'tsx',contents:`
        export default function Link({prefetch,...props}){ return <a {...props}/>; }
        export const usePathname=()=>location.pathname, useSearchParams=()=>new URLSearchParams(location.search);
        export function SidebarFootMenu(){ throw Error('ordinary user menu'); }
      `}));
      b.onResolve({filter:/\/(session|WorkingBar|onboarding|connect-client|chain-ready|domain|profile-store|whitelabel\/config|passkey|chain|wallet|remote-signer)$/},
        x=>x.path.startsWith('.') ? {path:'fixture',namespace:'test'} : undefined);
      b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:`
        function forbidden(){ throw Error('Unexpected ordinary Home session or deployment'); }
        export const useSession=()=>({openSession:forbidden}), WorkingBar=()=>null,
          secureHomeNoName=async (auth, opts)=>window.performSetup ? window.performSetup(auth,opts) : forbidden(),
          personPlanesComing=forbidden,signHashFor=forbidden,
          DEPLOYMENT_EPOCH='fixture1', SESSION_KEY='test-session', forgetActingAsReturn=()=>{},
          bootstrapWithPasskey=forbidden,bootstrapWithWallet=forbidden,deriveEoaSa=forbidden,
          derivePasskeySa=forbidden,isAgentDeployed=forbidden,passkeyLogin=forbidden,siweLogin=forbidden,
          addPasskeyCredential=forbidden,claimName=forbidden,fetchProfile=async token=>window.profile ? window.profile(token) : forbidden(),chainReady=()=>{},
          CENTRAL_AUTH_DOMAIN='home.example.test', nameLabel=forbidden,seedImpactProfileFields=forbidden,
          whitelabel={brand:{name:'Home'},footer:{credit:'',links:[]},onboarding:{credentialMethods:['email']}},
          loadPasskey=()=>null,registerPasskey=forbidden,signWithPasskey=forbidden,
          CHAIN_ID=34348,connectWallet=forbidden,personalSign=forbidden,remoteSignerActive=()=>false,
          isRemotePersonaSession=()=>false;
      `}));
    }}],
  });
  return outputFiles[0].text;
}

test('one verified email opens Today or the explicit private page without provisioning or a second code', async t => {
  const script = await browserBundle();
  const browser = await chromium.launch();
  t.after(()=>browser.close());
  const origin = 'https://home.example.test', agent = '0x'+'a'.repeat(40);
  const address = 'person@example.test', code = '154629';
  for (const explicit of [false,true]) {
    const page = await browser.newPage({serviceWorkers:'block',viewport:{width:390,height:850}});
    page.setDefaultTimeout(5000);
    const calls=[], errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',async route=>{
      const r=route.request(), path=new URL(r.url()).pathname;
      if (r.url() !== origin + path) { errors.push('wrong origin or URL parameters'); return route.abort(); }
      if (r.method()==='GET') {
        const reserved = path !== '/private-agent' && (await r.allHeaders()).cookie;
        return route.fulfill({contentType:'text/html', body:'<body'+(reserved?' data-reserved':'')+'><div id="root"></div></body>'});
      }
      const body=r.postDataJSON(), headers=await r.allHeaders();
      if (path==='/connect/private-agent') {
        assert.equal(headers['x-home-private'],'reserved-v1');
        if (!headers.cookie) return route.fulfill({status:403,json:{error:'No session'}});
        calls.push(body.action);
        if (body.action==='summary') return route.fulfill({json:{action:'summary',agent,method:'email',
          expires:Math.floor(Date.now()/1000)+60,chainId:34348,grants:[]}});
        if (body.action==='list') {
          assert.equal(headers['x-home-agent'],agent);
          assert.ok(['profile','setting'].includes(body.kind));
          return route.fulfill({json:{action:'list',kind:body.kind,records:[]}});
        }
        if (body.action==='logout') return route.fulfill({json:{action:'logout'},headers:{
          'set-cookie':'__Host-ap-private=; Secure; HttpOnly; Path=/; Max-Age=0; SameSite=Strict'}});

      }
      calls.push(path);
      assert.equal(headers['x-home-private'],explicit?'reserved-v1':undefined);
      if (path==='/connect/email/start') return route.fulfill({json:{ok:true,delivery:'sent'}});
      if (path==='/connect/email/verify') {
        assert.deepEqual(body,{email:address,otp:code});
        return route.fulfill({json:{status:'reserved',agent},headers:{
          'set-cookie':'__Host-ap-private=fixture; Secure; HttpOnly; Path=/; SameSite=Strict'}});
      }
      errors.push(path);
      return route.abort();
    });
    await page.goto(origin+(explicit?'/private-agent':'/'));
    await page.addScriptTag({content:script});
    if (!explicit) {
      await page.getByTestId('email-auth-input').fill(address);
      await page.getByTestId('email-auth-continue').click();
      await page.getByTestId('email-auth-code').fill(code);
      await Promise.all([page.waitForEvent('domcontentloaded'),page.getByTestId('email-auth-verify').click()]);
      assert.equal(page.url(),origin+'/');
      await page.addScriptTag({content:script});
    } else {
      await page.getByLabel('Email address').fill(address);
      await page.getByRole('button',{name:'Send code'}).click();
      await page.getByLabel('Six-digit code').fill(code);
      await page.getByRole('button',{name:'Verify and sign in'}).click();
    }
    await expect(page.getByText(/Verified and opened in [0-9.]+ seconds/)).toBeVisible();
    if (explicit) {
      await expect(page.getByText(agent,{exact:true}).first()).toBeVisible();
      await expect(page.getByRole('link',{name:'Open Home'})).toHaveAttribute('href','/');
    } else {
      await expect(page.getByTestId('personal-home')).toBeVisible();
      await expect(page.getByRole('heading',{name:'Today'})).toBeVisible();
      await expect(page.getByText('Set up profile',{exact:true})).toBeVisible();
    }
    assert.deepEqual(await page.evaluate(()=>[document.cookie,localStorage.length,sessionStorage.length]),['',0,0]);
    if (explicit) {
      await page.getByRole('button',{name:'Sign out of private agent'}).click();
      await expect(page.getByLabel('Email address')).toBeVisible();
    } else {
      await Promise.all([page.waitForEvent('domcontentloaded'), page.getByRole('button',{name:'Sign out',exact:true}).click()]);
      await page.addScriptTag({content:script});
      await expect(page.getByTestId('email-auth-input')).toBeVisible();
    }
    assert.deepEqual(calls,['/connect/email/start','/connect/email/verify','summary',...(explicit?[]:['list','list']),'logout']);
    assert.deepEqual(errors,[]);
    await page.close();
  }
});

test('setting up full Home needs a new code, a deliberate deployment approval and the same confirmed account', async t => {
  const script = await browserBundle();
  const browser = await chromium.launch();
  t.after(()=>browser.close());
  const origin = 'https://home.example.test', agent = '0x'+'a'.repeat(40), other = '0x'+'b'.repeat(40);
  for (const outcome of ['different-agent','denied','unconfirmed','verified']) {
    const page = await browser.newPage({serviceWorkers:'block',viewport:{width:390,height:844}});
    page.setDefaultTimeout(5000);
    const calls = [], errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    await page.context().addCookies([{ name:'__Host-ap-private', value:'fixture', secure:true, httpOnly:true, sameSite:'Strict', url:origin }]);
    await page.route('**/*',async route=>{
      const r = route.request(), path = new URL(r.url()).pathname;
      assert.equal(r.url(),origin+path);
      if (path === '/private-agent' || path === '/you')
        return route.fulfill({contentType:'text/html',body:'<meta name="referrer" content="same-origin"><div id="root"></div>'});
      const headers = await r.allHeaders(), body=r.postDataJSON();
      assert.equal(headers.origin,origin);
      assert.equal(headers.referer,origin+'/private-agent');
      assert.equal(headers['x-home-private'],'reserved-v1');
      assert.equal(headers.authorization,undefined);
      if (path === '/connect/private-agent') {
        calls.push(body.action);
        if (body.action==='summary') return route.fulfill({json:{action:'summary',method:'email',agent,
          expires:Math.floor(Date.now()/1000)+60,chainId:34348,grants:[]}});
        if (body.action==='logout') return route.fulfill({json:{action:'logout'}});
      }
      assert.equal(headers['x-home-setup'],'deploy-v1');
      assert.equal(headers['x-home-agent'],agent);
      assert.equal(body.email,'same@example.test');
      calls.push(path);
      if (path === '/connect/email/start') return route.fulfill({json:{ok:true,delivery:'sent'}});
      if (path === '/connect/email/verify') {
        assert.equal(body.otp,'123456');
        return outcome==='denied' ? route.fulfill({status:403,json:{error:'refused'}})
          : route.fulfill({json:{status:'issued',token:'setup-token',agent:outcome==='different-agent'?other:agent,setup:true,via:'email',custody:true}});
      }
      errors.push(path);
      return route.abort();
    });
    await page.exposeFunction('performSetup',(auth,opts)=>{
      calls.push('deploy');
      assert.deepEqual(auth,{token:'setup-token'});
      assert.deepEqual(opts,{reservedEmailAgent:agent});
      return {ok:true,home:{address:agent,name:''}};
    });
    await page.exposeFunction('profile',token=>{
      calls.push('confirmed');
      assert.equal(token,'setup-token');
      return {agent:'eip155:34348:'+agent,deployed:outcome!=='unconfirmed'};
    });
    await page.goto(origin+'/private-agent');
    await page.addScriptTag({content:script});
    const click = name=>page.getByRole('button',{name,exact:true}).click();
    await click('Set up full Home');
    await expect(page.getByText(/can submit transactions and incur fees/)).toBeVisible();
    await page.getByLabel('Same email address').fill('Same@example.test');
    await expect(page.getByRole('button',{name:'Send setup code'})).toBeDisabled();
    assert.deepEqual(calls,['summary']);
    await page.getByRole('checkbox').check();
    await click('Send setup code');
    await page.getByLabel('New six-digit code').fill('123456');
    assert.deepEqual(calls,['summary','/connect/email/start']);
    await click('Verify and deploy');
    if (outcome === 'verified') {
      await page.waitForURL(origin+'/you');
      assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('test-session'))),
        {token:'setup-token',via:'email',deploymentEpoch:'fixture1'});
      assert.deepEqual(calls,['summary','/connect/email/start','/connect/email/verify','deploy','confirmed','logout']);
    } else {
      await expect(page.getByText(/Setup could not be confirmed/)).toBeVisible();
      assert.equal(page.url(),origin+'/private-agent');
      assert.equal(await page.evaluate(()=>localStorage.length),0);
      assert.equal(calls.includes('deploy'),outcome==='unconfirmed');
    }
    assert.deepEqual(errors,[]);
    await page.close();
  }
});

test('private Home isolates normal routes and clears data on session changes, expiry and refusal', async t => {
  const script = await browserBundle();
  const browser = await chromium.launch();
  t.after(()=>browser.close());
  const origin = 'https://home.example.test', agent = '0x'+'a'.repeat(40);
  const page = await browser.newPage({serviceWorkers:'block', viewport:{width:375,height:812}});
  const calls=[],errors=[];
  let accepted=true, seconds=90;
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const req=route.request(), url=new URL(req.url());
    if (url.origin!==origin) { errors.push('external URL'); return route.abort(); }
    if (req.method()==='GET') return route.fulfill({contentType:'text/html',
      body:'<body data-reserved><div id="root"></div></body>'});
    if (url.pathname!=='/connect/private-agent') {errors.push('wrong path'); return route.abort();}
    const {action,kind}=req.postDataJSON();
    calls.push(action);
    const headers=await req.allHeaders();
    assert.equal(headers.authorization,undefined);
    assert.equal(headers['x-home-private'],'reserved-v1');
    if (!accepted) return route.fulfill({status:403,json:{}});
    if (action==='summary') return route.fulfill({json:{action,agent,method:'email',
      expires:Math.floor(Date.now()/1000)+seconds,chainId:34348,grants:[]}});
    if (action==='list') {
      assert.equal(headers['x-home-agent'],agent);
      return route.fulfill({json:{action,kind,records:kind==='profile' ? [
        {title:'Sample agent',revision:1,id:crypto.randomUUID()},
      ]:[]}});
    }
    errors.push(action);
    return route.abort();
  });
  const open=async path=>{
    await page.goto(origin+path);
    await page.addScriptTag({content:script});
  };
  await open('/security');
  await page.getByRole('button',{name:'Review deployment'}).click();
  await expect(page.getByRole('button',{name:'Send setup code'})).toBeDisabled();
  await page.getByRole('button',{name:'Keep using private agent'}).click();
  await open('/you?run=example');
  await expect(page.getByText(/No approval was sent/)).toBeVisible();
  await open('/vault-key');
  await expect(page.getByText('This area needs a deployed account')).toBeVisible();
  await open('/settings');
  await expect(page.getByLabel('First shortcut')).toBeVisible();
  await expect(page.getByText('Sample agent',{exact:true})).toBeVisible();
  await page.evaluate(()=>{const b=new BroadcastChannel('ap:private-session');b.postMessage('changed');b.close();});
  await expect(page.getByTestId('personal-home')).toHaveCount(0);
  await expect(page.getByText('Sample agent',{exact:true})).toHaveCount(0);
  seconds=2;
  await open('/');
  await expect(page.getByText('Today',{exact:true}).first()).toBeVisible();
  await expect(page.getByTestId('personal-home')).toHaveCount(0);
  accepted=false;
  await open('/library');
  await expect(page.getByText(/Sign in again to continue/)).toBeVisible();
  await expect(page.getByTestId('personal-home')).toHaveCount(0);
  assert.deepEqual(errors,[]);
  assert.ok(calls.every(action=>['summary','list'].includes(action)));
});
