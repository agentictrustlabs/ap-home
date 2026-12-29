// Exercise the dashboard, personal credential wrapper, status card and CSRF client together.
// Replace unrelated dashboard widgets and vary the session as Home finishes provisioning.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');

async function dashboard() {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import Dashboard from './app/(portal)/page';
      import { PersonalEmailCredentials } from './src/components/portal/PersonalEmailCredentials';
      const root = createRoot(document.getElementById('root'));
      window.addressReads = 0;
      window.show = ({ via, token, ready, deployed, credentials, signInEmail, agent }) => {
        window.current = {
          agentAddress: '0x' + 'a'.repeat(40), agentDeployed: deployed, credentialCheckReady: ready,
          signInEmail, session: { token, via, fresh: false }, profile: { agent, credential: 'oidc', emailSignIn: via === 'email' }
        };
        flushSync(() => root.render(credentials ? <PersonalEmailCredentials /> : <Dashboard />));
      };
    ` },
    platform: 'browser', bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
    plugins: [{ name: 'dashboard-fixtures', setup(builder) {
      builder.onResolve({ filter: /\/(session|credentials|onboarding|federated-mailbox-grant|profile-store|ConfirmSession|TodayView|ExplorerLink|config|stewardship|AddressChip|Icons|Avatar|avatar-store|use-avatar|ui|CredentialRequests|ReservedEstateMember|CommonsNameCard|domain)$/ },
        () => ({ path: 'fixtures', namespace: 'test' }));
      builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: `
        export const useSession = () => window.current;
        export const resolveVia = (credential, via) => via;
        export const activateInteractionsIfNeeded = async (address, via, auth, force) => {
          window.refreshes = [...(window.refreshes || []), [address, via, auth.token, force]];
          return { ok: auth.token !== 'refused' };
        };
        export const mailboxGrant = async () => ({ synthetic: true });
        export const readVerifiedEmails = async () => { window.addressReads++; return window.channels || []; };
        export const loadImpactProfile = async () => { window.addressReads++;
          if (window.holdProfile) await new Promise(resolve => { window.releaseProfile = resolve; });
          return { contact: { email: window.profileEmail } }; };
        export const whitelabel = { brand: {}, copy: {}, services: {} }, stewardedThings = () => [];
        const empty = () => null;
        export const usePersonNameRoute = () => 'off', ESTATE_NAME = 'fixture', NEW_PERSON_TLD = 'me', CommonsNameCard = empty;
        export { empty as TodayView, empty as ExplorerLink, empty as AddressChip, empty as LockIcon,
          empty as BuildingIcon, empty as LandmarkIcon, empty as DatabaseIcon, empty as ExternalLinkIcon,
          empty as ShieldIcon, empty as CheckIcon, empty as Avatar, empty as personAvatarKey,
          empty as useAvatar, empty as PageHead, empty as Section, empty as Card, empty as KeyValue,
          empty as ConfirmSession, empty as CredentialRequests, empty as ReservedEstateMember };
      ` }));
    } }],
  });
  return outputFiles[0].text;
}

test('Today and Credentials suggest only the signed-in email and never send it on page load', async t => {
  const script = await dashboard();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(4000);
  const origin = 'https://home.example.invalid';
  const csrf = Buffer.from(JSON.stringify({ origin, ts: Math.floor(Date.now() / 1000) })).toString('base64url') + '.fixture';
  let grantNeeded = true, csrfReads = 0, approvalToken, pendingToken;
  const failures = [], requests = [], estateReads = [];
  page.on('pageerror', error => failures.push(error.message));
  await page.route('**/*', route => {
    const r = route.request();
    if (r.url() === origin + '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (r.url() === origin + '/a2a/auth/csrf') { csrfReads++; return route.fulfill({ json: { token: csrf } }); }
    // This estate issues no credential of its own, so the prompt after sign-in is the federation's, as it was.
    if (r.url() === origin + '/connect/estate-credentials' && r.method() === 'POST') {
      estateReads.push([r.headers().authorization, r.postDataJSON()]);
      return route.fulfill({ status: 404, json: { error: 'not_configured' } });
    }
    if (r.url() !== origin + '/a2a/session/federated-credentials' || r.method() !== 'POST' || r.headers()['x-csrf-token'] !== csrf) {
      failures.push('Unexpected request'); return route.abort();
    }
    const token = r.headers().authorization;
    requests.push([token, r.postDataJSON()]);
    const count = requests.filter(([t]) => token === t).length;
    if (token === 'Bearer key') return route.fulfill({ status: 409, json: { error: 'credential_vault_key_required' } });
    if (token === 'Bearer stale' && count === 1) return route.fulfill({ status: 403, json: { error: 'csrf invalid' } });
    if ((token === 'Bearer renew' && count === 1) || token === 'Bearer refused') {
      return route.fulfill({ status: 409, json: { error: 'credential_vault_grant_required' } });
    }
    if (token === 'Bearer outage' && count <= 2) return route.fulfill({ status: 503, json: { error: 'credential_vault_unavailable' } });
    if (token === 'Bearer transient' && count === 1) return route.fulfill({ status: 503, json: { error: 'holder_session_unavailable' } });
    if (token === 'Bearer disabled') return route.fulfill({ status: 404, json: { error: 'not_configured' } });
    if (token === 'Bearer alias' || token === 'Bearer invalid') return route.fulfill({ status: 409, json: {
      error: 'canonical_home_required', home: token === 'Bearer alias' ? 'https://estate.example.invalid' : 'https://estate.example.invalid/#session=unexpected',
    } });
    if (token === 'Bearer custody') return route.fulfill({ status: 403, json: { error: 'custody_required' } });
    if (token === pendingToken) return route.fulfill({ json: {
      email: 'none', connection: 'code', connected: false, name: 'none', protectedNaming: false,
      ...(r.postDataJSON().action === 'resend' ? { retryAfterSeconds: 30 } : {}),
    } });
    if ((token === 'Bearer grant' || token === approvalToken) && r.postDataJSON().action === 'grant-mailbox') {
      grantNeeded = false;
      return route.fulfill({json:{granted:true}});
    }
    const saved = token === 'Bearer saved';
    return route.fulfill({ json: { mailboxGrantRequired: (token === 'Bearer grant' || token === approvalToken) && grantNeeded, name: 'none', protectedNaming: false, connected: saved,
      email: saved ? 'valid' : 'none', connection: saved ? 'verified' : 'none' } });
  });
  await page.goto(origin);
  await page.addScriptTag({ content: script });
  const card = page.getByRole('region', { name: 'Federation credentials' });
  const show = async (token, options = {}) => {
    const input = { token, via: 'email', ready: true, deployed: true, ...options };
    const pending = input.via === 'email' && input.ready && input.deployed &&
      page.waitForResponse(origin + '/a2a/session/federated-credentials');
    await page.evaluate(state => window.show(state), input);
    if (!input.credentials) await expect(page.locator('.dashboard')).toBeAttached();
    if (pending) await (await pending).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  for (const [session, options] of [['google', { via: 'Google' }], ['first', { deployed: false }], ['first', { ready: false }]]) {
    await show(session, options);
    await expect(card).toHaveCount(0);
    assert.deepEqual(requests, []);
  }
  await show('first');
  await expect(card.getByLabel('Email to verify')).toHaveValue('');
  await show('saved');
  await expect(card).toHaveCount(0);
  await show('returning');
  await expect(card.getByRole('button', { name: 'Send one code' })).toBeVisible();
  await show('disabled');
  await expect(card).toHaveCount(0);
  await show('custody');
  await expect(page.getByRole('link', { name: 'confirm your Home sign-in' })).toHaveAttribute('href', '/credentials');
  await show('alias');
  const target = page.getByRole('link', { name: 'open Credentials on estate.example.invalid' });
  await expect(target).toHaveAttribute('href', 'https://estate.example.invalid/credentials');
  await expect(target).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(card).toHaveCount(0);
  await show('invalid');
  await expect(target).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Try again in Credentials' })).toHaveAttribute('href', '/credentials');
  assert.deepEqual(requests, ['first', 'saved', 'returning', 'disabled', 'custody', 'alias', 'invalid'].map(token => ['Bearer ' + token, { action: 'status' }]));
  await show('grant');
  await expect(card.getByLabel('Email to verify')).toHaveCount(0);
  assert.equal(grantNeeded, true);
  await card.getByRole('button', {name:'Allow mailbox access'}).click();
  await expect(card.getByLabel('Email to verify')).toHaveValue('');
  assert.deepEqual(requests.slice(-3), [
    ['Bearer grant', {action:'status'}], ['Bearer grant', {action:'grant-mailbox',wire:{synthetic:true}}],
    ['Bearer grant', {action:'status'}],
  ]);
  const offset = requests.length;
  await show('renew', { credentials: true, ready: false });
  await expect(page.getByText('Preparing access to your vault…')).toBeVisible();
  assert.equal(requests.length, offset);
  await show('renew', { credentials: true });
  const refresh = page.getByRole('button', { name: 'Refresh vault access' });
  await expect(refresh).toBeVisible();
  assert.equal(await page.evaluate(() => window.refreshes), undefined);
  await refresh.click();
  await expect(card.getByLabel('Email to verify')).toBeVisible();
  assert.deepEqual(await page.evaluate(() => window.refreshes), [['0x' + 'a'.repeat(40), 'email', 'renew', true]]);
  await show('refused');
  await refresh.click();
  await expect(page.getByRole('alert')).toContainText('couldn’t confirm vault access');
  await expect(card.getByLabel('Email to verify')).toHaveCount(0);
  await show('key');
  await expect(page.getByRole('link', { name: 'Review vault key access' })).toHaveAttribute('href', '/vault-key');
  await expect(refresh).toHaveCount(0);
  await expect(card.getByLabel('Email to verify')).toHaveCount(0);
  await show('outage');
  await expect(page.getByText('Home couldn’t read your vault.', { exact: false })).toBeVisible();
  await expect(refresh).toHaveCount(0);
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(card.getByLabel('Email to verify')).toBeVisible();
  await show('transient');
  await expect(card.getByLabel('Email to verify')).toBeVisible();
  const before = csrfReads;
  await show('stale');
  await expect(card.getByLabel('Email to verify')).toBeVisible();
  assert.equal(csrfReads, before + 1);
  assert.deepEqual(requests.slice(offset), ['renew','renew','refused','key','outage','outage','outage','transient','transient','stale','stale']
    .map(t => ['Bearer ' + t, { action: 'status' }]));
  assert.equal(await page.evaluate(() => window.refreshes.length), 2);
  assert.equal(await page.evaluate(() => window.addressReads), 0);
  const agent = 'eip155:3432073:0x' + 'a'.repeat(40);
  const email = 'owner@example.invalid';
  const sessionFor = (address, id) => {
    const hash = createHash('sha256').update(address).digest('hex');
    const payload = { sub: agent, jti: id, principal: { kind: 'oidc', role: 'custody-grade', id: 'email#' + hash } };
    return 'synthetic.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.fixture';
  };
  const field = card.getByLabel('Email to verify');
  const start = requests.length;
  const fresh = sessionFor(email, 1);
  approvalToken = 'Bearer ' + fresh;
  grantNeeded = true;
  await show(fresh, { agent, signInEmail: ' Owner@Example.invalid ' });
  await expect(card.getByText(email, {exact:true})).toBeVisible();
  await expect(field).toHaveCount(0);
  await card.getByRole('button', { name: 'Allow mailbox access' }).click();
  await expect(field).toHaveValue(email);
  assert.equal(await page.evaluate(() => window.addressReads), 0);
  await page.evaluate(address => {
    window.channels = ['another@example.invalid'];
    window.profileEmail = address;
  }, email);
  await show(sessionFor(email, 2), { agent, credentials: true });
  await expect(field).toHaveValue(email);
  await expect(card).not.toContainText('another@example.invalid');
  await field.fill('');
  await expect(field).toHaveValue('');
  await page.evaluate(() => { window.holdProfile = true; });
  await show(sessionFor(email, 3), { agent, credentials: true });
  await page.waitForFunction(() => !!window.releaseProfile);
  await field.fill('chosen@example.invalid');
  await page.evaluate(() => window.releaseProfile());
  await expect(card.getByText(email, {exact:true})).toBeVisible();
  await expect(field).toHaveValue('chosen@example.invalid');
  await page.evaluate(() => { window.holdProfile = false; });
  await show(sessionFor('missing@example.invalid', 4), { agent, credentials: true });
  await expect(field).toHaveValue('');
  await expect(card).not.toContainText(email);
  await show(sessionFor(email, 5), { agent: agent.replace('3432073','321'), signInEmail: email });
  await expect(field).toHaveValue('');
  await expect(card).not.toContainText(email);
  assert.deepEqual(requests.slice(start).map(([, body]) => body.action),
    ['status','grant-mailbox','status','status','status','status','status']);
  assert.equal(JSON.stringify(requests).includes('@'), false);
  // A saved challenge may be older than five minutes and for another mailbox.
  // Even a matching sign-in address is no evidence of the pending recipient.
  const pending = sessionFor(email, 6);
  pendingToken = 'Bearer ' + pending;
  const restored = requests.length;
  await show(pending, { agent, signInEmail: email, credentials: true });
  await expect(card).toContainText('Opening or refreshing Home doesn’t send a new code.');
  await expect(card).toContainText('eight-digit federation code expires after five minutes');
  await expect(card).not.toContainText(email);
  await expect(card).not.toContainText('sign-in code');
  const click = name => card.getByRole('button', {name, exact:true}).click();
  await click('Change email');
  await expect(field).toHaveValue('');
  await click('Back to code');
  assert.deepEqual(requests.slice(restored), [[pendingToken, {action:'status'}]]);
  await click('Send another code');
  await expect(card).toContainText('You requested a federation code. Home can’t confirm delivery.');
  await expect(card.getByRole('button', {name:/Send another code/})).toBeDisabled();
  await click('Refresh');
  await expect(card).toContainText('Opening or refreshing Home doesn’t send a new code.');
  await expect(card).not.toContainText(email);
  assert.deepEqual(requests.slice(restored).map(([, body]) => body),
    [{action:'status'}, {action:'resend'}, {action:'status'}]);
  assert.deepEqual(failures, []);
});

test('a failed mailbox check after a code request reads status once without repeating the request', async t => {
  const script = await dashboard();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(4000);
  const origin = 'https://home.example.invalid';
  const csrf = Buffer.from(JSON.stringify({ origin, ts: Math.floor(Date.now() / 1000) })).toString('base64url') + '.fixture';
  const failures = [], requests = [], estateReads = [];
  const chosen = 'chosen@example.invalid';
  const base = { email: 'none', connection: 'none', connected: false, name: 'none', protectedNaming: false };
  const pending = { ...base, connection: 'code' };
  const unavailable = { status: 503, json: { error: 'holder_mailbox_unavailable' } };
  let pauseReadback;
  const readback = new Promise(resolve => { pauseReadback = resolve; });
  page.on('pageerror', error => failures.push(error.message));
  await page.route('**/*', async route => {
    const r = route.request();
    if (r.url() === origin + '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (r.url() === origin + '/a2a/auth/csrf') return route.fulfill({ json: { token: csrf } });
    // This estate issues no credential of its own, so the prompt after sign-in is the federation's, as it was.
    if (r.url() === origin + '/connect/estate-credentials' && r.method() === 'POST') {
      estateReads.push([r.headers().authorization, r.postDataJSON()]);
      return route.fulfill({ status: 404, json: { error: 'not_configured' } });
    }
    if (r.url() !== origin + '/a2a/session/federated-credentials' || r.method() !== 'POST' || r.headers()['x-csrf-token'] !== csrf) {
      failures.push('unexpected request');
      return route.abort();
    }
    const token = r.headers().authorization.slice('Bearer '.length);
    const body = r.postDataJSON();
    requests.push([token, body]);
    if (body.action !== 'status') return route.fulfill(unavailable);
    const count = requests.filter(([name]) => name === token).length;
    if (count === 1) return route.fulfill({ json: token === 'again' ? pending : base });
    if (token === 'unknown' && count === 3) return route.fulfill(unavailable);
    if (token === 'offline') return route.abort();
    if (token === 'malformed') return route.fulfill({ json: { connection: 'none' } });
    if (token === 'switch') await readback;
    return route.fulfill({ json: token === 'none' ? base : { ...pending, retryAfterSeconds: 30 } });
  });
  await page.goto(origin);
  await page.addScriptTag({ content: script });
  const card = page.getByRole('region', { name: 'Federation credentials' });
  const field = card.getByLabel('Email to verify');
  const code = card.getByLabel('Eight-digit code');
  const actions = token => requests.filter(([name]) => name === token).map(([, body]) => body);
  const sent = [{action:'status'}, {action:'send', email:chosen}, {action:'status'}];
  const show = token => page.evaluate(token => window.show({
    via:'email', token, credentials:token !== 'pending', deployed:true, ready:true,
  }), token);
  const send = async token => {
    await show(token);
    await expect.poll(() => actions(token).length).toBe(1);
    await expect(field).toBeEditable();
    await field.fill(chosen);
    await card.getByRole('button', { name:'Send one code' }).click();
  };

  await send('pending');
  await expect(card).toContainText('A verification request is pending');
  await expect(code).toHaveValue('');
  await expect(card.getByRole('button', { name:/Send another code/ })).toBeDisabled();
  await expect(card).not.toContainText(chosen);
  assert.deepEqual(actions('pending'), sent);

  await send('none');
  await expect(card).toContainText('no pending code request');
  await expect(field).toHaveValue('');
  await expect(code).toHaveCount(0);
  assert.deepEqual(actions('none'), sent);

  for (const token of ['offline', 'malformed', 'unknown']) {
    await send(token);
    await expect(page.getByRole('status')).toContainText('Check the request status');
    await expect(code).toHaveCount(0);
    await expect(field).toHaveCount(0);
    assert.deepEqual(actions(token), sent);
  }
  await page.getByRole('button', { name:'Check again' }).click();
  await expect(code).toBeVisible();
  assert.deepEqual(actions('unknown'), [...sent, {action:'status'}]);

  await show('again');
  await code.fill('12345678');
  await card.getByRole('button', { name:'Send another code', exact:true }).click();
  await expect(card).toContainText('Home can’t confirm delivery');
  await expect(code).toHaveValue('');
  assert.deepEqual(actions('again'), [{action:'status'},{action:'resend'},{action:'status'}]);

  await send('switch');
  await expect.poll(() => actions('switch').length).toBe(3);
  await show('other');
  await expect(field).toHaveValue('');
  const late = page.waitForResponse(response => response.request().headers().authorization === 'Bearer switch');
  pauseReadback();
  await (await late).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(code).toHaveCount(0);
  await expect(card).not.toContainText(chosen);
  assert.deepEqual(actions('switch'), sent);
  assert.deepEqual(actions('other'), [{action:'status'}]);
  assert.deepEqual(failures, []);
});
