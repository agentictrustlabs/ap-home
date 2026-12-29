// Render the actual page boundaries in a reserved session. A deployed reader
// or component reaching this session throws before it can ask for any data.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home = new URL('../', import.meta.url);
const { build } = createRequire(createRequire(new URL('../../package.json', home)).resolve('tsx'))('esbuild');

test('Credentials, Grants and Security keep the Home controls within a reserved session', async t => {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import Credentials from './app/(portal)/credentials/page';
      import Grants from './app/(portal)/grants/page';
      import Security from './app/(portal)/security/page';
      const root = createRoot(document.getElementById('root'));
      const pages = { Credentials, Grants, Security };
      window.show = (page, session) => {
        window.sessionForTest = session;
        const Page = pages[page];
        flushSync(() => root.render(<Page/>));
      };
    ` },
    platform: 'browser', bundle: true, write: false, jsx: 'automatic', loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
    plugins: [{ name: 'unavailable', setup(builder) {
      builder.onResolve({ filter: /\/(context\/session|security-grade|home\/(credentials|control-plane|private-sign-in|full-home)|connect-client|lib\/(chain|credential-badge-sources)|profile-store|CredentialBadges|CredentialRequests|PersonalCredentials|OrganizationMembership|GrantsPanel|DelegationsList)$/ },
        x => x.path.startsWith('.') ? { path: 'fixture', namespace: 'fixture' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
        function fail() { throw Error('Unexpected deployed operation'); }
        export const DEPLOYMENT_EPOCH = 'fixture1', CHAIN_ID = 3432073, CHAIN_NAME = 'fixture', DEFAULT_RPC_URL = '', membershipEnabled = true, useSession = () => ({
          reserved: window.sessionForTest, personName: window.sessionForTest.personName,
          refreshPersonName: value => window.show('Grants', { ...window.sessionForTest, personName: value }),
        }),
          sendPrivateCode = fail, sessionGrade = fail, credentialWords = fail, readCredentialSet = fail,
          listControlEvents = fail, rotationAvailability = fail, listPersonRecords = fail, readPersonRecord = fail,
          libraryBadgeReader = fail, CredentialBadges = fail, CredentialRequests = fail, PersonalCredentials = fail,
          OrganizationMembership = fail, GrantsPanel = fail, DelegationsList = fail;
      ` }));
    } }],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(3000);
  const origin = 'https://home.example.test', agent = '0x' + 'b'.repeat(40);
  const session = { agent, method: 'email', expires: Math.floor(Date.now() / 1000) + 600, personName: 'Maya' };
  const profile = '/a2a/interactions/' + agent + '/profile.';
  let status = { op: 'profile.status', enabled: true, expires: session.expires };
  let disabled = false;
  const calls = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const r = route.request();
    if (r.url() === origin + '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    const path = new URL(r.url()).pathname;
    calls.push(path);
    if (r.method() === 'POST' && r.headers()['x-home-agent'] === agent) {
      if (path === '/connect/private-agent' && r.postDataJSON().action === 'summary')
        return route.fulfill({ json: { agent, method: session.method, expires: session.expires, action: 'summary', chainId: 3432073, grants: [] } });
      if (path === '/a2a/interactions/' + agent + '/personal.record' && r.postDataJSON().command.action === 'list')
        return route.fulfill({ json: { op: 'personal.record', result: { action: 'list', kind: 'credential', records: [] } } });
      if (path.startsWith(profile)) {
        assert.equal(r.headers()['x-home-private'], 'reserved-v1');
        assert.deepEqual(r.postDataJSON(), {});
        if (path === profile + 'status') return status ? route.fulfill({ json: status }) : route.fulfill({ status: 503 });
        if (path === profile + 'disable') return disabled
          ? route.fulfill({ json: { op: 'profile.disable', enabled: false, expires: null } })
          : route.fulfill({ status: 503 });
      }
    }
    return route.abort();
  });
  await page.goto(origin);
  await page.addScriptTag({ content: outputFiles[0].text });
  const button = name => page.getByRole('button', { name, exact: true });
  async function show(name, method = 'email') {
    await page.evaluate(([name, session]) => window.show(name, session), [name, { ...session, method }]);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(name);
    assert.ok(await page.locator('.home-unavailable[aria-disabled=true]').count());
    assert.equal(await page.locator('.home-unavailable :is(button:enabled,a[href])').count(), 0);
  }
  for (const method of ['email','google','passkey','siwe-eoa']) {
    await show('Credentials', method);
    const member = page.locator('.ui-card').filter({ hasText: 'Estate Member' });
    await expect(member).toContainText('Estate Member is unavailable');
    await expect(member).not.toContainText('Verified now');
    await expect(member.locator('button, a')).toHaveCount(0);
    await expect(button('Check now')).toHaveCount(0);
    await expect(button('Review activation')).toHaveCount(0);
  }
  await expect(page.getByRole('link', { name: 'Choose a public name' })).toHaveAttribute('href', '/naming');
  for (const label of ['Verify my email', 'Check membership', 'Share'])
    await expect(button(label)).toBeDisabled();
  await expect(button('Import credential')).toBeEnabled();
  await expect(button('Review a request')).toBeEnabled();
  await show('Grants');
  await expect(page.locator('.ui-page-desc')).toContainText('one-time display name grants');
  await expect(page.getByRole('link', { name: /Manage workspace access/ })).toHaveAttribute('href', '/workspace-access');
  await expect(page.getByRole('link', { name: 'Open Profile' })).toHaveAttribute('href', '/profile');
  await expect(page.getByText(/Opening Profile can enable access automatically/)).toBeVisible();
  await expect(button('Revoke')).toBeDisabled();
  await expect(button('Review grant')).toBeEnabled();
  const name = page.getByLabel('Display name to share');
  await expect(name).toHaveValue('Maya');
  await button('Check profile access').click();
  await expect(page.getByText(/Home had profile access until/)).toBeVisible();
  await button('Turn off profile access').click();
  await button('Cancel').click();
  assert.deepEqual(calls, ['/a2a/interactions/' + agent + '/personal.record', '/connect/private-agent', profile + 'status']);
  status.expires++;
  await button('Check profile access').click();
  await expect(page.getByText(/Could not check profile access/)).toBeVisible();
  await expect(page.getByText(/Home had profile access until/)).toHaveCount(0);
  status = undefined;
  await button('Check profile access').click();
  await expect(page.getByText(/Could not check profile access/)).toBeVisible();
  const turnOff = async () => {
    await button('Turn off profile access').click();
    await button('Confirm turn off').click();
  };
  await turnOff();
  await expect(page.getByText(/Home could not confirm that access ended/)).toBeVisible();
  disabled = true;
  await turnOff();
  await expect(page.getByText(/Profile access turned off/)).toBeVisible();
  await expect(name).toHaveValue('');
  status = { op: 'profile.status', enabled: false, expires: null, manual: true };
  await button('Check profile access').click();
  await expect(page.getByText(/profile access was off/)).toBeVisible();
  for (const method of ['google', 'passkey', 'siwe-eoa']) {
    await show('Grants', method);
    await expect(button('Review grant')).toBeDisabled();
    await expect(button('Read display name once')).toBeEnabled();
    await expect(button('Check profile access')).toBeEnabled();
    await expect(button('Turn off profile access')).toBeEnabled();
    await expect(page.getByText(/profile access was off/)).toHaveCount(0);
  }
  await show('Security');
  await expect(page.getByRole('link', { name: /Sign-in/ })).toHaveAttribute('href', '/security/sign-in');
  await expect(page.getByRole('link', { name: /Grants/ })).toHaveAttribute('href', '/grants');
  await expect(page.getByText('did:sa:eip155:3432073:' + agent, { exact: true })).toBeVisible();
  await button('Review activation').click();
  await expect(button('Send setup code')).toBeDisabled();
  await button('Keep using private agent').click();
  await expect(button('Review activation')).toBeVisible();
  assert.deepEqual(calls, ['/a2a/interactions/' + agent + '/personal.record', '/connect/private-agent',
    ...['status', 'status', 'status', 'disable', 'disable', 'status'].map(op => profile + op)]);
  assert.deepEqual(errors, []);
});
