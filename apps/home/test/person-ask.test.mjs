// Mount the real Home session, top bar, Ask flyout, browser client and schemas.
// Only the same-origin person service is a fixture. No model or external calls.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import { browserBundle } from './reserved-browser.mjs';

const origin='https://home.example.test', agent='0x'+'a'.repeat(40);
const playbook='agentic-trust/person-steward';
const noteId=crypto.randomUUID(), title='Friday planning';
const uuid=/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
const css=await Promise.all(['../app/globals.css','../src/components/portal/ask/PersonAskFlyout.css']
  .map(path=>readFile(new URL(path,import.meta.url),'utf8')));
const script=await browserBundle();

async function home(t,method,width=390) {
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({serviceWorkers:'block',viewport:{width,height:760}});
  const errors=[],calls=[],replies=[],seen=new Set();
  page.setDefaultTimeout(5000);
  page.on('pageerror',error=>errors.push(error.message));
  const expires=Math.floor(Date.now()/1000)+600;
  await page.context().addCookies([{name:'__Host-ap-private',value:'test',secure:true,httpOnly:true,sameSite:'Strict',url:origin}]);
  await page.route('**/*',async route=>{
    const r=route.request(), url=new URL(r.url());
    if (url.origin!==origin || url.search) {errors.push('unexpected destination');return route.abort()}
    if (r.method()==='GET' && url.pathname==='/') return route.fulfill({contentType:'text/html',
      body:'<meta name="viewport" content="width=device-width"><body data-reserved><div id="root"></div></body>'});
    if (r.method()!=='POST') {errors.push('unexpected operation');return route.abort()}
    const headers=await r.allHeaders(),body=r.postDataJSON();
    assert.equal(headers.authorization,undefined);
    assert.equal(headers.cookie,'__Host-ap-private=test');
    assert.equal(headers['x-home-private'],'reserved-v1');
    if (url.pathname==='/connect/private-agent' && body.action==='summary')
      return route.fulfill({json:{action:'summary',method,agent,expires,chainId:34348,grants:[]}});
    const prefix='/a2a/interactions/'+agent+'/';
    if (!url.pathname.startsWith(prefix)) {errors.push('unexpected service');return route.abort()}
    const op=url.pathname.slice(prefix.length);
    assert.equal(headers['x-home-agent'],agent);
    if (op==='profile.status') return route.fulfill({json:{op,enabled:false,manual:true,expires:null}});
    calls.push({op,...body});
    if (op==='personal.record') {
      assert.deepEqual(body,{command:{kind:'note',action:'list'}});
      return route.fulfill({json:{op,result:{...body.command,records:[{title,id:noteId,revision:1}]}}});
    }
    if (!['person.ask','person.confirm'].includes(op)||!replies.length) {
      errors.push('unexpected command');return route.abort();
    }
    assert.match(body.requestId,uuid);
    assert.ok(!seen.has(body.requestId));
    seen.add(body.requestId);
    const response=await replies.shift();
    if (!response) return route.fulfill({status:403,json:{error:'refused'}});
    return route.fulfill({json:{op,requestId:body.requestId,playbook,...response}});
  });
  await page.goto(origin);
  await page.addStyleTag({content:css.join('\n')});
  await page.addScriptTag({content:script});
  const toggle=page.getByTestId('ask-toggle'), panel=page.getByTestId('ask-flyout');
  await toggle.click();
  await expect(panel).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-pressed','true');
  await expect(panel.getByText(/Gemini may process your question/)).toBeVisible();
  assert.deepEqual(calls,[]);
  const input=panel.getByTestId('ask-input');
  const button=name=>panel.getByRole('button',{name,exact:true});
  const ask=async message=>{await input.fill(message);await input.press('Enter')};
  t.after(()=>assert.deepEqual(errors,[]));
  return {page,calls,replies,input,button,ask,panel,toggle};
}

test('email on mobile asks with exactly one selected note, then clears it and renders plain text',async t=>{
  const {page,calls,replies,input,button,ask,panel,toggle}=await home(t,'email',360);
  await expect(input).toBeFocused();
  await expect(button('Ask')).toBeDisabled();
  await expect(input).toHaveAttribute('maxlength','2000');
  await panel.getByTestId('ask-attach').click();
  const notes=panel.getByRole('combobox',{name:'Library note'});
  await notes.selectOption({label:title});
  await expect(input).toHaveValue('Summarize this note');
  assert.deepEqual(calls,[{op:'personal.record',command:{action:'list',kind:'note'}}]);
  const text='<img src=x onerror="alert(1)">\n'+('topic'.repeat(200));
  replies.push({kind:'answer',text});
  await button('Ask').click();
  await expect(panel.getByText(/Active playbook/)).toContainText(playbook);
  assert.equal(await panel.locator('.ask-msg.agent div[dir=auto]').textContent(),text);
  await expect(panel.locator('img,script,iframe,a')).toHaveCount(0);
  assert.deepEqual(calls[1],{op:'person.ask',requestId:calls[1].requestId,noteId,message:'Summarize this note'});
  await expect(notes).toHaveCount(0);
  assert.ok(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth && node.getBoundingClientRect().right<=innerWidth));
  await expect(button('Ask')).toBeInViewport();
  replies.push({kind:'clarify',text:'Which day?'});
  await ask('Write an agenda');
  await expect(input).toHaveValue('Write an agenda');
  await expect(panel.getByText('Which day?')).toBeVisible();
  replies.push({kind:'unavailable',text:'This account cannot send messages.'});
  await ask('Send a Friday agenda');
  await expect(panel.getByText(/cannot send messages/)).toBeVisible();
  assert.deepEqual(calls.slice(2),['Write an agenda','Send a Friday agenda'].map((message,i)=>({
    op:'person.ask',message,requestId:calls[2+i].requestId,
  })));
  await expect(button('Confirm')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await toggle.click();
  await expect(panel.locator('.ask-msg')).toHaveCount(0);
  assert.deepEqual(await page.evaluate(()=>[sessionStorage.length,localStorage.length,!!window.unexpectedOrdinary]),[0,0,false]);
});

test('Google on desktop reviews the exact proposal and only a deliberate confirmation can save',async t=>{
  const {page,calls,replies,input,button,ask,panel}=await home(t,'google',1240);
  assert.ok(await panel.evaluate(node=>{
    const box=node.getBoundingClientRect();
    return box.width===420 && box.right===innerWidth;
  }));
  await button('How many credentials do I have?').click();
  await expect(input).toHaveValue('How many credentials do I have?');
  assert.deepEqual(calls,[]);
  const text='Save this personal note?\nTitle • Friday agenda\nBring the report.';
  replies.push({kind:'proposal',proposalId:crypto.randomUUID(),text});
  await ask('Save a note about Friday’s planning session');
  await expect(button('Cancel')).toBeVisible();
  assert.equal(await panel.locator('.ask-msg.agent div[dir=auto]').textContent(),text);
  await expect(input).toHaveCount(0);
  await page.keyboard.press('Enter');
  await button('Cancel').click();
  await expect(panel.getByText(/Canceled/)).toBeVisible();
  assert.equal(calls.length,1);
  const proposalId=crypto.randomUUID();
  replies.push({kind:'proposal',proposalId,text:'Create a task to review the meeting agenda?'});
  await ask('Create a task to review the meeting agenda');
  await expect(button('Confirm')).toBeVisible();
  assert.equal(calls.length,2);
  replies.push({kind:'done',text:'Task created.'});
  await button('Confirm').evaluate(el=>{el.click();el.click()});
  await expect(panel.getByText('Task created.')).toBeVisible();
  assert.deepEqual(calls.slice(2),[{op:'person.confirm',requestId:calls[2].requestId,proposalId}]);
  await expect(button('Confirm')).toHaveCount(0);
  await page.locator('.identity-chip').click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId('identity-signout')).toBeVisible();
});

test('passkey refuses a mismatched proposal or rejected confirmation without automatically trying again',async t=>{
  const {calls,replies,button,ask,panel}=await home(t,'passkey');
  const proposalId=crypto.randomUUID();
  replies.push({kind:'proposal',text:'Substituted proposal',proposalId,requestId:crypto.randomUUID()});
  await ask('Create a task');
  await expect(panel.getByRole('alert')).toBeVisible();
  await expect(panel.getByText('Substituted proposal')).toHaveCount(0);
  await expect(button('Confirm')).toHaveCount(0);
  replies.push({kind:'proposal',text:'Save a note?',proposalId},null);
  await ask('Save a note');
  await button('Confirm').click();
  await expect(panel.getByRole('alert')).toContainText('Could not confirm');
  await expect(button('Confirm')).toHaveCount(0);
  assert.deepEqual(calls.map(c=>c.op),['person.ask','person.ask','person.confirm']);
  replies.push({kind:'unavailable',text:'Unable to verify the playbook.',playbook:'Unavailable'});
  await ask('Which playbook do you use?');
  await expect(panel.getByText('Unable to verify the playbook.')).toBeVisible();
  await expect(panel.getByText(/Active playbook/)).toHaveCount(0);
});

test('an EOA session change clears an in-flight turn and cannot reveal its late answer',async t=>{
  const {page,calls,replies,ask,panel}=await home(t,'siwe-eoa');
  const pending=Promise.withResolvers();
  replies.push(pending.promise);
  await ask('Explain this plan');
  await expect.poll(()=>calls.length).toBe(1);
  await page.evaluate(()=>{
    const channel=new BroadcastChannel('ap:private-session');
    channel.postMessage('changed'); channel.close();
  });
  await expect(panel).toHaveCount(0);
  const response=page.waitForResponse(r=>r.url().endsWith('/person.ask'));
  pending.resolve({kind:'answer',text:'Late answer'});
  await response;
  await expect(page.getByText(/Sign in again to continue/)).toBeVisible();
  await expect(page.getByText('Late answer')).toHaveCount(0);
  assert.equal(calls.length,1);
});
