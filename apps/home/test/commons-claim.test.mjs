// Offline Home card with real ticket/payment client and isolated endpoints. No account, mail or coin.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');
const owner = '0x' + 'ab'.repeat(20), other = '0x' + 'cd'.repeat(20);
const hash = '0x' + '12'.repeat(32), address = '0x' + '11'.repeat(20);
const origin = 'https://estate.example.invalid';

test('Commons checks the owner before offering payment and follows only the submitted transaction across reloads', async t => {
  const { outputFiles } = await build({
    stdin: { resolveDir:fileURLToPath(home), loader:'tsx', contents:`
      import {createRoot} from 'react-dom/client';
      import {CommonsNameCard} from './src/components/portal/naming/CommonsNameCard';
      const root = createRoot(document.getElementById('root'));
      window.done=[]; window.submissions=[];
      window.show = (owner, initialLabel) => root.render(<CommonsNameCard owner={owner} via="email" token="test-only-session"
        tld="me" initialLabel={initialLabel} onDone={n => window.done.push(n)}/>);
      window.show('${owner}', 'first');
    ` },
    platform:'browser', bundle:true, write:false, jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'fixtures',setup(builder) {
      builder.onResolve({filter:/\/(onboarding|credentials|chain|domain|rooted-naming|connect-client|whitelabel\/config)$/},
        () => ({path:'ports',namespace:'fixture'}));
      builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`
        export const CHAIN = undefined, CHAIN_ID=1, DEFAULT_RPC_URL='/rpc', TOWN_NAMING_ORIGIN='${origin}';
        export const whitelabel={brand:{name:'Test estate'}}, nameLabel=s=>s, namesRoot=()=>({chainId:2});
        export const signHashFor=async()=>()=>{throw Error('unexpected signature')};
        export const requestClaimTicket=async()=>({ok:true,ticket:{price:1n,expiry:2n},signature:'0x00'});
        export const executeCalls=async(owner,sign,calls,options)=>{
          window.submissions.push({owner,options});
          return {ok:true,txHash:'${hash}'};
        };
        const unused=()=>{throw Error('unexpected operation')};
        export {unused as declareTypeCalls,unused as readVerifiedEmails,unused as presentRegisteredName};
      `}));
    }}],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({serviceWorkers:'block'});
  page.setDefaultTimeout(6000);
  const config = {enabled:true,coin:{coin:address,services:address,commonsSubregistries:{me:address},chainId:1,commonsChainId:2},
    credits:{estateName:'Test estate',rules:[{badge:'member',kinds:['naming']}]}};
  const payment = {estate:hash,rule:hash,person:owner,limit:'5',chainId:'2',service:address,kind:hash,
    amount:'1',dataHash:hash,bind:hash,expiry:'2',nonce:hash};
  const failures = [], receipts = [], posts = [];
  let claim = {state:'claimed',name:'previous.me'}, state = 'pending';
  page.on('pageerror',err=>failures.push(err.message));
  await page.route('**/*',route=>{
    const r = route.request(), u = new URL(r.url()), q = u.searchParams;
    if (u.origin !== origin) { failures.push('outside origin'); return route.abort(); }
    if (u.pathname==='/') return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'});
    if (u.pathname==='/connect/estate-services') {
      if (!u.search) return route.fulfill({json:config});
      if (q.has('name')) return route.fulfill({json:{price:'1'}});
      if (q.has('tx')) {
        receipts.push({query:Object.fromEntries(q),method:r.method(),auth:r.headers().authorization});
        return route.fulfill({json:{payment:{state}}});
      }
      if (r.headers().authorization || ![owner,other].includes(q.get('owner')) || q.get('tld')!=='me') failures.push('invalid public owner check');
      return claim ? route.fulfill({json:{claim}}) : route.fulfill({status:503,json:{}});
    }
    if (u.pathname==='/api/name/first.me') return route.fulfill({json:{status:'available'}});
    if (u.pathname==='/rpc') return route.fulfill({json:{jsonrpc:'2.0',id:r.postDataJSON().id,result:'0x'+'0'.repeat(64)}});
    if (u.pathname==='/connect/estate-pay' || u.pathname==='/connect/naming-claim') {
      const body = r.postDataJSON();
      posts.push(body);
      return route.fulfill({json:body.preview ? {ok:true,left:'100'} : {ok:true,payment,signature:'0x00',data:'0x00',credits:address}});
    }
    // A hint with nothing in it: no name, address or session (Ring 0 spec 466 L45).
    if (r.url()===origin+'/a2a/custody/ready' && r.method()==='POST' && !r.postData() && !r.headers().authorization) return route.fulfill({status:204});
    failures.push('unexpected request');
    return route.abort();
  });
  const start = async () => {
    await page.goto(origin);
    await page.addScriptTag({content:outputFiles[0].text});
  };
  const field = page.getByLabel('New .me name');
  const retry = page.getByRole('button',{name:'Check again'});
  const pay = page.getByRole('button',{name:/Claim .*Test estate pays/});
  const body = page.locator('body');
  await start();
  await expect(body).toContainText('Your agent already owns previous.me');
  await expect(field).toHaveCount(0);
  claim = {state:'claimed'};
  await start();
  await expect(body).toContainText('already used its .me claim');
  await expect(body).not.toContainText('owns');
  await expect(field).toHaveCount(0);
  claim = null;
  await start();
  await expect(retry).toBeVisible();
  await expect(field).toHaveCount(0);
  claim = {state:'unused',name:'conflicting.me'};
  await retry.click();
  await expect(retry).toBeVisible();
  await expect(field).toHaveCount(0);
  assert.equal(posts.length,0);

  claim = {state:'unused'};
  await retry.click();
  await pay.click();
  await expect(body).toContainText('payment for first.me is pending');
  await expect(field).toHaveCount(0);
  assert.deepEqual(await page.evaluate(()=>window.submissions),[{owner,options:{singleSubmission:true}}]);
  assert.deepEqual(await page.evaluate(()=>Object.values(sessionStorage).map(JSON.parse)),[{label:'first',tx:hash}]);
  state='unavailable';
  await start();
  await expect(body).toContainText('couldn’t confirm the payment');
  await expect(pay).toHaveCount(0);
  const count = receipts.length;
  await page.evaluate(o=>window.show(o,'second'),other);
  await expect(field).toHaveValue('second');
  await expect(body).not.toContainText('first.me');
  assert.equal(receipts.length,count);

  state='refunding';
  await page.evaluate(o=>window.show(o,'different'),owner);
  await expect(body).toContainText('declined the claim for first.me');
  await expect(body).toContainText('refund is on its way');
  state='refunded';
  await retry.click();
  await expect(body).toContainText('payer received a refund');
  assert.equal(posts.filter(p=>!p.preview).length,1);
  assert.deepEqual(await page.evaluate(()=>window.done),[]);
  await page.getByRole('button',{name:'Close receipt'}).click();
  await field.fill('first');
  state='pending';
  await pay.click();
  await expect(body).toContainText('payment for first.me is pending');
  state='claimed';
  await expect(body).toContainText('AP Commons accepted the claim for first.me',{timeout:8500});
  await expect(body).not.toContainText('is yours');
  assert.deepEqual(await page.evaluate(()=>window.done),[]);
  claim = {state:'claimed',name:'first.me'};
  await retry.click();
  await expect(body).toContainText('first.me is yours on AP Commons');
  assert.deepEqual(await page.evaluate(()=>window.done),['first.me']);
  assert.equal(posts.filter(p=>!p.preview).length,2);
  assert.ok(posts.every(p=>!Object.hasOwn(p,'email')));
  for(const receipt of receipts) assert.deepEqual(receipt,{method:'GET',auth:'Bearer test-only-session',query:{owner,tld:'me',label:'first',tx:hash}});
  assert.deepEqual(failures,[]);
});
