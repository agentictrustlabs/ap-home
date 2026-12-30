// Exercise the real email form, cookie-bound route and review UI. No network,
// deployment or permission request other than those asserted here can run.
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import { browserBundle } from './reserved-browser.mjs';

const origin = 'https://home.example.test', app = 'https://church.example';
const address = n => '0x' + n.repeat(40);
const owner = address('1'), governor = address('2'), workspace = address('3');
const oidc = { client_id: 'church', redirect_uri: app + '/', response_type: 'code', scope: 'openid agent',
  code_challenge: 'A'.repeat(43), code_challenge_method: 'S256', state: 'B'.repeat(22),
  delegation_template: 'site-login', delegate: address('d') };
const request = { client_id: oidc.client_id, redirect_uri: app + '/auth/workspace/callback',
  state: 'C'.repeat(43), session_key: address('4'), code_challenge: 'D'.repeat(43), code_challenge_method: 'S256' };
const paired = '/?' + new URLSearchParams({ ...oidc, workspace_key: request.session_key,
  workspace_redirect: request.redirect_uri, workspace_state: request.state, workspace_challenge: request.code_challenge });
const reviewPath = '/workspace-access?' + new URLSearchParams(request);
const actions = ['church.events.search', 'church.events.view', 'church.announcements.read'];

test('normal app login takes invited members straight to review, preserving the two separate approvals', async t => {
  const script = await browserBundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const mode of ['email', 'google', 'returning', 'changed', 'passkey', 'siwe-eoa', 'direct']) {
    const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(5000);
    const method = ['passkey', 'siwe-eoa', 'google'].includes(mode) ? mode : 'email';
    const membership = mode === 'email' ? 'join' : 'renew';
    const pairedReview = mode !== 'direct', calls = [], errors = [];
    const expires = Math.floor(Date.now() / 1000) + 120, code = '0x' + 'b'.repeat(64);
    const review = { owner, governor, workspace, origin: app, review: '0x' + 'a'.repeat(64),
      clientName: 'Community App', membership, actions, expires };
    page.on('pageerror', e => errors.push(e.message));
    if (mode !== 'email') await page.context().addCookies([{ name: '__Host-ap-private',
      value: 'fixture', url: origin, secure: true, httpOnly: true, sameSite: 'Strict' }]);
    await page.route('**/*', async route => {
      const r = route.request(), url = new URL(r.url()), h = await r.allHeaders();
      if (r.method() === 'GET' && (url.origin === origin || url.origin + url.pathname === request.redirect_uri))
        return route.fulfill({ contentType: 'text/html', body: '<body' + (h.cookie ? ' data-reserved' : '') + '><main id="root"></main></body>' });
      if (url.origin !== origin || r.method() !== 'POST') { errors.push('unexpected destination'); return route.abort(); }
      const body = r.postDataJSON();
      assert.equal(h['x-home-setup'], undefined);
      assert.equal(h.authorization, undefined);
      calls.push(url.pathname);
      if (url.pathname === '/connect/email/start') return route.fulfill({ json: { ok: true, delivery: 'sent' } });
      if (url.pathname === '/connect/email/verify') return route.fulfill({ json: { status: 'reserved', agent: owner },
        headers: { 'set-cookie': '__Host-ap-private=fixture; Secure; HttpOnly; Path=/; SameSite=Strict' } });
      assert.equal(h['x-home-private'], 'reserved-v1');
      assert.ok(h.cookie?.includes('__Host-ap-private=fixture'));
      if (url.pathname === '/connect/private-agent' && body.action === 'summary')
        return route.fulfill({ json: { action: 'summary', agent: owner, method, chainId: 34348, expires, grants: [] } });
      if (url.pathname === '/connect/workspace-session/review') {
        assert.deepEqual(body, { request });
        assert.equal(h['x-home-agent'], pairedReview ? owner : undefined);
        return route.fulfill({ json: mode === 'changed' ? { ...review, owner: address('5') } : review });
      }
      if (url.pathname === '/connect/workspace-session/approve') {
        assert.equal(h['x-home-agent'], owner);
        assert.deepEqual(body, { request, review: review.review, membership });
        return route.fulfill({ json: { redirect: request.redirect_uri + '?state=' + request.state + '&code=' + code } });
      }
      errors.push(url.pathname);
      return route.abort();
    });
    await page.goto(origin + (pairedReview ? paired : reviewPath));
    if (pairedReview) {
      await page.evaluate(oidc => sessionStorage.setItem('pendingEnroll', JSON.stringify({ enroll: {
        aud: oidc.client_id, delegate: oidc.delegate, redirectUri: oidc.redirect_uri, codeChallenge: oidc.code_challenge,
        state: oidc.state, template: 'site-login' } })), oidc);
      if (mode === 'email') {
        await page.addScriptTag({ content: script });
        await page.getByTestId('email-auth-input').fill('someone@example.test');
        await page.getByTestId('email-auth-continue').click();
        await page.getByTestId('email-auth-code').fill('154629');
        await Promise.all([page.waitForURL(origin + '/'), page.getByTestId('email-auth-verify').click()]);
      }
      if (mode === 'google') {
        // The provider returns to a clean URL after Home stored the pending app request.
        await page.evaluate(path => sessionStorage.setItem('ap:app-request', JSON.stringify({ path, at: Date.now() })), paired);
        await page.goto(origin + '/');
      }
      await page.addScriptTag({ content: script });
      if (method === 'passkey' || method === 'siwe-eoa') {
        await expect(page.getByRole('button', { name: 'Choose another account' })).toBeVisible();
        assert.deepEqual(calls, ['/connect/private-agent']);
        assert.deepEqual(errors, []);
        await page.close();
        continue;
      }
      await page.waitForURL(origin + '/workspace-access?**');
      assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), request);
      assert.equal(await page.evaluate(() => sessionStorage.getItem('pendingEnroll')), null);
    }
    await page.addScriptTag({ content: script });
    if (mode === 'changed') {
      await expect(page.getByRole('alert')).toContainText('couldn’t confirm');
      await expect(page.getByRole('button', { name: /allow access/ })).toHaveCount(0);
      await page.getByRole('button', { name: 'Cancel' }).click();
      await expect(page.getByText(/Request cancelled/)).toBeVisible();
    } else {
      const approve = page.getByRole('button', { name: membership === 'join' ? 'Join and allow access' : 'Renew and allow access' });
      await expect(approve).toBeVisible();
      await expect(page.getByText(/events and announcements/)).toBeVisible();
      assert.doesNotMatch(await page.locator('body').innerText(), /private agent|undeployed|reserved|0x|church\.events/);
      assert.equal(await page.locator('section code').textContent(), governor);
      assert.deepEqual(await page.locator('li code').allTextContents(), actions);
      assert.equal(calls.at(-1), '/connect/workspace-session/review');
      if (mode === 'returning' || !pairedReview) {
        await page.getByRole('button', { name: 'Cancel' }).click();
        if (pairedReview) await page.waitForURL(request.redirect_uri + '?error=access_denied&state=' + request.state);
        else await expect(page.getByText(/Request cancelled/)).toBeVisible();
        assert.equal(calls.includes('/connect/workspace-session/approve'), false);
      } else {
        await Promise.all([page.waitForURL(request.redirect_uri + '?state=' + request.state + '&code=' + code), approve.click()]);
        assert.equal(calls.filter(p => p.endsWith('/approve')).length, 1);
      }
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
});
