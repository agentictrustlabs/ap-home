// Exercise the shipped archive UI and read client. Only the parent session and
// same-origin broker are synthetic. Chromium is prevented from leaving the fixture.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');
const agent = '0x' + 'a'.repeat(40), other = '0x' + 'b'.repeat(40);
const issuer = 'did:web:home.example:a:' + other;
const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const credential = [
  encoded({ typ: 'vc+jwt', alg: 'ES256', kid: issuer + '#k1' }),
  encoded({ '@context': ['https://www.w3.org/ns/credentials/v2'], type: ['VerifiableCredential', 'EstateEmailVerified'],
    issuer, id: 'urn:uuid:' + crypto.randomUUID(), validFrom: '2025-01-01T00:00:00Z', validUntil: '2031-01-01T00:00:00Z',
    holder: 'eip155:34348:' + agent, credentialSubject: { mailboxVerified: true } }),
  Buffer.alloc(64, 1).toString('base64url'),
].join('.') + '\n';

test('deployed archive requires opt-in, binds reads, preserves original files and clears session data', async t => {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import {flushSync} from 'react-dom';
      import {PrivateArchive} from './src/components/portal/PrivateArchive';
      const root = createRoot(document.getElementById('root'));
      window.show = (agentAddress, token) => {
        window.identity = {agentAddress, agentDeployed:true, session:{token}};
        flushSync(() => root.render(<PrivateArchive/>));
      };` },
    plugins: [{ name: 'in-memory-session', setup(b) {
      b.onResolve({ filter: /\/context\/session$/ }, () => ({path:'session', namespace:'test'}));
      b.onLoad({filter:/.*/, namespace:'test'}, () => ({contents:'export const useSession = () => window.identity;'}));
    }}],
    platform:'browser', bundle:true, write:false, jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"', 'process.env.NEXT_PUBLIC_CHAIN_ID':'"34348"', 'process.env':'{}'},
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport:{width:390,height:844}, serviceWorkers:'block' });
  page.setDefaultTimeout(5000);
  const origin = 'https://home.example.test';
  await page.context().addCookies([{url: origin, name:'must-not-send', value:'sentinel'}]);
  const row = (title,body) => ({ id:crypto.randomUUID(), title, revision:2, body });
  const note = text => JSON.stringify({version:1,kind:'note',fields:{tags:'',text}});
  const notes = [row('One',note('Personal note')), row('Two',note('<img src="/injection">'))];
  const items = {note:notes, credential:[row('Private email',credential)], setting:[row('Tasks','{"version":1,"firstShortcut":"Tasks"}')]};
  const calls = [], unexpected = [];
  let fault = '', enabled = false;
  const downloads=[];
  page.on('download', event=>downloads.push(event.suggestedFilename()));
  await page.route('**/*', async route => {
    const req = route.request();
    if (req.url() === origin + '/records') return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'});
    if (req.url() === origin + '/connect/private-agent' && req.method() === 'GET') return route.fulfill({json:{enabled}});
    if (req.url() !== origin + '/connect/private-archive' || req.method() !== 'POST') {
      unexpected.push(req.method()); return route.abort();
    }
    const headers = await req.allHeaders();
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.origin, origin);
    assert.equal(headers.authorization, 'Bearer example-owner');
    assert.equal(headers['x-home-agent'], agent);
    const cmd = req.postDataJSON(), {action,kind,id} = cmd;
    assert.deepEqual(cmd, action === 'list' ? { action:'list', kind } : { action:'get', kind, id });
    calls.push(cmd);
    if (fault === 'refused') return route.fulfill({status:403,json:{error:'secret diagnostic'}});
    const rows = items[kind] ?? [];
    if (action === 'list') return route.fulfill({ json:{ action,kind:fault === 'wrong kind' ? 'profile' : kind,
      records:rows.map(({body,...meta})=>meta) } });
    const record = {...rows.find(r=>r.id===id)};
    if (fault === 'changed') record.revision++;
    if (fault === 'altered') record.body += ' ';
    if (fault === 'wrong id') record.id=crypto.randomUUID();
    return route.fulfill({json:{action,kind,record}});
  });
  const toggle = 'Records from before deployment';
  const click = name => page.getByRole('button',{name,exact:true}).first().click();
  const visible = text => expect(page.getByText(text,{exact:false}).first()).toBeVisible();
  const choose = kind => page.getByLabel('Archived collection').selectOption(kind);
  const show = (address=agent, token='example-owner') => page.evaluate(([who,key])=>window.show(who,key),[address,token]);
  const download = async name => {
    const result = page.waitForEvent('download');
    await click(name);
    return readFile(await (await result).path(),'utf8');
  };
  await page.goto(origin + '/records');
  await page.addScriptTag({content:outputFiles[0].text});
  const availability = page.waitForResponse(origin+'/connect/private-agent');
  await show();
  await availability;
  assert.equal(await page.getByText(toggle).count(),0);
  enabled=true;
  await show(other);
  await show('0x'+'A'.repeat(40));
  await click(toggle);
  assert.deepEqual(calls,[]);
  for (const kind of ['profile','contact','task','memory','playbook']) {
    await choose(kind);
    await visible('No archived records');
    assert.equal(calls.at(-1).kind,kind);
  }
  await choose('setting');
  await click('View');
  assert.equal(await download('Download original'),items.setting[0].body);
  await choose('note');
  await visible('One');
  for (const mode of ['wrong id','changed']) {
    fault=mode;
    await click('View');
    await visible('Could not read');
    assert.equal(await page.getByText('Personal note').count(),0);
  }
  fault='';
  const copy=JSON.parse(await download('Download collection'));
  assert.equal(copy.agent,agent);
  assert.equal(copy.chainId,34348);
  assert.deepEqual(copy.records,notes);
  await click('View');
  await visible('Personal note');
  fault='wrong kind';
  await choose('credential');
  await visible('Could not read');
  fault='refused';
  await click('Refresh');
  await visible('Could not read');
  assert.equal((await page.locator('body').innerText()).includes('secret diagnostic'),false);
  fault='';
  await click('Refresh');
  await click('View');
  await visible('Unverified');
  await visible('Declared issuer');
  fault='altered';
  await click('Download original');
  await visible('Could not read');
  assert.deepEqual(downloads,['archived-setting.txt','archived-note.json']);
  fault='';
  assert.equal(await download('Download original'),credential);
  await click(toggle);
  assert.equal(await page.getByText('Private email').count(),0);
  await click(toggle);
  await choose('credential');
  await click('View');
  await visible('Declared issuer');
  await show(agent,'replacement');
  assert.equal(await page.getByText('Private email').count(),0);
  assert.equal(await page.locator('select').count(),0);
  assert.equal(await page.evaluate(()=>localStorage.length+sessionStorage.length),0);
  assert.deepEqual(unexpected,[]);
});
