// Real private record client and Chromium. Only the owner-bound storage
// endpoint is replaced. No issuer, status URL or relying app is contacted.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');

test('private import, revision checks, disclosure, agent switch and confirmed removal', async t => {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import {flushSync} from 'react-dom';
      import {AgentCredentials} from './src/components/portal/AgentCredentials';
      const root = createRoot(document.getElementById('root'));
      window.show = agent => flushSync(() => root.render(<AgentCredentials agent={agent} chainId={3432073}/>));
    ` },
    platform: 'browser', bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const origin = 'https://home.example.test';
  const agent = '0x' + 'a'.repeat(40), other = '0x' + 'b'.repeat(40);
  const issuer = 'did:pkh:eip155:3432073:' + other;
  const uuid = () => 'urn:uuid:' + crypto.randomUUID();
  const credential = {
    '@context': ['https://www.w3.org/ns/credentials/v2', 'https://issuer.invalid/context'], id: uuid(),
    type: ['VerifiableCredential', 'OrganizationMember'], issuer, validFrom: '2025-01-01T00:00:00Z',
    validUntil: '2031-01-01T00:00:00Z', credentialSubject: { id: 'did:pkh:eip155:3432073:' + agent,
      organization: issuer.slice(8), member: true },
    agreementDigest: '0x' + '1'.repeat(64), policyDigest: '0x' + '2'.repeat(64), definitionDigest: '0x' + '3'.repeat(64),
    credentialStatus: [
      { id: uuid(), type: 'ApEasRevocationV1', statusPurpose: 'revocation', handle: '0x' + '4'.repeat(64) },
      { id: uuid(), type: 'ApAccountSuspensionV1', statusPurpose: 'suspension', handle: '0x' + '5'.repeat(64) },
    ], proof: { type: 'ApAccountProofV1', proofPurpose: 'assertionMethod', custodyEpoch: 0,
      verificationMethod: issuer + '#blockchainAccountId', proofValue: '0x' + '99'.repeat(65) },
  };
  const original = JSON.stringify(credential, null, 2) + '\n';
  const calls = [], unexpected = [];
  let current, refused = false;
  await page.route('**/*', async route => {
    const req = route.request();
    if (req.url() === origin + '/credentials') return route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>' });
    const headers = req.headers(), owner = headers['x-home-agent'];
    if (req.url() !== origin + '/a2a/interactions/' + owner + '/personal.record' || req.method() !== 'POST') {
      unexpected.push(req.method());
      return route.abort();
    }
    const { action, kind, id, record, revision } = req.postDataJSON().command;
    const ok = result => route.fulfill({ json: { op: 'personal.record', result } });
    assert.ok([agent, other].includes(owner));
    assert.equal(headers['x-home-private'], 'reserved-v1');
    assert.equal(kind, 'credential');
    calls.push(action);
    if (!refused && action === 'list') {
      const records = [];
      if (current && owner === agent) {
        const { body, ...meta } = current;
        records.push(meta);
      }
      return ok({ action, kind, records });
    }
    if (!refused && owner === agent) {
      if (action === 'save' && !current && record.revision === 0) {
        current = { ...record, revision: 1 };
        return ok({ action, kind, record: current });
      }
      if (current && current.id === id) {
        if (action === 'get') return ok({ action, kind, record: current });
        if (action === 'remove' && current.revision === revision) {
          current = undefined;
          return ok({ action, kind, id });
        }
      }
    }
    return route.fulfill({ status: 403, json: { error: 'sensitive backend error' } });
  });
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const show = owner => page.evaluate(value => window.show(value), owner);
  const visible = text => expect(page.getByText(text, { exact: false }).first()).toBeVisible();
  await page.goto(origin + '/credentials');
  await page.addScriptTag({ content: outputFiles[0].text });
  await show(agent);
  await visible('No private credentials saved');
  await click('Import credential');
  await page.getByLabel('Paste credential').fill(original.replace(agent, other));
  await click('Review credential');
  await visible('Choose a supported signed credential');
  await page.locator('input[type=file]').setInputFiles({ name: 'input.json', mimeType: 'application/json', buffer: Buffer.from(original) });
  await click('Review credential');
  await visible('Unverified');
  assert.deepEqual(calls, ['list']);
  await page.getByLabel('Private title').fill('Private membership');
  await click('Save private copy');
  await visible('Private copy saved');
  assert.equal(current.body, original);
  await click('Inspect');
  await visible('Declared issuer');
  await click('Export');
  await visible('downloaded file is unencrypted');
  await click('Cancel');
  await click('Export');
  current.revision++;
  await click('Download copy');
  await visible('Could not export');
  await click('Close');
  await click('Refresh');
  await click('Inspect');
  await click('Export');
  const downloading = page.waitForEvent('download');
  await click('Download copy');
  const downloaded = await downloading;
  assert.equal(downloaded.suggestedFilename(), 'credential.vc.json');
  assert.equal(await readFile(await downloaded.path(), 'utf8'), original);
  await show(other);
  await visible('No private credentials saved');
  assert.equal(await page.getByText('Private membership').count(), 0);
  await show(agent);
  await click('Inspect');
  await click('Remove');
  await click('Cancel');
  assert.ok(current);
  await click('Remove');
  await click('Confirm removal');
  await visible('Private copy removed');
  assert.equal(current, undefined);
  refused = true;
  await click('Refresh');
  await visible('Could not refresh');
  assert.equal(await page.getByText('No private credentials saved').count(), 0);
  assert.equal((await page.locator('body').innerText()).includes('sensitive backend error'), false);
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  assert.equal(calls.filter(a => a === 'save').length, 1);
  assert.equal(calls.filter(a => a === 'remove').length, 1);
  assert.deepEqual(unexpected, []);
});
