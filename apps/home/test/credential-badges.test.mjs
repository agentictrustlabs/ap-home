// Render the real person page and the shared badge reader with independent sources.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const home = new URL('../', import.meta.url);
const require = createRequire(new URL('../../package.json', home));
const { build } = createRequire(require.resolve('tsx'))('esbuild');

test('the person’s other credentials can be empty while a federation credential is verified', async t => {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(home), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import CredentialsPage from './app/(portal)/credentials/page';
      import { CredentialBadges } from './src/components/portal/CredentialBadges';
      const root = createRoot(document.getElementById('root'));
      window.render = mode => {
        window.mode = mode;
        root.render(mode === 'org'
          ? <CredentialBadges whose="this organization's" sources={{holder:'org', listVault:async () => []}} />
          : <CredentialsPage key={mode} />);
      };
    ` },
    platform: 'browser', bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
    plugins: [{ name: 'isolated-badge-sources', setup(builder) {
      builder.onResolve({ filter: /\/(session|credentials|onboarding|federated-mailbox-grant|profile-store|credential-badge-sources|ask|domain|config|sign-in-email|CommonsNameCard|credential-requests|use-estate-credentials|ConfirmSession|SectionShell|chain|AgentName|agent-relationships|classified-signature|myorgwallet-issuer|ReservedSections)$/ },
        () => ({ path: 'fixtures', namespace: 'test' }));
      builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ resolveDir: fileURLToPath(home), contents: `
        export const useSession = () => ({
          agentAddress:'0x'+'1'.repeat(40), agentDeployed:true, credentialCheckReady:true,
          session:{token:'synthetic',via:'email'}, profile:{credential:'oidc'}
        });
        export const SectionShell = ({children}) => children, AgentName = () => null, ConfirmSession = () => null;
        export const CHAIN = {}, CHAIN_ID = 3432073, CONTRACTS = {};
        export const ESTATE_NAME = 'Home', NEW_PERSON_TLD = 'me', whitelabel = {brand:{name:'Home'}};
        import {useState, useEffect} from 'react';
        export function useEstateCredentials(token) {
          const [read, setRead] = useState(null);
          useEffect(() => { if (token) setRead({kind:'off'}); }, [token]);
          return {read};
        }
        export const usePersonNameRoute = () => 'off', CommonsNameCard = () => null;
        export const readCredentialAsks = async () => 'off';
        export const askIsAvailable = () => false;
        export const listPersonRecords = async () => [{record_type:'credential.federated:home'}];
        export const readPersonRecord = async () => { window.unexpectedRead = true; };
        export const libraryBadgeReader = () => async () => {
          if (window.mode === 'unavailable') throw Error('offline');
          return window.mode === 'member' ? [{type:'MembershipCredential',hash:'test'}] : [];
        };
        const unused = () => { throw Error('unneeded access'); };
        export const ReservedCredentials = unused, credentialsDescription='fixture';
        export {unused as readVerifiedEmails, unused as loadImpactProfile, unused as activateInteractionsIfNeeded,
          unused as signHashFor, unused as matchingSignInEmail, unused as homeScope,
          unused as approveCredentialAsk, unused as declineCredentialAsk, unused as shownCredentials, unused as verifierHost,
          unused as resolveVia, unused as mailboxGrant, unused as classifiedSignatureVerifier,
          unused as verifyWorkspaceCredential, unused as verifyRelationshipCredential};
      ` }));
    } }],
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers:'block' });
  page.setDefaultTimeout(4000);
  const origin = 'https://home.example.invalid';
  const issuer = 'did:web:issuer.example.invalid';
  const csrf = Buffer.from(JSON.stringify({ origin, ts: Math.floor(Date.now()/1000) })).toString('base64url') + '.fixture';
  const calls = [];
  page.on('pageerror', error => calls.push(error.message));
  await page.route('**/*', route => {
    const request = route.request();
    if (request.url() === origin + '/') return route.fulfill({contentType:'text/html', body:'<div id="root"></div>'});
    if (request.url() === origin + '/a2a/auth/csrf') return route.fulfill({json:{token:csrf}});
    if (request.url() === origin + '/a2a/session/federated-credentials' && request.method() === 'POST') {
      calls.push(request.postDataJSON());
      return route.fulfill({json:{email:'valid', emailIssuerDid:issuer, name:'none', connection:'verified', connected:true}});
    }
    calls.push('unexpected request');
    return route.abort();
  });
  await page.goto(origin);
  await page.addScriptTag({content:outputFiles[0].text});
  const show = mode => page.evaluate(mode => window.render(mode), mode);
  const federation = page.getByRole('region', {name:'Federation credentials'});
  const empty = page.getByText('No other credentials yet', {exact:true});
  const orgEmpty = page.getByText('No credentials yet', {exact:true});

  await show('empty');
  await expect(federation).toContainText('Verified now');
  await expect(federation).toContainText(issuer);
  await expect(page.getByRole('heading', {name:'Other credentials'})).toBeVisible();
  await expect(page.getByText('From your vault and Library')).toBeVisible();
  await expect(empty).toBeVisible();
  await expect(orgEmpty).toHaveCount(0);

  await show('member');
  await expect(federation).toContainText('Verified now');
  await expect(page.getByTestId('credential-badge')).toContainText('Membership');
  await expect(empty).toHaveCount(0);

  await show('unavailable');
  await expect(federation).toContainText('Verified now');
  await expect(page.getByText(/credentials could not be read/)).toBeVisible();
  await expect(empty).toHaveCount(0);

  await show('org');
  await expect(page.getByRole('heading', {name:'Held credentials'})).toBeVisible();
  await expect(orgEmpty).toBeVisible();
  await expect(page.getByText('From your vault and Library')).toHaveCount(0);
  await expect(federation).toHaveCount(0);
  assert.equal(await page.evaluate(() => window.unexpectedRead), undefined);
  assert.deepEqual(calls, [{action:'status'},{action:'status'},{action:'status'}]);
});
