// Real React editors, same-origin record client and shared response schemas.
// Only the authenticated service boundary and selected chain are fixtures.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home=new URL('../',import.meta.url);
const {build}=createRequire(createRequire(new URL('../../package.json',home)).resolve('tsx'))('esbuild');
const agent='0x'+'a'.repeat(40);
const origin='https://home.example.test';

async function editor() {
  const {outputFiles}=await build({
    stdin:{resolveDir:fileURLToPath(home),loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client';
      import {AgentRecords} from './src/components/portal/AgentRecords';
      const root=createRoot(document.getElementById('root'));
      window.show=(kind,initialId)=>root.render(<AgentRecords key={kind} agent="${agent}" kind={kind} initialId={initialId}/>);
    `},
    platform:'browser',bundle:true,write:false,outfile:'editor.js',jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"','process.env':'{}'},
    plugins:[{name:'fixture-network',setup(b){
      b.onResolve({filter:/\/lib\/chain$/},()=>({path:'chain',namespace:'fixture'}));
      b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const CHAIN_ID=34348;'}));
    }}],
  });
  return {script:outputFiles.find(f=>f.path.endsWith('.js')).text,
    css:(await readFile(new URL('app/globals.css',home),'utf8'))+outputFiles.find(f=>f.path.endsWith('.css')).text};
}

async function fixture(t) {
  const bundle=await editor(), browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:360,height:800},serviceWorkers:'block'});
  const records=new Map(),retired=new Set(),errors=[],calls=[];
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.message));
  let failure,remaining=0;
  await page.route('**/*',async route=>{
    const req=route.request();
    if (req.url()===origin+'/') return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'});
    if (req.url()!==origin+'/connect/private-agent' || req.method()!=='POST' ||
      req.headers()['x-home-agent']!==agent || req.headers()['x-home-private']!=='reserved-v1') {
      errors.push('unexpected request '+req.url()); return route.abort();
    }
    const cmd=req.postDataJSON(), {action,kind}=cmd;
    calls.push(cmd);
    if (failure===action && remaining--===0) { failure=null; return route.fulfill({status:403}); }
    if (!records.has(kind)) records.set(kind,new Map());
    const items=records.get(kind);
    const ok=data=>route.fulfill({json:{action,kind,...data}});
    if (action==='list') return ok({records:[...items.values()].map(({id,title,revision})=>({id,title,revision}))});
    if (action==='get') return ok({record:items.get(cmd.id)});
    if (action==='save') {
      const r=cmd.record;
      if (!retired.has(r.id) && r.revision===(items.get(r.id)?.revision??0)) {
        const record={...r,revision:r.revision+1};
        items.set(r.id,record);
        return ok({record});
      }
    }
    if (action==='remove' && items.get(cmd.id)?.revision===cmd.revision) {
      items.delete(cmd.id);retired.add(cmd.id);
      return ok({id:cmd.id});
    }
    return route.fulfill({status:409});
  });
  await page.goto(origin);
  await page.addStyleTag({content:bundle.css});
  await page.addScriptTag({content:bundle.script});
  t.after(()=>assert.deepEqual(errors,[]));
  return {page,records,calls,fail:(action,after=0)=>{failure=action;remaining=after;},
    show:(kind,initialId)=>page.evaluate(([k,id])=>window.show(k,id),[kind,initialId]),
    button:name=>page.getByRole('button',{name,exact:true})};
}

test('all six private editors create, read, edit and confirm deletion on mobile and desktop',async t=>{
  const {page,records,button,show}=await fixture(t);
  for (const kind of ['profile','contact','note','task','memory','playbook']) {
    if (kind==='task') await page.setViewportSize({width:1240,height:840});
    await show(kind);
    await button('New '+kind).click();
    const title='My '+kind;
    await page.locator('form input').first().fill(title);
    const text='<img src=x>\nA private draft';
    await page.locator('form textarea').first().fill(text);
    if (kind==='task') await page.getByLabel('Due date').fill('2028-02-29');
    await button('Save '+kind).click();
    await expect(page.getByText('Saved.',{exact:true})).toBeVisible();
    await expect(page.locator('.agent-record-value').filter({hasText:'<img'})).toHaveText(text);
    await expect(page.locator('img')).toHaveCount(0);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    if (kind==='task') { await button('Mark complete').click(); await expect(button('Reopen task')).toBeVisible(); }
    await button('Back to list').click();
    if (kind==='profile') await expect(button('New profile')).toHaveCount(0);
    else {
      if (kind==='task') {
        await expect(page.getByText('Due 2028-02-29')).toBeVisible();
        await expect(page.getByText('Done',{exact:true})).toBeVisible();
      }
      await page.getByLabel('Search titles').fill('missing');
      await expect(button(title)).toHaveCount(0);
      await button('Clear').click();
    }
    await button(title).click();
    await button('Edit').click();
    await page.locator('form input').first().fill('Updated');
    await button('Save '+kind).click();
    await expect(page.getByText('Updated',{exact:true})).toBeVisible();
    const saved=[...records.get(kind).values()][0];
    assert.equal(saved.revision,kind==='task'?3:2);
    await button('Delete').click();
    await button('Keep '+kind).click();
    await button('Delete').click();
    await button('Confirm deletion').click();
    await expect(button('New '+kind)).toBeVisible();
    assert.equal(records.get(kind).size,0);
  }
});

test('errors stay distinct from empty, stale edits retain the draft and backup restore requires review',async t=>{
  const {page,records,button,show,calls,fail}=await fixture(t);
  fail('list');await show('note');
  await expect(page.getByText(/could not be loaded/)).toBeVisible();
  await expect(button('New note')).toHaveCount(0);
  await button('Refresh').click();
  await button('New note').click();
  await page.locator('form input').first().fill('Reference');
  await page.locator('textarea').fill('🐝'.repeat(8200));
  await expect(button('Save note')).toBeDisabled();
  await page.locator('textarea').fill('Saved content');
  await button('Save note').click();
  await button('Edit').click();
  const saved=[...records.get('note').values()][0];
  saved.revision++;
  await page.locator('textarea').fill('Unsaved draft');
  await button('Save note').click();
  await expect(page.getByText(/Save unconfirmed/)).toBeVisible();
  await expect(page.locator('textarea')).toHaveValue('Unsaved draft');
  await button('Cancel').click();
  await button('Back to list').click();
  await button('Refresh').click();
  await page.locator('summary').click();
  const event=page.waitForEvent('download');
  await button('Download JSON').click();
  const copy=JSON.parse(await readFile(await (await event).path(),'utf8'));
  assert.equal(copy.records[0].body,saved.body);
  assert.equal(copy.chainId,34348);
  const importFile=obj=>page.locator('input[type=file]').setInputFiles({
    name:'backup.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(obj))});
  await importFile(copy);
  await expect(button('Restore copies')).toBeDisabled();
  await button('Cancel').click();
  await button('Reference').click();
  await button('Delete').click();
  await button('Confirm deletion').click();
  await page.locator('summary').click();
  for (const override of [{agent:'0x'+'b'.repeat(40)},{chainId:1},{version:9},{kind:'playbook'},
    {records:[saved,saved]},{records:[{...saved,body:'{}'}]}]) {
    await importFile({...copy,...override});
    await expect(page.getByText(/Could not verify/)).toBeVisible();
    await expect(button('Restore copies')).toHaveCount(0);
  }
  await importFile(copy);
  await expect(button('Restore copies')).toBeEnabled();
  assert.equal(records.get('note').size,0);
  await button('Restore copies').click();
  await expect(button('Reference')).toBeVisible();
  const restored=[...records.get('note').values()][0];
  assert.notEqual(restored.id,saved.id);
  assert.equal(restored.body,saved.body);
  assert.equal(calls.filter(c=>c.action==='save').length,3);
});

test('a partial restore stops, search opens only a listed ID, and stale results cannot force a read',async t=>{
  const {page,button,show,calls,fail,records}=await fixture(t);
  await show('note');
  await page.locator('summary').click();
  const items=['First','Second','Third'].map((title,i)=>({
    id:'12345678-9990-4901-a111-12345678901'+i, revision:1, title,
    body:JSON.stringify({version:1,kind:'note',fields:{tags:'',text:title+' content'}}),
  }));
  await page.locator('input[type=file]').setInputFiles({
    name:'backup.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({version:1,kind:'note',records:items,agent,chainId:34348,exportedAt:new Date().toISOString()})),
  });
  fail('save',1);
  await button('Restore copies').click();
  await expect(page.getByText(/Confirmed 1 of 3/)).toBeVisible();
  assert.equal(calls.filter(c=>c.action==='save').length,2);
  await button('Refresh').click();
  await expect(button('First')).toBeVisible();
  const first=[...records.get('note').values()][0];
  await show('note',first.id);
  await expect(page.getByText('First content')).toBeVisible();
  await show('note',items[1].id);
  await expect(page.getByText(/no longer in your records/)).toBeVisible();
  assert.deepEqual(calls.filter(c=>c.action==='get').map(c=>c.id),[first.id]);
});

test('the private profile uses Home fields and keeps earlier values private across edit and restore',async t=>{
  const {page,records,button,show}=await fixture(t);
  const fields={location:'Boulder',about:'Reader',pronouns:'old private text',timeZone:'old setting'};
  const original={id:crypto.randomUUID(),revision:1,title:'Example',body:JSON.stringify({version:1,kind:'profile',fields})};
  records.set('profile',new Map([[original.id,original]]));
  await show('profile');
  await button('Example').click();
  await expect(page.getByText('Reader',{exact:true})).toBeVisible();
  await expect(page.getByText(/old private text|old setting|pronouns|time zone/i)).toHaveCount(0);
  await button('Edit').click();
  await expect(page.getByLabel(/pronouns|time zone/i)).toHaveCount(0);
  await expect(page.getByLabel('Location')).toHaveValue(fields.location);
  await page.getByLabel('About you').fill('Updated');
  await button('Save profile').click();
  await expect(page.getByText('Saved.',{exact:true})).toBeVisible();
  const changed=records.get('profile').get(original.id);
  assert.equal(changed.revision,2);
  assert.deepEqual(JSON.parse(changed.body).fields,{...fields,about:'Updated'});
  await button('Delete').click();
  await button('Confirm deletion').click();
  await button('New profile').click();
  await expect(page.getByLabel(/pronouns|time zone/i)).toHaveCount(0);
  await page.getByPlaceholder('How you like to be addressed').fill('New name');
  await page.getByLabel('Location').fill('Denver');
  await button('Save profile').click();
  await expect(page.getByText('Saved.',{exact:true})).toBeVisible();
  const current=[...records.get('profile').values()][0];
  assert.deepEqual(JSON.parse(current.body),{version:2,kind:'profile',fields:{location:'Denver',about:''}});
  await button('Delete').click();
  await button('Confirm deletion').click();
  await page.locator('summary').click();
  const restore=async record=>page.locator('input[type=file]').setInputFiles({
    name:'copy.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({
      version:1,agent,chainId:34348,kind:'profile',exportedAt:new Date().toISOString(),records:[record],
    }))});
  await restore({...original,body:JSON.stringify({version:2,kind:'profile',fields})});
  await expect(page.getByText(/Could not verify/)).toBeVisible();
  await restore(original);
  await button('Restore copies').click();
  await button('Example').click();
  await expect(page.getByText('Reader',{exact:true})).toBeVisible();
  await expect(page.getByText(/old private text|old setting|pronouns|time zone/i)).toHaveCount(0);
  assert.equal([...records.get('profile').values()][0].body,original.body);
});
