// The session's side of a new person's estate credentials (Ring 0 spec 466 L7). The real session provider and the real
// request client run in a browser; onboarding, the vault and the chain are stand-ins this test steers.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');
const origin = 'https://home.example.test';

async function open(t, { begin, inPlace, coming = false, early = 409, privateHome = false }) {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { SessionProvider, useSession } from './src/context/session';
      import { beginEstateCredentials, finishEstateCredentials } from './src/home/estate-credentials-client';
      window.client = { beginEstateCredentials, finishEstateCredentials };
      const Probe = () => { window.session = useSession(); return null; };
      createRoot(document.getElementById('root')).render(<SessionProvider><Probe /></SessionProvider>);
    ` },
    platform: 'browser', bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env.NEXT_PUBLIC_CHAIN_ID': '"34348"', 'process.env': '{}',
      ...(privateHome && { 'process.env.NEXT_PUBLIC_HOME_ROUTING': '"owner-choice"', 'process.env.NEXT_PUBLIC_HOME_CREDENTIALS': '"private"' }) },
    plugins: [{ name: 'fixtures', setup(b) {
      b.onResolve({ filter: /\/(connect-client|profile-store|onboarding|ensure-playbook|treasury-birthright|persona-custody|server-client|avatar-store|chain|naming-price|rooted-naming|domain|oidc-clients|partner-review|csrf)$/ },
        () => ({ path: 'fixtures', namespace: 'test' }));
      b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: `
        const gate = window.planes = {}; gate.ready = new Promise(r => { gate.open = r; });
        window.checked = [];
        export const AUD = 'x', DEPLOYMENT_EPOCH = 'e', ESTATE_NAME = '', NEW_PERSON_TLD = 'me', CENTRAL_AUTH_DOMAIN = 'example.test', CONNECT_DOMAIN = 'example.test';
        export const CHAIN_ID = 34348, CHAIN_NAME = 'Fixture', DEFAULT_RPC_URL = 'https://rpc.example.test';
        export const getClient = () => undefined, moveStewardedAgents = async () => ({ failed: [] });
        export const loadReservedImpactProfile = () => { throw Error('unexpected reserved session'); };
        export const cacheConnectionCustodian = async () => {}, declareEstate = async () => ({ ok: true }), listManagedAgents = async () => [];
        export const fetchProfile = async () => ({ agent: 'eip155:1:0x' + 'a'.repeat(40), name: null, deployed: true, credential: 'oidc' });
        export const loadImpactProfile = async () => ({}), isProfilePhoto = () => false, setPersonAvatar = () => {}, exchangeCode = async () => '';
        export const nameLabel = n => n, parseAgentSubdomain = () => null, isAllowedRelyingOrigin = () => false, partnerReviewRequest = () => null;
        export const ensurePlaybook = async () => {}, ensurePersonTreasury = async () => ({ ok: true }), isDemoCustodyHome = async () => false;
        export const isPricedTld = () => false, namesRoot = () => false;
        export const flushPendingPlaneGrants = async () => {}, refreshStewardedGrantCoverage = async () => ({ failed: [] }), signHashFor = async () => null;
        export const resolveVia = (c, via) => via;
        export const activateInteractionsIfNeeded = async () => { window.checked.push('grant'); await gate.ready; return { ok: true }; };
        export const activateVaultIfNeeded = async () => { window.checked.push('key'); await gate.ready; return { ok: true }; };
        export const personPlanesInPlace = () => window.inPlace;
        const setup = {}; setup.done = new Promise(r => { window.setupDone = r; });
        export const personPlanesComing = () => window.coming ? setup.done : null;
        export const ensureCsrfToken = async () => 't', resetCsrf = () => {};
      ` }));
    } }],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const asked = [], failures = [];
  page.on('pageerror', e => failures.push(e.message));
  const view = { held: true, standing: 'valid' };
  await page.route('**/*', route => {
    const path = route.request().url().slice(origin.length);
    if (path !== '/connect/estate-credentials') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    const body = route.request().postDataJSON();
    asked.push(body.begin ? 'begin' : 'connect');
    if (body.begin) return undefined;                                      // held open, as the runtime does
    const refused = early === 409 && !begin && asked.length === 1;
    return route.fulfill(refused ? { status: 409, json: { error: 'credential_vault_grant_required' } }
      : { json: { enabled: true, emailOffered: true, results: { member: view, email: view } } });
  });
  await page.goto(origin);
  await page.evaluate(v => { window.inPlace = v.inPlace; window.coming = v.coming; }, { inPlace, coming });
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.waitForFunction(() => window.session?.phase === 'anon');
  if (begin) await page.evaluate(() => { void window.client.beginEstateCredentials('tok'); });
  await page.evaluate(() => window.session.openSession('tok', 'email', false).then(() => {}));
  return { page, asked, failures, ready: () => page.evaluate(() => window.session.credentialCheckReady) };
}

test('private Home prepares a new and returning session without beginning, completing or retrying estate issuance', async t => {
  for (const begin of [true, false]) {
    const { page, asked, failures } = await open(t, { begin, inPlace: false, privateHome: true });
    await page.waitForFunction(() => window.checked.length === 2);
    assert.deepEqual(asked, []);
    await page.evaluate(() => window.planes.open());
    await page.waitForFunction(() => window.session.credentialCheckReady);
    assert.equal(await page.evaluate(() => window.client.finishEstateCredentials('tok')), null);
    assert.deepEqual(asked, []);
    assert.deepEqual(failures, []);
  }
});

test('a new person whose planes onboarding put in place: ready at once, nothing read back, one last request', async t => {
  const { page, asked, failures, ready } = await open(t, { begin: true, inPlace: true });
  await page.waitForFunction(() => window.session.credentialCheckReady);
  await page.evaluate(() => window.client.finishEstateCredentials('tok'));
  assert.deepEqual(asked, ['begin', 'connect']);
  assert.deepEqual(await page.evaluate(() => window.checked), []);
  assert.equal(await ready(), true);
  assert.deepEqual(failures, []);
});

test('a new person whose setup is not finished: no second early request, and the last one waits for key and grant', async t => {
  const { page, asked, ready } = await open(t, { begin: true, inPlace: false });
  await page.waitForFunction(() => window.checked.length === 2);
  assert.deepEqual(asked, ['begin']);
  assert.equal(await ready(), false);
  await page.evaluate(() => window.planes.open());
  await page.waitForFunction(() => window.session.credentialCheckReady);
  await page.evaluate(() => window.client.finishEstateCredentials('tok'));
  assert.deepEqual(asked, ['begin', 'connect']);                           // while the first is still held open
});

test('a Home opened while its new agent is being set up waits for that setup and makes none of its own', async t => {
  const { page, asked, failures, ready } = await open(t, { begin: true, inPlace: false, coming: true });
  await page.waitForFunction(() => window.session.phase === 'authed' && window.session.settingUp);
  assert.equal(await ready(), false);
  await page.waitForTimeout(100);
  assert.deepEqual(asked, ['begin']);
  assert.deepEqual(await page.evaluate(() => window.checked), []);
  await page.evaluate(() => window.setupDone(true));
  await page.waitForFunction(() => window.session.credentialCheckReady && !window.session.settingUp);
  await page.evaluate(() => window.client.finishEstateCredentials('tok'));
  assert.deepEqual(asked, ['begin', 'connect']);
  assert.deepEqual(await page.evaluate(() => window.checked), []);
  assert.deepEqual(failures, []);
});

test('a setup that failed behind an open Home is repaired by the session, and only then is it ready', async t => {
  const { page, asked, ready } = await open(t, { begin: true, inPlace: false, coming: true });
  await page.waitForFunction(() => window.session.settingUp);
  await page.evaluate(() => window.setupDone(false));
  await page.waitForFunction(() => window.checked.length === 2);
  assert.equal(await ready(), false);
  assert.deepEqual(asked, ['begin']);
  await page.evaluate(() => window.planes.open());
  await page.waitForFunction(() => window.session.credentialCheckReady && !window.session.settingUp);
});

test('a returning person is as before: asked at sign-in, and again after the checks only if that was refused', async t => {
  const served = await open(t, { begin: false, inPlace: false, early: 200 });
  await served.page.evaluate(() => window.planes.open());
  await served.page.waitForFunction(() => window.session.credentialCheckReady);
  await served.page.waitForTimeout(100);
  assert.deepEqual(served.asked, ['connect']);
  const refused = await open(t, { begin: false, inPlace: false });
  await refused.page.waitForFunction(() => window.checked.length === 2);
  assert.deepEqual(refused.asked, ['connect']);
  await refused.page.evaluate(() => window.planes.open());
  await refused.page.waitForFunction(() => window.session.credentialCheckReady);
  await refused.page.waitForTimeout(100);
  assert.deepEqual(refused.asked, ['connect', 'connect']);
});
