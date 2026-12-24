// Offline browser contract for the email-only estate. Exercise the same page
// the local agent-runtime server serves, replacing network I/O in the browser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import { compileEmailDemoPage } from './credential-demo.mjs';

test('verify-only lets a holder review the offer, then connect and save it once', async t => {
  const origin = 'http://127.0.0.1:38421';
  const html = await compileEmailDemoPage();
  const csrf = Buffer.from(JSON.stringify({ origin, ts: Math.floor(Date.now() / 1000) })).toString('base64url') + '.synthetic';
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 830 } });
  page.setDefaultTimeout(4000);
  const failures = [];
  const posts = [];
  let inboxReads = 0;
  let status = 404;
  const issuer = 'did:web:federation.example.invalid:a:0x' + 'c'.repeat(40);
  const view = { name: 'none', email: 'none', protectedNaming: false, connected: false, connection: 'none' };
  page.on('pageerror', error => failures.push(error.message));
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin || url.search) {
      failures.push('Unexpected destination');
      return route.abort();
    }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname === '/a2a/auth/csrf') return route.fulfill({ json: { token: csrf } });
    if (url.pathname === '/test-mailbox') {
      inboxReads++;
      return route.fulfill({ json: { code: '12345678', expiresInMs: 300000 } });
    }
    if (url.pathname !== '/a2a/session/federated-credentials') return route.abort();
    const h = request.headers();
    if (request.method() !== 'POST' || h['x-csrf-token'] !== csrf || h.authorization !== 'Bearer synthetic-credential-session') {
      failures.push('Session or CSRF omitted');
      return route.abort();
    }
    const body = request.postDataJSON();
    posts.push(body);
    if (status !== 200) return route.fulfill({ status, json: { error: status === 403 ? 'custody_required' : 'not_configured' } });
    switch (body.action) {
      case 'send': view.connection = 'code'; view.retryAfterSeconds = 30; break;
      case 'confirm': delete view.retryAfterSeconds; view.connection = 'verified'; view.email = 'offered'; break;
      case 'connect-and-save': view.email = 'valid'; view.emailIssuerDid = issuer; view.connected = true; break;
      case 'connect': view.connected = true; break;
      case 'disconnect': view.connected = false; break;
      case 'accept': view.email = 'valid'; view.emailIssuerDid = issuer; break;
      case 'status': break;
      default: failures.push('Unexpected mutation'); return route.abort();
    }
    return route.fulfill({ json: view });
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const card = page.getByRole('region', { name: 'Federation credentials' });
  await page.goto(origin);
  await expect(card).toContainText('Email Verified is unavailable on this estate');
  await expect(card).toContainText('Signing in again won’t issue it');
  await expect(button('Send one code')).toHaveCount(0);
  await expect(button('Send one code')).toHaveCount(0);
  status = 403;
  await button('Refresh').click();
  await expect(card).toContainText('credential that can sign');
  await expect(button('Use a saved email')).toHaveCount(0);
  status = 200;
  await button('Refresh').click();
  await expect(button('Use a saved email')).toHaveCount(0);
  await expect(button('View code')).toHaveCount(0);
  await expect(page.getByLabel('Email to verify')).not.toBeEditable();
  await expect(page.getByLabel('Email to verify')).toHaveValue('one@example.invalid');
  assert.deepEqual(posts.map(p => p.action), ['status', 'status', 'status']);
  await button('Send one code').click();
  await expect(page.getByLabel('Eight-digit code')).toBeVisible();
  await expect(button('Change email')).toHaveCount(0);
  await expect(page.getByRole('button',{name:/Send another code/})).toBeDisabled();
  assert.equal(inboxReads, 0);
  await button('View code').click();
  await expect(page.getByLabel('Test code')).toHaveText('12345678');
  await page.getByLabel('Eight-digit code').fill('12345678');
  await button('Verify only').click();
  await expect(card).toContainText('Ready to review');
  await expect(page.getByLabel('Test code')).toHaveCount(0);
  await expect(card).not.toContainText('Verified now');
  await page.reload();
  await button('Connect and save').click();
  await expect(card).toContainText('Email connected to this Home');
  await expect(card).toContainText('Verified now');
  await expect(card).toContainText(issuer);
  await expect(card).not.toContainText('Name Registered');
  await expect(card).not.toContainText('one@example.invalid');
  await expect(card).not.toContainText('12345678');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await button('Disconnect').click();
  await expect(button('Connect email')).toBeVisible();
  await expect(card).toContainText('Verified now');
  await button('Connect email').click();
  await expect(button('Disconnect')).toBeVisible();
  view.email = 'suspended';
  await button('Refresh').click();
  await expect(card).toContainText('Suspended');
  await expect(card).not.toContainText(issuer);
  await expect(card).not.toContainText('Verified now');
  assert.deepEqual(posts.slice(3), [
    { action: 'send', email: 'one@example.invalid' }, { action: 'confirm', code: '12345678' },
    { action: 'status' }, { action: 'connect-and-save' }, { action: 'disconnect' },
    { action: 'connect' }, { action: 'status' },
  ]);
  assert.equal(inboxReads, 1);
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  assert.deepEqual(failures, []);
});

test('a pending code resumes only on request, keeps consent separate and distinguishes an interrupted reply', async t => {
  const origin = 'http://127.0.0.1:38423';
  const html = await compileEmailDemoPage();
  const csrf = Buffer.from(JSON.stringify({ origin, ts: Math.floor(Date.now() / 1000) })).toString('base64url') + '.synthetic';
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: {width:375, height:810} });
  page.setDefaultTimeout(4000);
  const calls = [];
  const view = { email:'none', name:'none', connection:'code', connected:false, protectedNaming:false };
  const waiting = Promise.withResolvers();
  let resumed = false;
  await page.route('**/*', async route => {
    const request=route.request();
    const url=new URL(request.url());
    if (url.origin !== origin || url.search) return route.abort();
    if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:html});
    if (url.pathname === '/a2a/auth/csrf') return route.fulfill({json:{token:csrf}});
    if (url.pathname !== '/a2a/session/federated-credentials') return route.abort();
    const command=request.postDataJSON();
    calls.push(command);
    if (command.action === 'confirm-and-save') {
      await waiting.promise;
      return route.fulfill({json:{...view,emailIssuancePending:true}});
    }
    if (command.action === 'resume') {
      if (!resumed) {
        resumed=true;
        return route.abort();
      }
      return route.fulfill({json:{...view,connection:'verified',email:'offered'}});
    }
    if (command.action === 'confirm') return route.fulfill({status:409,json:{error:'email_verification_refused'}});
    return route.fulfill({json:view});
  });
  const button=name=>page.getByRole('button',{name,exact:true});
  const code=page.getByLabel('Eight-digit code');
  const card=page.getByRole('region',{name:'Federation credentials'});
  await page.goto(origin);
  await code.fill('00000000');
  await button('Verify only').click();
  await expect(card).toContainText('The federation declined this verification request');
  await code.fill('12345678');
  await button('Verify, connect and save').click();
  await expect(card).toContainText('Verifying with the federation');
  await expect(button('Resume verification')).toBeDisabled();
  waiting.resolve();
  await expect(card).toContainText('Code accepted.');
  await expect(code).toHaveCount(0);
  await expect(button('Send another code')).toBeVisible();
  await expect(card).not.toContainText('12345678');
  await button('Resume verification').click();
  await expect(card).toContainText('Home couldn’t confirm whether verification finished');
  await expect(card).not.toContainText('The federation declined');
  await expect(card).not.toContainText('Check the most recent eight digits');
  await button('Resume verification').click();
  await expect(button('Connect and save')).toBeVisible();
  await expect(card).not.toContainText('Code accepted.');
  assert.deepEqual(calls, [
    {action:'status'}, {action:'confirm',code:'00000000'}, {action:'status'},
    {action:'confirm-and-save',code:'12345678'}, {action:'resume'}, {action:'status'}, {action:'resume'},
  ]);
  assert.equal(await page.evaluate(()=>sessionStorage.length+localStorage.length),0);
});

test('email sign-in checks once, sends only on request, and resumes without replacing an existing credential', async t => {
  const origin = 'http://127.0.0.1:38422';
  const html = await compileEmailDemoPage('synthetic-session', { onConnect: true });
  const csrf = Buffer.from(JSON.stringify({ origin, ts: Math.floor(Date.now() / 1000) })).toString('base64url') + '.synthetic';
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 810 } });
  page.setDefaultTimeout(3500);
  const calls = [], failures = [];
  let status = 200;
  const view = { name: 'none', email: 'none', connection: 'none', protectedNaming: false, connected: false };
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin && !url.search) {
      if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:html});
      if (url.pathname === '/a2a/auth/csrf') return route.fulfill({json:{token:csrf}});
      if (url.pathname === '/a2a/session/federated-credentials') {
        const { action } = request.postDataJSON();
        calls.push(action);
        if (status !== 200) return route.fulfill({status,json:{error:status===403?'custody_required':'not_configured'}});
        if (action === 'send') view.connection = 'code';
        else if (action === 'restart') {
          assert.deepEqual(request.postDataJSON(), { action:'restart', email:'one@example.invalid' });
          Object.assign(view,{connection:'code',email:'none'});
          delete view.emailRestartAvailable;
          delete view.emailReceiptExpired;
        } else if (action === 'connect-and-save' || action === 'confirm-and-save') {
          Object.assign(view,{connection:'verified',connected:true,email:'valid',emailIssuerDid:'did:web:issuer.invalid'});
          if (action === 'confirm-and-save') return route.abort(); // Lost after committing. Re-read only.
        } else if (action !== 'status') failures.push(action);
        return route.fulfill({json:view});
      }
    }
    failures.push('unexpected request');
    return route.abort();
  });
  const visit = async () => {
    const start = calls.length;
    const done = page.waitForResponse(r=>r.url()===origin+'/a2a/session/federated-credentials');
    await page.goto(origin);
    await (await done).finished();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.deepEqual(calls.slice(start),['status']);
  };
  const card=page.getByRole('region',{name:'Federation credentials'});
  const click=name=>page.getByRole('button',{name,exact:true}).click();
  await visit();
  await expect(card).toContainText('Get your Email Verified credential');
  await click('Not now');
  await expect(card).toHaveCount(0);
  await visit();
  await click('Send one code');
  await expect(page.getByLabel('Eight-digit code')).toBeVisible();
  await expect(card).toContainText('You requested a federation code. Home can’t confirm delivery.');
  await visit();
  await expect(card).toContainText('Opening or refreshing Home doesn’t send a new code.');
  await page.getByLabel('Eight-digit code').fill('12345678');
  await click('Verify, connect and save');
  await expect(card).toContainText('Verified now');
  await expect(card).toContainText('Email connected');
  assert.deepEqual(calls.slice(-2),['confirm-and-save','status']);
  await visit();
  await expect(card).toHaveCount(0);
  for (const email of ['declined', 'suspended', 'revoked', 'unknown']) {
    view.email=email;
    await visit();
    await expect(card).toHaveCount(0);
  }
  Object.assign(view,{email:'offered',connected:false,emailDisconnected:true});
  await visit();
  await expect(card).toHaveCount(0);
  delete view.emailDisconnected;
  view.connected=true;
  await visit();
  await click('Save to my vault');
  await expect(card).toContainText('Verified now');
  assert.deepEqual(calls.filter(c=>c!=='status'),['send','confirm-and-save','connect-and-save']);
  Object.assign(view,{email:'offered',connected:false,emailReceiptExpired:true});
  await visit();
  await expect(card).toContainText('time to connect this mailbox has passed');
  await expect(page.getByRole('button',{name:'Connect and save'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Save without connecting'})).toBeVisible();
  view.emailRestartAvailable=true;
  await visit();
  await expect(card).toContainText('previous verification has ended');
  await expect(page.getByRole('button',{name:'Save without connecting'})).toHaveCount(0);
  await expect(page.getByLabel('Eight-digit code')).toHaveCount(0);
  await click('Start again and send one code');
  await expect(page.getByLabel('Eight-digit code')).toBeVisible();
  assert.deepEqual(calls.filter(c=>c!=='status'),['send','confirm-and-save','connect-and-save','restart']);
  status=404;
  await visit();
  await expect(card).toHaveCount(0);
  status=403;
  await visit();
  await expect(page.getByRole('link',{name:'confirm your Home sign-in'})).toBeVisible();
  assert.equal(await page.evaluate(()=>sessionStorage.length+localStorage.length),0);
  assert.deepEqual(failures,[]);
});
