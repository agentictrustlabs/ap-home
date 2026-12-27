// Run the actual cards and payment client. All providers are synthetic and purchases stop at the gate.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');

test('only the selected email rule reads or submits email for naming, AI or KMS', async t => {
  const { outputFiles } = await build({
    stdin: { resolveDir:fileURLToPath(home), loader:'tsx', contents:`
      import {createRoot} from 'react-dom/client';
      import {EstatePaysName} from './src/components/portal/naming/EstatePaysName';
      import {EstateServicesCard} from './src/components/portal/EstateServicesCard';
      import {loadEstateServices, buyNameEstatePays, prepayService} from './src/home/estate-services-client';
      const person = '0x'+'1'.repeat(40), token='test', via='email';
      window.reads = 0;
      window.exerciseClient = async () => {
        const cfg = await loadEstateServices();
        const args = { cfg, token, person, email:'stale@example.invalid' };
        await buyNameEstatePays({...args,label:'first',tld:'me',domainEmail:'owner@domain.invalid'});
        for (const kind of ['ai-tokens','kms']) await prepayService({...args,kind,amountText:'2',estatePays:true});
      };
      createRoot(document.getElementById('root')).render(<>
        <EstatePaysName owner={person} via={via} token={token} label="first" tld="me" available={true} />
        <EstateServicesCard person={person} via={via} token={token}/>
      </>);
    ` },
    platform:'browser', bundle:true, write:false, jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'fixtures',setup(builder) {
      builder.onResolve({filter:/\/(onboarding|credentials|chain|domain|connect-client|whitelabel\/config)$/},
        () => ({path:'ports',namespace:'fixture'}));
      builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`
        export const CHAIN = undefined, DEFAULT_RPC_URL='/rpc', TOWN_NAMING_ORIGIN='https://naming.example.invalid';
        export const whitelabel={brand:{name:'Test estate'}};
        export const readVerifiedEmails=async()=>{window.reads++;return ['saved@example.invalid'];};
        export const signHashFor=async()=>()=>{throw Error('unexpected signature')};
        const unused=()=>{throw Error('unexpected transaction')};
        export {unused as requestClaimTicket,unused as declareTypeCalls,unused as executeCalls,unused as presentRegisteredName};
      `}));
    }}],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const badge of ['member','email-verified']) {
    const page = await browser.newPage({serviceWorkers:'block'});
    page.setDefaultTimeout(4500);
    const posts = [], claims = [], failures = [];
    const kinds = ['naming','ai-tokens','kms'];
    const addr = '0x'+'2'.repeat(40);
    const origin = 'https://estate.example.invalid';
    const config = {enabled:true,coin:{coin:addr,services:addr,commonsSubregistries:{me:addr},chainId:1,commonsChainId:1},
      credits:{estateName:'Test estate',rules:[{badge,kinds},{badge:'email-verified',kinds}]}};
    page.on('pageerror',err=>failures.push(err.message));
    await page.route('**/*',route=>{
      const r = route.request();
      if (r.url()===origin+'/') return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'});
      if (r.url()===origin+'/connect/estate-services') return route.fulfill({json:config});
      if (r.url()===origin+'/connect/estate-services?name=first.me') return route.fulfill({json:{price:'1'}});
      if (r.url()===origin+'/rpc') return route.fulfill({json:{jsonrpc:'2.0',id:r.postDataJSON().id,result:'0x'+'0'.repeat(64)}});
      if (r.url()===origin+'/connect/estate-pay') {
        const body = r.postDataJSON();
        posts.push(body);
        return route.fulfill({json:body.preview ? {ok:true,left:'100000000'} : {ok:false,error:'stop at gate'}});
      }
      // One request asks for the ticket and the payment: `email` is the ticket's, `badgeEmail` the payment's.
      if (r.url()===origin+'/connect/naming-claim') {
        const body = r.postDataJSON();
        claims.push(body);
        posts.push({kind:'naming',...(Object.hasOwn(body,'badgeEmail')?{email:body.badgeEmail}:{})});
        return route.fulfill({json:{ok:false,error:'stop at gate'}});
      }
      // A hint with nothing in it: no name, address or session (Ring 0 spec 466 L45).
      if (r.url()===origin+'/a2a/custody/ready' && r.method()==='POST' && !r.postData() && !r.headers().authorization) return route.fulfill({status:204});
      failures.push('unexpected request');
      return route.abort();
    });
    await page.goto(origin);
    await page.addScriptTag({content:outputFiles[0].text});
    const requiresEmail = badge === 'email-verified';
    await expect.poll(()=>new Set(posts.filter(p=>p.preview).map(p=>p.kind)).size).toBe(3);
    await expect(page.getByLabel('Your verified email on this Home')).toHaveCount(requiresEmail ? 3 : 0);
    assert.equal(await page.evaluate(()=>window.reads),requiresEmail ? 3 : 0);
    await page.getByRole('button',{name:/Claim .*Test estate pays/}).click();
    for (const button of await page.getByRole('button',{name:/Prepay .*Test estate pays/}).all()) await button.click();
    await expect.poll(()=>posts.filter(p=>!p.preview).length).toBe(3);
    const boundary = posts.length;
    await page.evaluate(()=>window.exerciseClient());
    assert.equal(Object.hasOwn(claims[0],'email'),false);
    assert.equal(claims[1].email,'owner@domain.invalid');
    assert.equal(posts.length,boundary+3);
    for(const [i,p] of posts.entries()){
      assert.equal(Object.hasOwn(p,'email'),requiresEmail);
      if(requiresEmail) assert.equal(p.email,i<boundary?'saved@example.invalid':'stale@example.invalid');
    }
    assert.deepEqual(failures,[]);
    await page.close();
  }
});
