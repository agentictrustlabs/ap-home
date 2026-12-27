// The real Today hook, in a browser: a run that finished in Ask leaves the open page without a reload.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');

test('Today reads its runs again when an ask is done, and says so when that read fails', async t => {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { useTodayReads } from './src/home/use-today-inputs';
      const Page = ({ who }) => { const r = useTodayReads('synthetic', who, 'person');
        return <><p id="runs">{(r.parked ?? []).map((x) => x.runRef).join(' ') || 'none'}</p><p id="failed">{r.failed.runs ?? ''}</p></>; };
      const root = createRoot(document.getElementById('root'));
      window.show = (who) => root.render(<Page who={who} />);
    ` },
    platform: 'browser', bundle: true, write: false, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'reads', setup(b) {
      b.onResolve({ filter: /^\.\/ask$|vault-client$|held-agent-library$/ }, () => ({ path: 'reads', namespace: 'test' }));
      b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: `
        const reads = window.reads = { runs: 0, triggers: 0 };
        export const fetchParkedRuns = async (_s, who) => { reads.runs++; if (window.offline) throw Error('offline'); return (window.held[who] ?? []).map((runRef) => ({ runRef })); };
        export const listTriggers = async () => { reads.triggers++; return []; };
        export const homeVocabulary = async () => [], listRunRecords = async () => ({ records: [] });
        export const vaultReadWithDelegation = null, readHeldAgentCatalog = null;` }));
    } }],
  });
  const browser = await chromium.launch(); t.after(() => browser.close());
  const page = await browser.newPage(); page.setDefaultTimeout(4000);
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', (r) => r.request().url().includes('/connect/library') ? r.fulfill({ json: { artifacts: [] } }) : r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await page.goto('https://home.example.invalid/');
  const says = (id, text) => page.waitForFunction(([i, x]) => document.getElementById(i)?.textContent === x, [id, text]);
  await page.evaluate(() => { window.held = { '0xa': ['stopped-a'], '0xb': ['stopped-b'] }; });
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.evaluate(() => window.show('0xa')); await says('runs', 'stopped-a');

  const done = () => page.evaluate(() => { window.dispatchEvent(new CustomEvent('ap:ask-done')); });
  await page.evaluate(() => { window.held['0xa'] = []; }); await done(); await says('runs', 'none');
  assert.equal(await page.evaluate(() => window.reads.triggers), 1, 'only what a run changes is read again');

  // A failed read is said, and the rows already there are not turned into "none".
  await page.evaluate(() => { window.show('0xb'); }); await says('runs', 'stopped-b');
  await page.evaluate(() => { window.offline = true; }); await done(); await says('failed', 'offline');
  assert.equal(await page.textContent('#runs'), 'stopped-b');
  await page.evaluate(() => { window.offline = false; }); await done(); await says('failed', '');
  assert.deepEqual(errors, []);
});
