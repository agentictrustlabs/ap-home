// The Credentials page on an estate that issues its own credentials (Ring 0 spec 465 §5, §6.3): one list, three
// cards, one request. The page's own components run in a browser against answers this test gives; only the session,
// the brand and the unrelated name form are stand-ins. Addresses are fakes at example.test.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');

async function bundle(privateHome) {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import { PersonalCredentials } from './src/components/portal/PersonalCredentials';
      import { PersonalEmailCredentials } from './src/components/portal/PersonalEmailCredentials';
      import { HomeRouteCard } from './src/components/portal/visibility/HomeRouteCard';
      let root;
      window.show = ({ token, agentName, signInEmail, prompt, visibility }) => {
        root?.unmount();
        document.getElementById('root').replaceChildren();
        root = createRoot(document.getElementById('root'));
        window.current = {
          agentAddress: '0x' + 'a'.repeat(40), agentDeployed: true, credentialCheckReady: true, agentName, signInEmail,
          session: { token, via: 'email', fresh: false }, profile: { agent: 'eip155:1:0x' + 'a'.repeat(40), credential: 'oidc' },
        };
        flushSync(() => root.render(visibility ? <HomeRouteCard /> : prompt ? <PersonalEmailCredentials onConnect /> : <PersonalCredentials pendingCheckDelaysMs={[150, 300]} />));
      };
    ` },
    platform: 'browser', bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}',
      ...(privateHome && { 'process.env.NEXT_PUBLIC_HOME_ROUTING': '"owner-choice"', 'process.env.NEXT_PUBLIC_HOME_CREDENTIALS': '"private"' }) },
    plugins: [{ name: 'fixtures', setup(builder) {
      builder.onResolve({ filter: /\/(session|credentials|onboarding|federated-mailbox-grant|profile-store|ConfirmSession|config|CommonsNameCard|sign-in-email|domain|connect-client|home-locator)$/ },
        () => ({ path: 'fixtures', namespace: 'test' }));
      builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: `
        export const useSession = () => window.current;
        export const HOME_ORIGIN = '', saveHomeLocator = async () => {};
        export const readEstateDeclaration = async () => window.route;
        export const signHashFor = async () => { window.signed = true; };
        export const declareEstate = async () => { window.route = ''; return { ok: true }; };
        export const resolveVia = (credential, via) => via;
        export const activateInteractionsIfNeeded = async () => ({ ok: true });
        export const mailboxGrant = async () => ({ synthetic: true });
        export const readVerifiedEmails = async () => [];
        export const loadImpactProfile = async () => ({ contact: {} });
        export const matchingSignInEmail = async (token, agent, email) => email;
        export const whitelabel = { brand: { name: 'Hope Estate' }, copy: {}, services: {} };
        export const ConfirmSession = () => null;
        export const CommonsNameCard = () => 'Choose a name here.';
        export const usePersonNameRoute = () => 'commons';
        export const ESTATE_NAME = 'Hope Estate', NEW_PERSON_TLD = 'me';
      ` }));
    } }],
  });
  return outputFiles[0].text;
}

const origin = 'https://home.example.test';
const valid = (validUntil) => ({ held: true, standing: 'valid', issuer: 'did:web:home.example.test:a:0x1', validFrom: '2026-12-25T10:00:00.000Z', validUntil });
const MEMBER = valid('2027-12-25T10:00:00.000Z'), EMAIL = valid('2027-01-24T10:00:00.000Z');
const journey = { email: 'none', connection: 'none', connected: false, name: 'none', member: 'none', protectedNaming: false };

/** A page whose every request is answered here. `estate(token, body, n)` answers the one request; `federation(token, body)` the ceremony. */
async function open(t, { estate, federation, claim = { state: 'unused' }, account = () => ({ json: { enabled: false } }), email = () => ({ status: 400, json: { error: 'unexpected' } }), privateHome = false }) {
  const script = await bundle(privateHome);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(4000);
  const csrf = Buffer.from(JSON.stringify({ origin, ts: Math.floor(Date.now() / 1000) })).toString('base64url') + '.fixture';
  const seen = { failures: [], estate: [], federation: [], email: [], account: [] };
  page.on('pageerror', error => seen.failures.push(error.message));
  await page.route('**/*', route => {
    const r = route.request(), path = r.url().slice(origin.length);
    if (!r.url().startsWith(origin)) { seen.failures.push('left the Home: ' + r.url()); return route.abort(); }
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
    if (path === '/connect/estate-services?owner=0x' + 'a'.repeat(40) + '&tld=me')
      return route.fulfill({ json: { claim } });
    if (path === '/a2a/auth/csrf') return route.fulfill({ json: { token: csrf } });
    const token = (r.headers().authorization ?? '').slice('Bearer '.length);
    if (r.method() === 'POST' && path === '/connect/estate-credentials' && r.headers()['x-csrf-token'] === csrf) {
      const body = r.postDataJSON();
      seen.estate.push([token, body]);
      // An answer may be a promise: a test holds the estate's answer back to see what else the page has begun.
      return Promise.resolve(estate(token, body, seen.estate.filter(([name]) => name === token).length)).then(answer => route.fulfill(answer));
    }
    if (r.method() === 'POST' && path === '/connect/estate-account-email' && r.headers()['x-csrf-token'] === csrf) {
      const body = r.postDataJSON();
      seen.account.push(body.action);
      return route.fulfill(account(body, seen.account.length));
    }
    if (r.method() === 'POST' && path === '/a2a/session/federated-credentials' && r.headers()['x-csrf-token'] === csrf) {
      const body = r.postDataJSON();
      seen.federation.push([token, body]);
      return route.fulfill(federation(token, body));
    }
    if (r.method() === 'POST' && (path === '/connect/email/start' || path === '/connect/email/verify') && token) {
      const body = r.postDataJSON();
      seen.email.push([path, body]);
      return route.fulfill(email(path, body));
    }
    seen.failures.push('unexpected request ' + r.method() + ' ' + path);
    return route.abort();
  });
  await page.goto(origin);
  await page.addScriptTag({ content: script });
  assert.deepEqual(seen.failures, [], 'the page loads');
  return { page, seen, show: (options) => page.evaluate(o => window.show(o), options) };
}
const ready = (results, emailOffered = true) => ({ json: { enabled: true, emailOffered, results } });

test('private Home flags a previous public association and warns about retained history after withdrawal', async t => {
  const { page, seen, show } = await open(t, { privateHome: true });
  await page.evaluate(() => { window.route = 'Hope Estate'; window.signed = false; });
  await show({ token: 'return', visibility: true });
  await expect(page.getByText(/Anyone who knows your agent address/)).toContainText('Hope Estate');
  assert.equal(await page.evaluate(() => window.signed), false);
  await page.getByRole('button', { name: 'Withdraw my Home address' }).click();
  await expect(page.getByText(/Your agent has no public Home listing/)).toBeVisible();
  await expect(page.getByText(/Earlier records and copies can remain public/)).toBeVisible();
  assert.equal(await page.evaluate(() => window.signed), true);
  assert.deepEqual(seen, { failures: [], estate: [], federation: [], email: [], account: [] });
});

test('private Home waits for a separate estate request even with a public name or a Commons offer', async t => {
  const { page, seen, show } = await open(t, {
    privateHome: true,
    account: () => ({ json: { enabled: true, view: { held: false } } }),
    estate: () => ready({ member: MEMBER, email: EMAIL }),
    federation: () => ({ json: { ...journey, memberOffered: true } }),
  });
  const request = page.getByRole('button', { name: 'Request estate credentials' });
  await show({ token: 'return', prompt: true });
  await show({ token: 'return', agentName: 'unrelated.me' });
  await expect(request).toBeVisible();
  await expect(page.getByTestId('credential-account-email')).toBeVisible();
  assert.deepEqual(seen, { failures: [], estate: [], federation: [], email: [], account: ['status'] });
  await request.click();
  await expect(page.getByTestId('credential-list')).toBeVisible();
  assert.deepEqual(seen.estate, [['return', { action: 'connect' }]]);
  assert.deepEqual(seen.federation, [['return', { action: 'status' }]]);
  await show({ token: 'next' });
  await expect(request).toBeVisible();
  await expect(page.getByTestId('credential-account-email')).toBeVisible();
  assert.deepEqual(seen.account, ['status', 'status']);
  assert.equal(seen.estate.length, 1);
  assert.equal(seen.federation.length, 1);
  assert.deepEqual(seen.failures, []);
});

test('current Commons ownership without a primary name is distinct from a credential', async t => {
  const { page, seen, show } = await open(t, {
    estate: () => ready({ member: MEMBER, email: EMAIL }),
    claim: { state: 'claimed', name: 'current.me' },
    federation: () => ({ status: 404, json: { error: 'not_configured' } }),
  });
  await show({ token: 'no-station' });
  const name = page.getByTestId('credential-name-registered');
  await expect(name).toContainText('Your agent owns current.me on AP Commons.');
  await expect(name).toHaveAttribute('data-state', 'issuer-offline');
  await expect(name).toContainText('You do not need to register again.');
  await expect(name.getByRole('button', { name: /Download/ })).toHaveCount(0);
  assert.deepEqual(seen.failures, []);
});

test('the name issuer can ask for an existing registration without a primary name or a second purchase', async t => {
  const { page, seen, show } = await open(t, {
    estate: () => ready({ member: MEMBER, email: EMAIL }),
    claim: { state: 'claimed', name: 'current.me' },
    federation: () => ({ json: { ...journey, nameEnrolment: true } }),
  });
  await show({ token: 'has-name' });
  await expect(page.getByRole('button', { name: 'Get Name Registered for current.me' })).toBeVisible();
  await expect(page.getByText('Choose a name here.')).toHaveCount(0);
  assert.deepEqual(seen.federation, [['has-name', { action: 'status' }]]);
  assert.deepEqual(seen.failures, []);
});

test('three cards in order, each with what it says, who issued it, when it expires and its state', async t => {
  const { page, seen, show } = await open(t, {
    estate: () => ready({ member: MEMBER, email: EMAIL }),
    // The Commons station still OFFERS its own Estate Member here; the page never asks for it.
    federation: () => ({ json: { ...journey, memberOffered: true, name: 'valid', nameValidUntil: '2027-06-01T00:00:00.000Z', nameEnrolment: true,
      enrolment: { name: 'sample.me', state: 'recorded' } } }),
  });
  await show({ token: 'both', agentName: 'sample.me', signInEmail: 'person@example.test' });
  const list = page.getByTestId('credential-list');
  await expect(list).toHaveAttribute('aria-label', 'Your credentials');
  await expect(list.locator('[data-testid^="credential-"][data-state]')).toHaveCount(3);
  assert.deepEqual(await list.locator('article').evaluateAll(cards => cards.map(c => c.dataset.testid)),
    ['credential-estate-member', 'credential-email-verified', 'credential-name-registered']);

  const member = page.getByTestId('credential-estate-member');
  await expect(member).toHaveAttribute('data-state', 'issued');
  await expect(member.getByRole('heading', { name: 'Estate Member' })).toBeVisible();
  await expect(member).toContainText('You are a member of Hope Estate.');
  await expect(page.getByTestId('credential-estate-member-state')).toHaveText('Issued');
  await expect(page.getByTestId('credential-estate-member-issuer')).toHaveText('Issued by Hope Estate');
  await expect(page.getByTestId('credential-estate-member-expires')).toHaveText('Expires December 25, 2027');
  await expect(member.getByRole('button', { name: 'Download credential' })).toBeVisible();

  const email = page.getByTestId('credential-email-verified');
  await expect(email).toHaveAttribute('data-state', 'issued');
  await expect(email.getByRole('button', { name: 'Download credential' })).toBeVisible();
  await expect(email).toContainText('You control an email address. The credential does not contain the address.');
  await expect(page.getByTestId('credential-email-verified-issuer')).toHaveText('Issued by Hope Estate');
  await expect(page.getByTestId('credential-email-verified-expires')).toHaveText('Expires January 24, 2027');
  await expect(email).toContainText('Checked by this estate when you signed in.');
  await expect(email.getByRole('button', { name: 'Verify my email' })).toHaveCount(0);
  await expect(page.getByTestId('credential-email-verified-independent')).toHaveCount(0);

  const name = page.getByTestId('credential-name-registered');
  await expect(name).toHaveAttribute('data-state', 'issued');
  await expect(name).toContainText('Your agent owns sample.me on AP Commons.');
  await expect(name.getByRole('button', { name: 'Download credential' })).toBeVisible();
  await expect(page.getByTestId('credential-name-registered-issuer')).toHaveText('Issued by AP Commons naming');
  await expect(page.getByTestId('credential-name-registered-expires')).toHaveText('Expires June 1, 2027');

  // One request for both, made by opening the page; the Commons station was only read, never asked to join.
  assert.deepEqual(seen.estate, [['both', { action: 'connect' }]]);
  assert.deepEqual(seen.federation.map(([, body]) => body.action), ['status']);
  await expect(page.getByRole('region', { name: 'Federation credentials' })).toHaveCount(0);
  await expect(page.getByText(/\b(VC|facet|attestation)\b/i)).toHaveCount(0);
  assert.equal((await list.innerText()).includes('example.test'), false, 'the list never shows an address by itself');
  assert.deepEqual(seen.failures, []);
});

test('the name card\'s read starts beside the estate\'s, not after it, and is made once (spec 466 V2)', async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const { page, seen, show } = await open(t, {
    estate: () => held.then(() => ready({ member: MEMBER, email: EMAIL })),
    federation: () => ({ json: { ...journey, name: 'valid', nameValidUntil: '2027-06-01T00:00:00.000Z', nameEnrolment: true,
      enrolment: { name: 'sample.me', state: 'recorded' } } }),
  });
  await show({ token: 'beside', agentName: 'sample.me', signInEmail: 'person@example.test' });
  // The estate has not answered. The federation's read has already been made.
  await expect.poll(() => seen.federation.length).toBe(1);
  assert.equal(seen.estate.length, 1);
  await expect(page.getByTestId('credential-list')).toHaveCount(0);
  release();
  await expect(page.getByTestId('credential-estate-member')).toHaveAttribute('data-state', 'issued');
  await expect(page.getByTestId('credential-name-registered')).toHaveAttribute('data-state', 'issued');
  // The card took the read that was begun: nothing was asked twice.
  assert.deepEqual(seen.federation.map(([, body]) => body.action), ['status']);
  assert.deepEqual(seen.estate, [['beside', { action: 'connect' }]]);
  assert.deepEqual(seen.failures, []);
});

test('the independent check from the federation is closed until asked for, then reachable, and shown when held', async t => {
  let held = false;
  const { page, seen, show } = await open(t, {
    estate: () => ready({ member: MEMBER, email: EMAIL }),
    federation: () => ({ json: held ? { ...journey, email: 'valid', emailValidUntil: '2026-12-26T10:00:00.000Z' } : journey }),
  });
  await show({ token: 'independent', signInEmail: 'person@example.test' });
  const email = page.getByTestId('credential-email-verified');
  const toggle = email.getByRole('button', { name: 'Get an independent check from the federation' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const region = page.locator('#' + await toggle.getAttribute('aria-controls'));
  await expect(region).toBeHidden();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('region', { name: 'Independent check from the federation' })).toBeVisible();
  await expect(region).toContainText('Verify an email with the federation');
  await expect(region.getByLabel('Email to verify')).toBeVisible();
  // Nothing was sent to the federation by opening it.
  assert.deepEqual(seen.federation.map(([, body]) => body.action), ['status']);

  held = true;
  await page.getByTestId('credential-name-registered').getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByTestId('credential-email-verified-independent')).toHaveText('Also checked independently by the federation. Expires December 26, 2026.');
  // The estate's own credential is still the card's first line.
  await expect(page.getByTestId('credential-email-verified-issuer')).toHaveText('Issued by Hope Estate');
  assert.deepEqual(seen.failures, []);
});

test('no receipt gives Estate Member alone, and one action: Verify my email', async t => {
  let verified = false;
  const { page, seen, show } = await open(t, {
    estate: () => ready({ member: MEMBER, email: verified ? EMAIL : { held: false } }),
    federation: () => ({ json: { ...journey, mailboxGrantRequired: true, nameEnrolment: true } }),
    email: (path, body) => {
      if (path === '/connect/email/start') return { json: { ok: true } };
      if (body.otp !== '123456') return { status: 400, json: { error: 'invalid or expired code' } };
      verified = true;
      return { json: { status: 'linked' } };
    },
  });
  await show({ token: 'passkey', agentName: 'sample.me' });
  await expect(page.getByTestId('credential-estate-member')).toHaveAttribute('data-state', 'issued');
  const email = page.getByTestId('credential-email-verified');
  await expect(email).toHaveAttribute('data-state', 'needs-action');
  await expect(page.getByTestId('credential-email-verified-state')).toHaveText('Needs action');
  await expect(email).toContainText('Your sign-in did not include an email code in the last five minutes. Verify your email to get this.');
  await expect(page.getByTestId('credential-email-verified-issuer')).toHaveCount(0);
  await expect(page.getByTestId('credential-email-verified-expires')).toHaveCount(0);
  // One action before the person chooses anything; the federation's check stays a closed, secondary choice.
  await expect(email.getByRole('button', { name: 'Verify my email' })).toBeVisible();
  await expect(email.getByRole('button', { name: 'Get an independent check from the federation' })).toHaveAttribute('aria-expanded', 'false');
  assert.deepEqual(seen.email, []);

  // The name step does not wait on the federation's mailbox permission, or on any member credential from Commons.
  const name = page.getByTestId('credential-name-registered');
  await expect(name).toHaveAttribute('data-state', 'needs-action');
  await expect(name.getByRole('button', { name: 'Get Name Registered for sample.me' })).toBeEnabled();

  await email.getByRole('button', { name: 'Verify my email' }).click();
  await email.getByLabel('Your email address').fill('Person@Example.test');
  await email.getByRole('button', { name: 'Send me a code' }).click();
  await expect(email.getByRole('status').filter({ hasText: 'We sent a six-digit code to person@example.test.' })).toBeVisible();
  await email.getByLabel('Six-digit code').fill('000000');
  await email.getByRole('button', { name: 'Verify', exact: true }).click();
  await expect(email.getByRole('alert')).toHaveText('That did not work: invalid or expired code.');
  await expect(email).toHaveAttribute('data-state', 'needs-action');
  await email.getByLabel('Six-digit code').fill('123456');
  await email.getByRole('button', { name: 'Verify', exact: true }).click();
  await expect(email).toHaveAttribute('data-state', 'issued');
  await expect(email).toContainText('Checked by this estate when you signed in.');
  assert.deepEqual(seen.email, [
    ['/connect/email/start', { email: 'person@example.test' }],
    ['/connect/email/verify', { email: 'person@example.test', otp: '000000' }],
    ['/connect/email/verify', { email: 'person@example.test', otp: '123456' }],
  ]);
  // Opening the page, then once more after the code was confirmed. The same request both times.
  assert.deepEqual(seen.estate, [['passkey', { action: 'connect' }], ['passkey', { action: 'connect' }]]);
  assert.deepEqual(seen.failures, []);
});

test('being issued is said as it is, checked again by itself, and never from a hidden tab', async t => {
  let deliver = false;
  const { page, seen, show } = await open(t, {
    estate: () => ready({ member: deliver ? MEMBER : { held: false, pending: true }, email: deliver ? EMAIL : { held: false, pending: true } }),
    federation: () => ({ json: journey }),
  });
  await show({ token: 'pending' });
  const member = page.getByTestId('credential-estate-member'), email = page.getByTestId('credential-email-verified');
  await expect(member).toHaveAttribute('data-state', 'pending');
  await expect(page.getByTestId('credential-estate-member-state')).toHaveText('Being issued…');
  await expect(page.getByTestId('credential-email-verified-state')).toHaveText('Being issued…');
  await expect(member).toContainText('Hope Estate is checking and signing this now. This page checks again by itself.');
  await expect(member).toHaveAttribute('aria-busy', 'true');
  // Not held, so nothing a held credential shows: no expiry, no download, no claim about the check.
  await expect(page.getByTestId('credential-estate-member-expires')).toHaveCount(0);
  await expect(member.getByRole('button', { name: 'Download credential' })).toHaveCount(0);
  await expect(email).not.toContainText('Checked by this estate');
  await expect(email.getByRole('button', { name: 'Verify my email' })).toHaveCount(0);

  // It asks again by itself.
  await expect.poll(() => seen.estate.length).toBeGreaterThan(1);
  // A hidden tab asks nothing.
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.tabState ?? 'visible' });
    window.tabState = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(400);
  const whileHidden = seen.estate.length;
  await page.waitForTimeout(900);
  assert.equal(seen.estate.length, whileHidden, 'no request from a hidden tab');
  // Visible again: it resumes, and the credential shows only once the runtime says it is held and valid.
  deliver = true;
  await page.evaluate(() => { window.tabState = 'visible'; document.dispatchEvent(new Event('visibilitychange')); });
  await expect(member).toHaveAttribute('data-state', 'issued');
  await expect(email).toHaveAttribute('data-state', 'issued');
  const settled = seen.estate.length;
  await page.waitForTimeout(900);
  assert.equal(seen.estate.length, settled, 'nothing is asked once both are held');
  assert.ok(seen.estate.every(([, body]) => body.action === 'connect'));
  assert.deepEqual(seen.failures, []);
});

test('an estate without the email setting shows the federation’s check on the email card, and one that issues nothing renders as before', async t => {
  const { page, seen, show } = await open(t, {
    estate: token => token === 'off' ? { status: 404, json: { error: 'not_configured' } } : ready({ member: MEMBER }, false),
    federation: () => ({ json: { ...journey, memberOffered: true, member: 'valid' } }),
  });
  // The estate issues Estate Member only.
  await show({ token: 'member-only', signInEmail: 'person@example.test' });
  const email = page.getByTestId('credential-email-verified');
  await expect(page.getByTestId('credential-estate-member')).toHaveAttribute('data-state', 'issued');
  await expect(email).toHaveAttribute('data-state', 'needs-action');
  await expect(email).toContainText('Verify an email address with the federation to get this.');
  await expect(email.getByRole('button', { name: 'Verify my email' })).toHaveCount(0);
  await expect(email.getByLabel('Email to verify')).toBeVisible();

  // The estate issues nothing of its own: the page is the federation's card, with the Commons member line, as before.
  await show({ token: 'off', signInEmail: 'person@example.test' });
  const legacy = page.getByRole('region', { name: 'Federation credentials' });
  await expect(legacy).toBeVisible();
  await expect(legacy).toContainText('Estate Member');
  await expect(legacy.getByText('Verify an email with the federation')).toBeVisible();
  await expect(page.getByTestId('credential-list')).toHaveCount(0);
  for (const id of ['credential-estate-member', 'credential-email-verified', 'credential-name-registered'])
    await expect(page.getByTestId(id)).toHaveCount(0);
  // And the prompt after sign-in is still offered there, and is not on an estate that issues its own email credential.
  await show({ token: 'off', signInEmail: 'person@example.test', prompt: true });
  await expect(page.getByRole('region', { name: 'Federation credentials' })).toBeVisible();
  assert.deepEqual(seen.estate.filter(([token]) => token === 'off').map(([, body]) => body.action), ['connect']);
  assert.deepEqual(seen.failures, []);
});

test('an estate that issues its own Email Verified shows no federation prompt after sign-in', async t => {
  const { page, seen, show } = await open(t, {
    estate: () => ready({ member: MEMBER, email: EMAIL }),
    federation: () => ({ json: journey }),
  });
  await show({ token: 'prompt', signInEmail: 'person@example.test', prompt: true });
  await expect.poll(() => seen.estate.length).toBe(1);
  await page.waitForTimeout(300);
  await expect(page.getByRole('region', { name: 'Federation credentials' })).toHaveCount(0);
  assert.deepEqual(seen.estate, [['prompt', { action: 'status' }]]);
  assert.deepEqual(seen.federation, []);
  assert.deepEqual(seen.failures, []);
});

test('account-only Email Verified is its own item, needs its own code, and leaves the three cards as they are', async t => {
  let issued = false;
  const { page, seen, show } = await open(t, {
    estate: () => ready({ member: MEMBER, email: EMAIL }), federation: () => ({ json: journey }),
    account: ({ action }) => { if (action === 'connect') issued = true; return { json: { enabled: true, view: issued ? { ...EMAIL, issuer: 'did:pkh:eip155:1:0x' + '1'.repeat(40) } : { held: false } } }; },
    email: (path) => ({ json: path.endsWith('verify') ? { status: 'linked' } : { sent: true } }),
  });
  await show({ token: 'own', signInEmail: 'person@example.test' });
  const card = page.getByTestId('credential-account-email');
  await expect(card).toHaveAttribute('data-state', 'needs-action');
  await expect(card.getByRole('heading', { name: 'Email Verified, account-only' })).toBeVisible();
  await expect(page.getByTestId('credential-list').locator('article')).toHaveCount(3);
  await expect(page.getByTestId('credential-email-verified')).toHaveAttribute('data-state', 'issued');
  assert.deepEqual(seen.account, ['status']);
  await card.getByRole('button', { name: 'Verify my email' }).click();
  await card.getByRole('button', { name: 'Send me a code' }).click();
  await card.getByLabel('Six-digit code').fill('123456');
  await card.getByRole('button', { name: 'Verify', exact: true }).click();
  await expect(card).toHaveAttribute('data-state', 'valid');
  await expect(card).toContainText('Expires January 24, 2027');
  await expect(page.getByTestId('credential-email-verified')).toHaveAttribute('data-state', 'issued');
  assert.deepEqual(seen.account, ['status', 'connect']);
  assert.deepEqual(seen.failures, []);
});

test('a Home that does not offer it, or not to this person, shows no such item', async t => {
  const { page, seen, show } = await open(t, { estate: () => ready({ member: MEMBER, email: EMAIL }), federation: () => ({ json: journey }) });
  await show({ token: 'none', signInEmail: 'person@example.test' });
  await expect(page.getByTestId('credential-list')).toBeVisible();
  await expect.poll(() => seen.account.length).toBe(1);
  await expect(page.getByTestId('credential-account-email')).toHaveCount(0);
  assert.deepEqual(seen.failures, []);
});
