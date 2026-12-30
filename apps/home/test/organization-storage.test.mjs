// Exercise the actual /agents roster, FleetLines and steward button without a live Home or signer.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home = new URL('../', import.meta.url);
const { build } = createRequire(createRequire(new URL('../../package.json', home)).resolve('tsx'))('esbuild');
const address = digit => '0x' + digit.repeat(40);
const org = address('1');

async function roster(configured, stale) {
  const { outputFiles } = await build({
    platform: 'browser', bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}',
      'process.env.NEXT_PUBLIC_DELIVERY_SERVICE_SA': JSON.stringify(configured ? address('9') : '') },
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { OrganizationsManager } from './src/components/portal/ManagedAgents';
      createRoot(document.getElementById('root')).render(
        <OrganizationsManager token="fixture" person="${address('7')}" via="passkey" initialFilter="org"/>);
    ` },
    plugins: [{ name: 'fixture', setup(b) {
      b.onResolve({ filter: /^\./ }, ({ path, importer }) => {
        if (!/(ManagedAgents|FleetLines)\.tsx$|inbox-delivery\.ts$/.test(importer)) return;
        if (/\/(FleetLines|BusyButton|org-lifecycle|agent-class|inbox-delivery)$/.test(path) && !path.includes('/home/org-lifecycle')) return;
        return { path: 'ports', namespace: 'fixture' };
      });
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
        const empty = () => null;
        const rows = ['Pilot', 'Inactive', 'Participant', 'Unverified', 'Ready'].map((name, i) => ({
          agent: '0x' + String(i+1).repeat(40), kind: 'org', name, status: i===1 ? 'inactive' : 'active',
          relationship: i===2 ? 'member' : 'steward', stewardshipDelegation: i===3 ? undefined : {}
        }));
        window.checks = []; window.signing = [];
        const enable = step => async (agent,via,auth) => {
          window.signing.push([step,agent,via,auth.token]);
          if (step==='delivery' && window.repair) window.delivered = true;
          return {ok:true};
        };
        module.exports = {
          peekManagedAgents: () => rows, listManagedAgents: async () => rows,
          useRegisteredName: () => ({}), typedTldForKind: () => 'org', tldOfKind: () => 'org',
          AddressChip:empty, ExplorerLink:empty, BuildingIcon:empty, LandmarkIcon:empty,
          VAULT_SERVER_ID:'test', A2A_DOMAIN:'home.example', interactionsGrantResources:()=>[], missingGrantScopes:()=>[],
          postA2a: async path => {
            window.checks.push(path);
            return {granted:true,current:! ${stale} || path.includes('${address('5')}') || !!window.delivered,
              deliveryGranted:path.includes('${address('5')}') || !!window.delivered};
          },
          activateVaultIfNeeded:enable('vault'), activateInboxDeliveryIfNeeded:enable('delivery'),
          activateInteractionsIfNeeded:enable('interactions')
        };
      ` }));
    } }],
  });
  return outputFiles[0].text;
}

test('only active, stewarded organizations can repair missing delivery and the result is rechecked', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const [configured, stale] of [[false, false], [true, false], [true, true]]) {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/agents') return route.fulfill({ contentType:'text/html', body:'<main id="root"></main>' });
      if (url.pathname === '/mcp-bind/custody/vault-key/is-bound') return route.fulfill({ json:{ bound:true } });
      errors.push(url.pathname);
      return route.abort();
    });
    await page.goto('https://home.example/agents');
    await page.addScriptTag({ content: await roster(configured, stale) });
    const enable = page.getByRole('button', {name:'Enable storage (steward)'});
    await expect(page.getByTestId('fleet-lines').filter({hasText:'key bound'})).toHaveCount(2);
    assert.deepEqual(await page.evaluate(() => window.checks.sort()), [org,address('5')].map(a => '/a2a/interactions/' + a + '/status'));
    assert.deepEqual(await page.evaluate(() => window.signing), []);
    if (configured) {
      await expect(page.getByText(/This organization cannot store invitations/)).toHaveCount(stale ? 0 : 1);
      await enable.click();
      await expect(page.getByRole('alert')).toContainText('Storage is still incomplete');
      await page.evaluate(() => { window.repair = true; });
      await enable.click();
      await expect(enable).toHaveCount(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
      assert.deepEqual(await page.evaluate(() => window.signing),
        Array(2).fill(stale ? ['vault','delivery','interactions'] : ['delivery']).flat().map(step => [step,org,'passkey','fixture']));
    } else {
      await expect(page.getByRole('alert')).toContainText('delivery service is not configured');
      await expect(enable).toHaveCount(0);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
});
