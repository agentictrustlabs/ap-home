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
      const root = createRoot(document.getElementById('root'));
      root.render(location.pathname === '/' ? <EmailAuthCard/> : <PrivateAgentSignIn/>);
    `},
    platform:'browser',bundle:true,write:false,jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"','process.env':'{}'},
    plugins:[{name:'fixtures',setup(b) {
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
          whitelabel={brand:{name:'Home'},onboarding:{credentialMethods:['email']}},
          loadPasskey=()=>null,registerPasskey=forbidden,signWithPasskey=forbidden,
          CHAIN_ID=34348,connectWallet=forbidden,personalSign=forbidden,remoteSignerActive=()=>false,
          isRemotePersonaSession=()=>false;
      `}));
    }}],
  });
  return outputFiles[0].text;
}

test('one verified email opens the private summary without provisioning or a second code', async t => {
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
      if (path==='/' || path==='/private-agent')
        return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'});
      const body=r.postDataJSON(), headers=r.headers();
      if (path==='/connect/private-agent') {
        assert.equal(headers['x-home-private'],'reserved-v1');
        if (!headers.cookie) return route.fulfill({status:403,json:{error:'No session'}});
        calls.push(body.action);
        if (body.action==='summary') return route.fulfill({json:{action:'summary',agent,method:'email',
          expires:Math.floor(Date.now()/1000)+60,chainId:34348,grants:[]}});
        if (body.action==='logout') return route.fulfill({json:{action:'logout'}});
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
      await page.getByTestId('email-auth-verify').click();
      await page.waitForURL(origin+'/private-agent');
      await page.addScriptTag({content:script});
    } else {
      await page.getByLabel('Email address').fill(address);
      await page.getByRole('button',{name:'Send code'}).click();
      await page.getByLabel('Six-digit code').fill(code);
      await page.getByRole('button',{name:'Verify and sign in'}).click();
    }
    await expect(page.getByText(/Verified and opened in [0-9.]+ seconds/)).toBeVisible();
    await expect(page.getByText(agent,{exact:true}).first()).toBeVisible();
    assert.deepEqual(await page.evaluate(()=>[document.cookie,localStorage.length,sessionStorage.length]),['',0,0]);
    await page.getByRole('button',{name:'Sign out of private agent'}).click();
    await expect(page.getByLabel('Email address')).toBeVisible();
    assert.deepEqual(calls,['/connect/email/start','/connect/email/verify','summary','logout']);
    assert.deepEqual(errors,[]);
    await page.close();
  }
});
