// Chromium drives the real grant controls and same-origin broker. All requests
// stay local. A disposable service supplies sessions and one-use grant records.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { tsImport } from 'tsx/esm/api';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');
process.env.NEXT_PUBLIC_CHAIN_ID = '3432073';
const { privateAgentAction } = await tsImport('../server/_lib/private-agent.ts', import.meta.url);
const { handlePersonInteraction } = await tsImport('../../agent-runtime/src/person-interactions.ts', import.meta.url);

test('one private read requires review, the right private session and a fresh grant', async t => {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import {flushSync} from 'react-dom';
      import {PrivateAgentActions} from './src/components/PrivateAgentActions';
      const root = createRoot(document.getElementById('root'));
      window.show = (agent,method,initial) => flushSync(() => root.render(
        <PrivateAgentActions agent={agent} method={method} verifiedInitialGrants={initial}/>));
    ` },
    platform: 'browser', bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 840 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const origin = 'https://home.example.test';
  const owner = '0x' + 'a'.repeat(40), recipient = '0x' + 'b'.repeat(40), session = '0x' + 'c'.repeat(64);
  const sent = [], unexpected = [];
  let record, serial = 0, offline = false;
  const expires = () => Math.floor(Date.now() / 1000) + 900;
  const gate = { act: async ({ agent, command, chainId }) => {
    sent.push({ agent, ...command });
    const { action } = command;
    if (action === 'summary' && !offline) return { agent, action, chainId, method: 'email', expires: expires(), grants: record ? [record] : [] };
    if (action === 'delegate' && command.delegate === recipient && agent === owner && !record) {
      record = { grant: '0x' + String(++serial).repeat(64), delegate: recipient, expires: expires() };
      return { action, record };
    }
    if (record && command.grant === record.grant) {
      if (action === 'withdraw' && agent === owner) { record = undefined; return { action }; }
      if (action === 'read' && command.owner === owner && agent === recipient) {
        record = undefined;
        return { action, displayName: 'Private profile' };
      }
    }
    throw Error('private backend details');
  } };
  // Browser traffic stays on the fixture host. Reconstruct the gateway's
  // stripped path in memory to test the actual worker handler.
  const estateOrigin = 'https://ap1.agenticprimitives.net';
  const person = { interact: async input => {
    if (input.command.op !== 'personal.grant' || input.iss !== estateOrigin ||
        input.chainId !== 3432073 || input.session !== session) throw Error('unexpected binding');
    return { op: 'personal.grant', result: await gate.act({ ...input, command: input.command.command }) };
  } };
  await page.route('**/*', async route => {
    const r = route.request();
    if (r.url() === origin + '/private-agent') return route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>' });
    const headers = await r.allHeaders();
    const principal = headers['x-home-agent'];
    const summary = r.url() === origin + '/connect/private-agent';
    const path = '/interactions/' + principal + '/personal.grant';
    if ((summary ? r.postDataJSON().action !== 'summary' : r.url() !== origin + '/a2a' + path) ||
        r.method() !== 'POST' || headers.origin !== origin || headers.referer !== origin + '/private-agent' ||
        headers['x-home-private'] !== 'reserved-v1' || ![owner, recipient].includes(principal)) {
      unexpected.push(r.url());
      return route.abort();
    }
    const response = summary ? await privateAgentAction({
      env: { PRIVATE_AGENT_GATE: gate, ALLOWED_ISSUER_HOSTS: 'home.example.test' },
      request: new Request(r.url(), { method: 'POST', headers: { ...headers, host: 'home.example.test' }, body: r.postData() }),
    }) : await handlePersonInteraction(new Request(estateOrigin + path, {
      method: 'POST', headers: { ...headers, origin: estateOrigin, referer: estateOrigin + '/private-agent',
        host: new URL(estateOrigin).host }, body: r.postData(),
    }), {
      ESTATE_ID: 'ap1-estate', CHAIN_ID: '3432073', FEDERATED_HOME_ORIGIN: estateOrigin, PERSON_ACCESS: person,
    }, principal, 'personal.grant');
    return route.fulfill({ status: response.status, contentType: 'application/json', body: await response.text() });
  });
  const cookie = agent => page.context().addCookies([{ name: '__Host-ap-private', value: agent + '.' + session,
    url: origin, secure: true, httpOnly: true, sameSite: 'Strict' }]);
  const show = (agent, method) => page.evaluate(([a, m]) => window.show(a, m), [agent, method]);
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const fill = (name, value) => page.getByLabel(name, { exact: true }).fill(value);
  const visible = text => expect(page.getByText(text, { exact: false })).toBeVisible();
  await cookie(owner);
  await page.goto(origin + '/private-agent');
  await page.addScriptTag({ content: outputFiles[0].text });
  await show(owner, 'email');
  await visible('No active grants.');
  await fill('Display name to share', 'Maya');
  await fill('Recipient agent address', owner);
  await click('Review grant');
  await visible('Enter another private agent');
  await fill('Display name to share', 'Maya');
  await fill('Recipient agent address', recipient);
  await click('Review grant');
  await visible('account setup details');
  await visible('15 minutes after approval');
  await visible(recipient);
  await click('Cancel');
  assert.deepEqual(sent, [{ agent: owner, action: 'summary' }]);
  // A different tab changed the cookie between review and approval.
  await click('Review grant');
  await cookie(recipient);
  await click('Approve one read');
  await visible('Grant could not be confirmed');
  assert.equal(sent.length, 1);
  await cookie(owner);
  const issue = async () => {
    await fill('Display name to share', 'Maya');
  await fill('Recipient agent address', recipient);
    await click('Review grant');
    await click('Approve one read');
    await visible('Grant created.');
    assert.deepEqual(sent.at(-1), { agent: owner, action: 'delegate', delegate: recipient, displayName: 'Maya', confirm: true });
    await visible(record.grant);
    await expect(page.getByRole('link')).toHaveAttribute('href', '/private-agent');
    return record.grant;
  };
  await issue();
  await fill('Display name to share', 'Maya');
  await fill('Recipient agent address', recipient);
  await click('Review grant');
  await visible('already has a grant');
  await click('Withdraw grant');
  await visible('Grant withdrawn.');
  const manual = await issue();
  offline = true;
  await click('Refresh');
  await visible('Could not check your grants');
  await expect(page.getByRole('button', { name: 'Review grant' })).toBeDisabled();
  await page.getByText('Withdraw by grant ID', { exact: true }).click();
  await fill('Grant ID to withdraw', manual);
  await click('Withdraw by ID');
  await visible('Grant withdrawn.');
  assert.deepEqual(sent.at(-1), { agent: owner, action: 'withdraw', grant: manual });
  offline = false;
  await click('Refresh');
  await visible('No active grants.');
  const grant = await issue();
  await cookie(recipient);
  await show(recipient, 'passkey');
  await expect(page.getByRole('button', { name: 'Review grant' })).toHaveCount(0);
  const read = async () => {
    await fill('Owner agent address', owner);
    await fill('Grant ID', grant);
    await click('Read display name once');
  };
  await read();
  await visible('Private profile');
  assert.deepEqual(sent.at(-1), { agent: recipient, action: 'read', grant, owner });
  await click('Clear name');
  await show(recipient, 'siwe-eoa');
  await read();
  await visible('No display name was returned');
  assert.doesNotMatch(await page.locator('body').innerText(), /Private profile|private backend details/);
  assert.equal(sent.filter(s => s.action === 'read').length, 2);
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  assert.equal(page.url(), origin + '/private-agent');
  await cookie(owner);
  const requests = sent.length;
  await page.evaluate(a => window.show(a, 'email', []), owner);
  await visible('No active grants.');
  await fill('Display name to share', 'Maya');
  await fill('Recipient agent address', recipient);
  await click('Review grant');
  await visible('account setup details');
  assert.equal(sent.length, requests, 'reuse the verified sign-in list');
  assert.deepEqual(unexpected, []);
});
