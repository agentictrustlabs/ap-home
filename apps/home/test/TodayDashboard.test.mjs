// Render Home's real dashboard, calendar, memory, activity panels and
// configured cards. Instrument the deployed reads so even a hidden mount
// in a reserved session fails this check.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home = new URL('../', import.meta.url);
const { build } = createRequire(createRequire(new URL('../../package.json',home)).resolve('tsx'))('esbuild');

async function dashboard() {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import HomeDashboard from './app/(portal)/page';
      const root = createRoot(document.getElementById('root'));
      window.show = reserved => {
        window.calls = [];
        window.reserved = reserved;
        root.render(<HomeDashboard key={String(reserved)}/>);
      };
    ` },
    platform: 'browser', bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV':'"production"', 'process.env.NEXT_PUBLIC_ACCOUNT_FIRST_HOME':'"1"', 'process.env':'{}' },
    plugins: [{ name: 'fixture', setup(b) {
      b.onResolve({filter:/\/(session|use-today-inputs|ManagedAgents|useWork|RunControls|StewardInvitationsCard|calendar-harness|playbook-behind|ask|onboarding|PersonalEmailCredentials|CredentialRequests|chain|domain|reverse-name|use-avatar)$/},
        x=>x.path.startsWith('.') ? {path:'session',namespace:'fixture'} : undefined);
      b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:`
        const address = '0x'+'a'.repeat(40);
        const read = name => {
          window.calls.push(name);
          if (window.reserved) throw Error('Unexpected reserved read: '+name);
        };
        export const useSession = () => ({
          agentName:null,agentAddress:address,personName:'Ana',
          reserved:window.reserved ? {agent:address,method:'siwe-eoa',expires:Math.floor(Date.now()/1000)+600,elapsedMs:317} : undefined,
          session:window.reserved ? null : {token:'ordinary',via:'email'},
          profile:window.reserved ? null : {access:'standard'},
        });
        export function useManagedAgents(){read('managed agents');return {agents:[],loaded:true};}
        export function useMyWork(){read('work');return {bundles:[]};}
        export function useTodayReads(){
          read('runs');
          return {pending:{},failed:{},parked:[],triggers:[],artifacts:[],vocabulary:[],records:[]};
        }
        export function useAvatar(key){ if (key) read('avatar'); return null; }
        export function StewardInvitationsCard(){read('invitations');return null;}
        export function PersonalEmailCredentials(){read('email');return null;}
        export function CredentialRequests(){read('requests');return null;}
        export function RunControls(){read('run controls');return null;}
        export const listFactsOrWhy=async()=>{read('memory');return {ok:true,entries:[]};};
        export const listFacts=()=>read('list'),forgetFact=()=>read('forget');
        export const readCalendarThroughHarness=async()=>{read('calendar');return {ok:true,read:{events:[],connected:false}};};
        export const todayWindow=()=>({}),playbookBehind=()=>null;
        export const activateInteractionsIfNeeded=()=>read('activate'),resolveVia=()=>read('via');
        export const reverseAgentName=async()=>{read('name');return null;};
        export const CHAIN_ID=3432073,CHAIN_NAME='fixture',DEFAULT_RPC_URL='',CENTRAL_AUTH_DOMAIN='home.example.test',
          A2A_DOMAIN='agent.example.test',AGENT_NAME_PARENT='example.test',
          CONNECT_DOMAIN='home.example.test',HOME_MCP_ORIGIN='https://home.example.test',
          VAULT_SERVER_ID='fixture',EXPLORER='https://explorer.example.test/';
      `}));
    }}],
  });
  return outputFiles[0].text;
}

test('Today retains the person layout and disables only unavailable activity and management actions', async t=>{
  const script = await dashboard();
  const css = await readFile(new URL('app/globals.css',home),'utf8');
  const browser = await chromium.launch();
  t.after(()=>browser.close());
  // Match the pinned AP1 scope in an intercepted browser. Never use the network.
  const origin = 'https://ap1.agenticprimitives.net/';
  const sections = ['Needs your decision','Active goals','Today on your calendar','What your agent knows about you',
    'Recent artifacts','Routine exceptions','Next','You','What you steward','Your home'];
  for (const width of [375,1280]) {
    const page = await browser.newPage({serviceWorkers:'block', viewport:{width,height:840}});
    page.setDefaultTimeout(4500);
    const failures=[], membership=[];
    page.on('pageerror', e=>failures.push(e.message));
    await page.route('**/*', route=>{
      const req=route.request();
      if (req.url()===origin && req.isNavigationRequest()) return route.fulfill({
        contentType:'text/html', body:'<!doctype html><body><main class="portal-main" id="root"></main></body>',
      });
      if (req.method()==='POST' && req.url()===origin+'a2a/interactions/0x'+'a'.repeat(40)+'/member.check') {
        membership.push(['check', req.postDataJSON()]);
        return route.fulfill({json:{op:'member.check',state:'approval'}});
      }
      // A new wallet session asks once automatically. If preparation fails,
      // Home must recheck and leave the manual request available.
      if (req.method()==='POST' && req.url()===origin+'a2a/interactions/0x'+'a'.repeat(40)+'/member.prepare') {
        membership.push(['prepare', req.postDataJSON()]);
        return route.fulfill({status:503, json:{error:'unavailable'}});
      }
      failures.push(req.url());
      return route.abort();
    });
    await page.goto(origin);
    await page.addStyleTag({content:css});
    await page.addScriptTag({content:script});
    const show=async reserved=>{
      await page.evaluate(mode=>window.show(mode),reserved);
      await expect(page.getByRole('heading',{name:'Today',exact:true})).toBeVisible();
      await expect(page.locator('.dashboard h2')).toHaveText(sections);
      await expect(page.locator('.ui-stat-label')).toHaveText(['Needs you','In motion','New in the Library','Routine exceptions']);
      await expect(page.locator('.manage-grid .ui-card-title')).toHaveText(['Organizations','Treasuries','Data sources','Connected apps','Security']);
      await expect(page.locator('.personal-overview,.personal-shortcuts')).toHaveCount(0);
    };
    await show(true);
    await expect(page.getByRole('link',{name:'Review request →'})).toHaveAttribute('href','/credentials');
    await expect(page.getByText('Your approval needed')).toBeVisible();
    await expect(page.getByText('Verified and opened in 0.32 seconds.')).toBeVisible();
    await expect(page.locator('.ui-stat-value')).toHaveText(['—','—','—','—']);
    await expect(page.locator('.ui-stat[href],.ui-panel .ui-count,[data-testid=today-cost]')).toHaveCount(0);
    await expect(page.locator('.ui-panel .home-unavailable[role=group][aria-disabled=true]')).toHaveCount(7);
    await expect(page.locator('.home-unavailable a[href]')).toHaveCount(0);
    await expect(page.locator('.manage-grid [role=link][aria-disabled=true]')).toHaveCount(4);
    for (const name of ['Ask your agent','Connect Google Calendar','Tell it something','Choose a playbook']) {
      await expect(page.getByRole('button',{name})).toBeDisabled();
    }
    const hrefs=()=>page.locator('a[href]').evaluateAll(nodes=>nodes.map(a=>a.getAttribute('href')).sort());
    assert.deepEqual(await hrefs(),['/credentials','/library','/memory','/playbook','/profile','/security','/work']);
    await page.locator('[aria-disabled=true]').evaluateAll(nodes=>nodes.forEach(n=>n.click()));
    assert.equal(page.url(),origin);
    assert.deepEqual(await page.evaluate(()=>window.calls),[]);
    assert.deepEqual(await page.evaluate(()=>Array.from(document.querySelectorAll('*')).filter(e=>e.getBoundingClientRect().right>innerWidth+1).slice(0,8).map(n=>[String(n.className),n.getBoundingClientRect().right])),[]);

    await show(false);
    await expect(page.getByText('Estate Member')).toHaveCount(0);
    await expect(page.getByText('Calendar not connected')).toBeVisible();
    await expect(page.getByText('Nothing remembered yet')).toBeVisible();
    await expect(page.locator('.ui-stat-value')).toHaveText(['0','0','0','0']);
    await expect(page.locator('.home-unavailable')).toHaveCount(0);
    const available=await hrefs();
    for (const href of ['/apps','/ask','/agents','/treasuries','/security']) assert.ok(available.includes(href));
    const calls=await page.evaluate(()=>window.calls);
    for (const read of ['work','calendar','memory','runs','email','requests','name']) assert.ok(calls.includes(read));
    assert.deepEqual(failures,[]);
    assert.deepEqual(membership,[['check',{}],['prepare',{}],['check',{}]]);
    await page.close();
  }
});
