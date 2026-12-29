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
      import { ReservedSecurity } from './src/components/portal/ReservedSections';
      import { PortalFrame } from './src/components/portal/PortalFrame';
      import { ReservedGate, PersonPageGuard, withPersonalSection } from './src/components/portal/AgentHome';
      import { SessionProvider, useSession } from './src/context/session';
      import HomeDashboard from './app/(portal)/page';
      const ordinary = () => { throw Error('Ordinary page mounted in a reserved session'); };
      const routes = {'/':HomeDashboard, '/security':()=> <ReservedSecurity session={useSession().reserved}/>,
        '/profile':()=> <h1>Profile</h1>, '/library':withPersonalSection('note',ordinary)};
      function RoutedPage() {
        const {reserved, session, profile, agentAddress, agentDeployed} = useSession();
        if (!reserved || session || profile || reserved.agent!==agentAddress || agentDeployed)
          throw Error('Private and normal sessions crossed');
        const Page=routes[location.pathname]??ordinary;
        return <Page/>;
      }
      const root = createRoot(document.getElementById('root'));
      root.render(document.body.hasAttribute('data-reserved') ? <ReservedGate><PortalFrame><PersonPageGuard><RoutedPage/></PersonPageGuard></PortalFrame></ReservedGate>
        : location.pathname === '/' ? <SessionProvider><EmailAuthCard/></SessionProvider> : <PrivateAgentSignIn/>);
    `},
    platform:'browser',bundle:true,write:false,jsx:'automatic',loader:{'.css':'empty'},
    define:{'process.env.NODE_ENV':'"production"','process.env':'{}'},
    plugins:[{name:'fixtures',setup(b) {
      b.onResolve({filter:/^(next\/(link|navigation))$/},()=>({path:'router',namespace:'test-router'}));
      b.onLoad({filter:/.*/,namespace:'test-router'},()=>({resolveDir:fileURLToPath(home),loader:'tsx',contents:`
        export default function Link({prefetch,...props}){ return <a {...props}/>; }
        export const usePathname=()=>location.pathname, useSearchParams=()=>new URLSearchParams(location.search);
      `}));
      b.onResolve({filter:/\/(WorkingBar|onboarding|connect-client|chain-ready|domain|whitelabel\/config|passkey|chain|wallet|remote-signer|server-client|estate-credentials-client|sso-cookie|oidc-clients|ensure-playbook|persona-custody|treasury-birthright|naming-price|rooted-naming|home-routing|reverse-name|PersonalEmailCredentials|CredentialRequests|TodayView|stewardship|AgentSwitcher|AlertBell|use-avatar|csrf)$/},
        x=>x.path.startsWith('.') ? {path:'fixture',namespace:'test'} : undefined);
      b.onLoad({filter:/.*/,namespace:'test'},()=>({contents:`
        function forbidden(){ window.unexpectedOrdinary=true; throw Error('Unexpected ordinary Home session or deployment'); }
        export const WorkingBar=()=>null, PersonalEmailCredentials=forbidden, CredentialRequests=forbidden, TodayView=()=>null, AgentSwitcher=forbidden, AlertBell=forbidden, useOwnPhoto=forbidden, useAvatar=()=>null,
          AUD='fixture', cacheConnectionCustodian=forbidden, declareEstate=forbidden, listManagedAgents=forbidden,
          exchangeCode=forbidden, estateCredentialsBegun=forbidden, finishEstateCredentials=forbidden,
          requestEstateCredentials=forbidden, parseAgentSubdomain=forbidden, setSsoCookie=forbidden,
          readSsoCookie=()=>null, clearSsoCookie=forbidden, isAllowedRelyingOrigin=forbidden,
          clientAllowsRedirect=forbidden, clientAllowsTemplate=forbidden, getClient=forbidden,
          ensurePlaybook=forbidden, activateInteractionsIfNeeded=forbidden, activateVaultIfNeeded=forbidden,
          flushPendingPlaneGrants=forbidden, personPlanesInPlace=forbidden, moveStewardedAgents=forbidden,
          refreshStewardedGrantCoverage=forbidden, resolveVia=forbidden, isDemoCustodyHome=forbidden,
          ensurePersonTreasury=forbidden,isPricedTld=forbidden,namesRoot=forbidden,OWNER_CHOOSES_HOME_ROUTE=false,
          PRIVATE_HOME_CREDENTIALS=true, ESTATE_NAME='fixture', NEW_PERSON_TLD='person', EXPLORER='',
          reverseAgentName=forbidden, stewardedThings=()=>[], csrfHeaders=forbidden, ensureCsrfToken=forbidden,
          secureHomeNoName=async (auth, opts)=>window.performSetup ? window.performSetup(auth,opts) : forbidden(),
          personPlanesComing=forbidden,signHashFor=forbidden,
          DEPLOYMENT_EPOCH='fixture1',
          bootstrapWithPasskey=forbidden,bootstrapWithWallet=forbidden,deriveEoaSa=forbidden,
          derivePasskeySa=forbidden,isAgentDeployed=forbidden,passkeyLogin=forbidden,siweLogin=forbidden,
          addPasskeyCredential=forbidden,claimName=forbidden,fetchProfile=async token=>window.profile ? window.profile(token) : forbidden(),chainReady=()=>{},
          CENTRAL_AUTH_DOMAIN='home.example.test', nameLabel=forbidden,
          whitelabel={brand:{name:'Home',community:'Community'},services:{devices:true,connectedApps:true},copy:{portalYouLabel:'Person',portalManageHeading:'Manage'},footer:{credit:'',links:[]},onboarding:{credentialMethods:['email']}},
          loadPasskey=()=>null,registerPasskey=forbidden,signWithPasskey=forbidden,
          CHAIN_ID=34348,connectWallet=forbidden,personalSign=forbidden,remoteSignerActive=()=>false,
          isRemotePersonaSession=()=>false;
      `}));
    }}],
  });
  return outputFiles[0].text;
}

async function personalRead(route,agent,calls,access) {
  const r=route.request(), path=new URL(r.url()).pathname;
  const headers=await r.allHeaders();
  assert.equal(headers['x-home-private'],'reserved-v1');
  assert.equal(headers['x-home-agent'],agent);
  assert.equal(headers.authorization,undefined);
  assert.equal(headers.origin,'https://home.example.test');
  const prefix='/a2a/interactions/'+agent+'/';
  assert.ok(path.startsWith(prefix));
  const op=path.slice(prefix.length);
  const body=r.postDataJSON();
  calls.push(op);
  if (op==='profile.status') {
    assert.deepEqual(body,{});
    return route.fulfill({json:{op,enabled:access.enabled,expires:access.enabled?access.expires:null,
      ...(access.manual?{manual:true}:{})}});
  }
  if (op==='profile.open') {
    assert.ok(access.auto && !access.enabled,'only open personal profile once from a direct Home visit');
    assert.deepEqual(body,{});
    access.enabled=true;
    return route.fulfill({json:{op,enabled:true,expires:access.expires}});
  }
  if (op==='record.get') {
    assert.ok(access.enabled,'no profile read before access is confirmed');
    assert.deepEqual(body,{recordType:'impact-profile'});
    if (access.empty) return route.fulfill({json:{ok:true,revision:0,record:null}});
    return route.fulfill({json:{ok:true,revision:1,record:{v:1,contact:{firstName:'Sample',lastName:'agent'}}}});
  }
  assert.equal(op,'personal.record');
  assert.deepEqual(body,{command:{action:'list',kind:'setting'}});
  return route.fulfill({json:{op,result:{...body.command,records:[]}}});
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
    const access={enabled:false,auto:!explicit,empty:true,expires:Math.floor(Date.now()/1000)+60};
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',async route=>{
      const r=route.request(), path=new URL(r.url()).pathname;
      if (r.url() !== origin + path) { errors.push('wrong origin or URL parameters'); return route.abort(); }
      if (r.method()==='GET') {
        const reserved = path !== '/private-agent' && (await r.allHeaders()).cookie;
        return route.fulfill({contentType:'text/html', body:'<body'+(reserved?' data-reserved':'')+'><div id="root"></div></body>'});
      }
      if (path.startsWith('/a2a/')) return personalRead(route,agent,calls,access);
      const body=r.postDataJSON(), headers=await r.allHeaders();
      if (path==='/connect/private-agent') {
        assert.equal(headers['x-home-private'],'reserved-v1');
        if (!headers.cookie) return route.fulfill({status:403,json:{error:'No session'}});
        calls.push(body.action);
        if (body.action==='summary') return route.fulfill({json:{action:'summary',agent,method:'email',
          expires:access.expires,chainId:34348,grants:[]}});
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
      await expect(page.getByText(/Edit your profile/)).toBeVisible();
      const sidebar=page.locator('.portal-sidebar-scroll');
      await expect(sidebar.getByText('Work',{exact:true})).toBeVisible();
      await expect(sidebar.getByText('Friends',{exact:true})).toBeVisible();
      await expect(sidebar.locator('a[href="/library"]')).toHaveCount(1);
      await expect(sidebar.locator('a[href="/messages"]')).toHaveCount(0);
      await expect(sidebar.getByRole('link',{name:'Messages'})).toBeDisabled();
      await expect(page.locator('.portal-bottomnav').getByRole('link',{name:'Messages'})).toBeDisabled();
      await page.getByRole('button',{name:'More',exact:true}).click();
      const drawer=page.getByRole('dialog');
      await expect(drawer.getByRole('link',{name:'Messages',exact:true})).toBeDisabled();
      await expect(drawer.getByRole('link',{name:'Profile',exact:true})).toHaveAttribute('href','/profile');
      await expect(drawer.getByRole('link',{name:'Naming',exact:true})).toBeDisabled();
      await drawer.getByRole('button',{name:'Close',exact:true}).click();
      await expect(page.getByTestId('ask-toggle')).toBeDisabled();
      await page.locator('.identity-chip').click();
      await expect(page.getByRole('menuitem',{name:'Security',exact:true})).toHaveAttribute('href','/security');
      await expect(page.getByRole('menuitem',{name:'Connected',exact:true})).toBeDisabled();
    }
    assert.deepEqual(await page.evaluate(()=>[document.cookie,localStorage.length,sessionStorage.length]),['',0,0]);
    if (explicit) {
      await page.getByRole('button',{name:'Sign out of private agent'}).click();
      await expect(page.getByLabel('Email address')).toBeVisible();
    } else {
      await Promise.all([page.waitForEvent('domcontentloaded'), page.getByTestId('identity-signout').click()]);
      await page.addScriptTag({content:script});
      await expect(page.getByTestId('email-auth-input')).toBeVisible();
    }
    assert.deepEqual(calls.slice(0,3),['/connect/email/start','/connect/email/verify','summary']);
    assert.deepEqual(calls.slice(3,-1),explicit?[]:['profile.status','profile.open','record.get']);
    assert.equal(calls.at(-1),'logout');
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
    await click('Review deployment');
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
      assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('agenticprimitives:demo-sso:session'))),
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
  const access={enabled:true,auto:false,expires:0};
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const req=route.request(), url=new URL(req.url());
    if (url.origin!==origin) { errors.push('external URL'); return route.abort(); }
    if (req.method()==='GET') return route.fulfill({contentType:'text/html',
      body:'<body data-reserved><div id="root"></div></body>'});
    if (url.pathname.startsWith('/a2a/')) {
      assert.ok(accepted,'no profile or record access after refusal');
      return personalRead(route,agent,calls,access);
    }
    if (url.pathname!=='/connect/private-agent') {errors.push('wrong path'); return route.abort();}
    const {action}=req.postDataJSON();
    calls.push(action);
    const headers=await req.allHeaders();
    assert.equal(headers.authorization,undefined);
    assert.equal(headers['x-home-private'],'reserved-v1');
    if (!accepted) return route.fulfill({status:403,json:{}});
    if (action==='summary') {
      access.expires=Math.floor(Date.now()/1000)+seconds;
      return route.fulfill({json:{action,agent,method:'email',expires:access.expires,chainId:34348,grants:[]}});
    }
    errors.push(action);
    return route.abort();
  });
  // A previous ordinary sign-in might still be stored on this origin.
  // No reserved route can restore it, use it for a request or replace it.
  const stored=JSON.stringify({token:'earlier-token',via:'email',deploymentEpoch:'fixture1'});
  await page.addInitScript(value=>localStorage.setItem('agenticprimitives:demo-sso:session',value),stored);
  const checkIsolation=async()=>{
    assert.deepEqual(await page.evaluate(()=>[
      localStorage.getItem('agenticprimitives:demo-sso:session'),Boolean(window.unexpectedOrdinary),
    ]),[stored,false]);
  };
  const open=async path=>{
    if (page.url().startsWith(origin)) await checkIsolation();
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
  await open('/messages');
  await expect(page.getByText('This area needs a deployed account')).toBeVisible();
  await open('/security');
  await expect(page.locator('.identity-chip')).toHaveAttribute('aria-label','Sample agent');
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
  await checkIsolation();
  assert.ok(calls.every(action=>['summary','personal.record','profile.status','record.get'].includes(action)));
});

test('Google opens the owner profile only on direct Home and never reopens withdrawn access', async t=>{
  const script=await browserBundle(), browser=await chromium.launch();
  t.after(()=>browser.close());
  const origin='https://home.example.test',agent='0x'+'a'.repeat(40);
  for (const [path,manual] of [['/security',false],['/?run=example',false],['/',true],['/',false]]) {
    const page=await browser.newPage({serviceWorkers:'block'});
    const calls=[],errors=[];
    const access={enabled:false,manual,auto:path==='/' && !manual,
      expires:Math.floor(Date.now()/1000)+120};
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',async route=>{
      const request=route.request(), url=new URL(request.url());
      if (url.origin!==origin) {errors.push('external request');return route.abort()}
      if (request.method()==='GET' && request.url()===origin+path)
        return route.fulfill({contentType:'text/html',body:'<body data-reserved><div id="root"></div></body>'});
      if (url.pathname==='/connect/private-agent' && request.postDataJSON().action==='summary')
        return route.fulfill({json:{action:'summary',method:'google',agent,chainId:34348,expires:access.expires,grants:[]}});
      if (url.pathname.startsWith('/a2a/')) return personalRead(route,agent,calls,access);
      errors.push('unexpected route');
      return route.abort();
    });
    await page.goto(origin+path);
    await page.addScriptTag({content:script});
    await expect(page.getByTestId('personal-home')).toBeVisible();
    if (access.auto) {
      await expect(page.locator('.identity-chip')).toHaveAttribute('aria-label','Sample agent');
      assert.deepEqual(calls,['profile.status','profile.open','record.get']);
    } else {
      await expect.poll(()=>calls).toEqual(['profile.status']);
      if (path.includes('?')) await expect(page.getByText(/No approval was sent/)).toBeVisible();
      await expect(page.getByText('Sample agent',{exact:true})).toHaveCount(0);
      assert.deepEqual(calls,['profile.status']);
    }
    assert.deepEqual(errors,[]);
    await page.close();
  }
});
