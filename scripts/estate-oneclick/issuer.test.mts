// Spec 461 §8.2 — the one-click build's `issuer` step: where it runs, what it asks the key vault for, and what it
// decides is left to do. Pure parts only (no chain, no key service, no estate).
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { TOML_PATHS } from './env-blocks.mts';
import assert from 'node:assert/strict';
import { HOSTED_STEPS, OWN_STEPS } from './plan.mts';
import { commands, ensureIssuerVault, issuerBindRefusal, needsUnseal, ISSUER_KEY_SUFFIXES, type CvmRun } from './kms.mts';
import { facetValidFrom, issuerAgentOf, issuerOutcome, issuerWork, type IssuerObserved } from './issuer.mts';
import { estateIssuerCredentialTypes, estateIssuerKeyId, estateIssuerKeyName, parseStatusPath, statusListDue, statusListUrl, STATUS_LIST_VALIDITY_MS } from '../../apps/shared/src/estate-issuer-names.ts';

const kms = { resourceGroup: 'rg', vm: 'vm', config: '/etc/akcs.toml', envFile: '/etc/akcs.env', issuer: 'https://kms.example', signingKey: '/k', kid: 'kid', audience: 'aud', tokenTtlSecs: 60, runtimeSigningPurposes: 'EIP712' } as never;

test('an issuer preview without listener pins preserves the release files and build checkpoint', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'estate-issuer-preview-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const id = 'preview';
  const agent = '0x' + 'a'.repeat(40);
  const files = new Map([
    ['request.json', JSON.stringify({ id, name: 'Preview', requestId: 'req_preview', requestedBy: agent, ownerKey: { kty: 'RSA', n: 'test', e: 'AQAB' } })],
    ['town.json', JSON.stringify({ ...JSON.parse(readFileSync('scripts/estate-oneclick/towns/faithchain.json', 'utf8')), deployment: {} })],
    [`estates/${id}.estate.json`, JSON.stringify({ agents: { interactions: agent } })],
    [`.estate-oneclick-${id}.json`, JSON.stringify({ done: ['workers-config', 'key-vault', 'deploy'], deployedDigest: 'original', notes: [], operatorNotes: [] })],
  ]);
  for (const path of Object.values(TOML_PATHS)) files.set(path, `[env.${id}]\nname = "preview"\n[env.${id}.vars]\n`);
  for (const [path, text] of files) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('scripts/estate-oneclick/run.mts'),
    '--request', 'request.json', '--only', 'issuer', '--dry-run'], { cwd, encoding: 'utf8', env: { TOWN_PROFILE_FILE: 'town.json' } });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /issuerOnChain/);
  const direct = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('scripts/estate-oneclick/run.mts'),
    '--request', 'request.json', '--only', 'issuer', '--direct', '--dry-run'], { cwd, encoding: 'utf8', env: { TOWN_PROFILE_FILE: 'town.json' } });
  assert.equal(direct.status, 0, direct.stderr + direct.stdout);
  assert.match(direct.stdout, /vault status mode without a runtime signing token/);
  assert.doesNotMatch(direct.stdout, /AKCS_ISSUER_TOKEN|create-key|bind-caller|mint-token/);
  for (const [path, text] of files) assert.equal(readFileSync(join(cwd, path), 'utf8'), text, path);
});

test('issuer runs right after vault-custody: hosted before town and check, own in the estate part', () => {
  const h = HOSTED_STEPS as readonly string[];
  assert.equal(h.indexOf('issuer'), h.indexOf('vault-custody') + 1);
  assert.ok(h.indexOf('issuer') < h.indexOf('town') && h.indexOf('issuer') < h.indexOf('check'));
  const own = OWN_STEPS.estate as readonly string[];
  assert.equal(own.indexOf('issuer'), own.indexOf('vault-custody') + 1);
  assert.ok(!(OWN_STEPS.town as readonly string[]).includes('issuer') && !(OWN_STEPS.finish as readonly string[]).includes('issuer'));
  assert.equal(h.indexOf('accredit'), h.indexOf('town') + 1);
  assert.equal(OWN_STEPS.finish.indexOf('accredit'), OWN_STEPS.finish.indexOf('town') + 1);
  assert.ok(!own.includes('accredit'));
});

test('the issuer is the connect service agent, lowercased; an estate without one cannot issue', () => {
  assert.deepEqual(issuerAgentOf({ agents: { interactions: '0xABCDEF0000000000000000000000000000000001', estate: '0x2' } }), { agent: '0xabcdef0000000000000000000000000000000001', role: 'interactions' });
  assert.throws(() => issuerAgentOf({ agents: { estate: '0x2' } }));
});

test('the key vault: two P-256 issuing keys, purposes = facet key ids, and one caller confined to them and to issue + status', () => {
  const c = commands(kms, 'e1');
  assert.match(c.createIssuerKeys, /create-key --tenant-id e1 --name e1-issuer-vc-jose --kind SIGNING --algorithm P256 --purpose issuer-key:vc-jose:e1-connect-1/);
  assert.match(c.createIssuerKeys, /create-key --tenant-id e1 --name e1-issuer-sd-jwt --kind SIGNING --algorithm P256 --purpose issuer-key:sd-jwt:e1-connect-1/);
  assert.match(c.bindIssuer, /--subject e1-issuer /);
  assert.match(c.bindIssuer, /--purposes issuer-key:vc-jose:e1-connect-1,issuer-key:sd-jwt:e1-connect-1 /);
  assert.match(c.bindIssuer, /--signing-purposes ES256_STATUS_SHA256 /);
  assert.doesNotMatch(c.bindIssuer, /ES256_ISSUE_SHA256|RAW_32_BYTE_DIGEST|EIP712|ERC4337|--profile/);
  assert.equal(estateIssuerKeyId('e1', 'es256-vc-jose'), 'issuer-key:vc-jose:e1-connect-1');
  assert.equal(estateIssuerKeyName('e1', 'es256-sd-jwt'), 'e1-issuer-sd-jwt');
  // Creating the issuing keys opens the unseal path; binding the caller does not.
  const st = { tenant: true, callers: ['e1-runtime'], keys: { 'e1-relay': 'a', 'e1-interactions-session': 'b' } };
  assert.equal(needsUnseal(st, 'e1', ISSUER_KEY_SUFFIXES), true);
  assert.equal(needsUnseal({ ...st, keys: { ...st.keys, 'e1-issuer-vc-jose': 'c', 'e1-issuer-sd-jwt': 'd' } }, 'e1', ISSUER_KEY_SUFFIXES), false);
});

const label = 'estate-' + 'a'.repeat(32);
function fakeCvm(opts: { refuseCaller?: string; purposes?: string[] } = {}) {
  const kmsState = { tenant: true, label, issuerPurposes: opts.purposes ?? ['ES256_STATUS_SHA256'], callers: ['e1-vault', 'e1-runtime'], keys: { 'e1-relay': 'r', 'e1-interactions-session': 'i' } as Record<string, string> };
  const ran: string[] = [];
  const run: CvmRun = (script) => {
    if (/ status 2>/.test(script)) return `KMS ${JSON.stringify(kmsState)}\n`;
    ran.push(script.includes('create-key') ? 'create-key' : script.includes('bind-caller') ? 'bind-caller' : 'other');
    if (script.includes('create-key')) for (const m of script.matchAll(/--name (\S+)/g)) kmsState.keys[m[1]] = `id-${m[1]}`;
    if (script.includes('bind-caller')) { if (opts.refuseCaller) return opts.refuseCaller; kmsState.callers.push('e1-issuer'); }
    return '';
  };
  return { run, ran };
}

test('ensureIssuerVault makes what is missing once; a re-run makes nothing', () => {
  const f = fakeCvm();
  const first = ensureIssuerVault(f.run, kms, 'e1', label);
  assert.deepEqual(first, { keys: { 'es256-vc-jose': 'id-e1-issuer-vc-jose', 'es256-sd-jwt': 'id-e1-issuer-sd-jwt' }, caller: true });
  assert.deepEqual(f.ran, ['create-key', 'bind-caller']);
  assert.deepEqual(ensureIssuerVault(f.run, kms, 'e1', label), first);
  assert.deepEqual(f.ran, ['create-key', 'bind-caller'], 'nothing twice');
});

test('a key service that will not bind the issuer caller is reported in its words, never worked around', () => {
  const f = fakeCvm({ refuseCaller: 'Error: unknown signing purpose ES256_STATUS_SHA256' });
  const r = ensureIssuerVault(f.run, kms, 'e1', label);
  assert.equal(r.caller, false);
  assert.match((r as { blocked: string }).blocked, /does not know the purpose ES256_STATUS_SHA256 yet .*unknown signing purpose/);
  assert.equal(issuerBindRefusal('Error: tenant locked'), 'the key service would not bind the issuer caller: Error: tenant locked');
});

const all: IssuerObserved = { keys: { 'es256-vc-jose': 'a', 'es256-sd-jwt': 'b' }, caller: true, agentTyped: true, facets: { 'es256-vc-jose': 'anchored', 'es256-sd-jwt': 'anchored' }, declared: true, deployed: true, tokenInstalled: true };

test('issuerWork: a fresh estate does everything, in order; a built one does nothing', () => {
  assert.deepEqual(issuerWork({ keys: {}, caller: false, agentTyped: false, facets: {}, declared: false, deployed: false, tokenInstalled: false }),
    ['keys', 'caller', 'agent-type', 'sign:es256-vc-jose', 'anchor:es256-vc-jose', 'sign:es256-sd-jwt', 'anchor:es256-sd-jwt', 'declare', 'deploy-runtime']);
  assert.deepEqual(issuerWork(all), []);
});

test('issuerWork: only what changed — a signed facet is anchored, not re-signed; a token alone redeploys the runtime', () => {
  assert.deepEqual(issuerWork({ ...all, facets: { ...all.facets, 'es256-sd-jwt': 'signed' } }), ['anchor:es256-sd-jwt', 'declare', 'deploy-runtime']);
  assert.deepEqual(issuerWork({ ...all, tokenInstalled: false }), ['token', 'deploy-runtime']);
  assert.deepEqual(issuerWork({ ...all, deployed: false }), ['deploy-runtime']);
  assert.deepEqual(issuerWork({ ...all, caller: false, callerBlocked: 'no ES256_STATUS_SHA256', tokenInstalled: false }), [], 'a refused caller is the report, not a retry');
});

test('facetValidFrom keeps a published key\'s validFrom, so the same facet (and anchor) comes out on every run', () => {
  const jwk = { x: 'X', y: 'Y' };
  const now = new Date('2026-12-21T10:00:00.000Z');
  const declared = [{ suite: 'es256-vc-jose', document: { facet: { validFrom: '2026-12-01T00:00:00.000Z', publicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'X', y: 'Y' } } } }];
  assert.equal(facetValidFrom(declared, 'es256-vc-jose', jwk, now), '2026-12-01T00:00:00.000Z');
  assert.equal(facetValidFrom(declared, 'es256-vc-jose', { x: 'X2', y: 'Y' }, now), now.toISOString(), 'a new key is a new facet');
  assert.equal(facetValidFrom(declared, 'es256-sd-jwt', jwk, now), now.toISOString());
  assert.equal(facetValidFrom(undefined, 'es256-vc-jose', jwk, now), now.toISOString());
});

test('issuerOutcome: done only when the document matches the chain and every list is signed, fresh and large enough', () => {
  const did = 'did:web:h:a:0x1';
  const ok = (url: string) => ({ url, ok: true as const, entries: 131_072 });
  assert.equal(issuerOutcome({ did, document: { ok: true }, lists: [ok('a'), ok('b'), ok('c')] }).state, 'done');
  assert.equal(issuerOutcome({ did, document: { ok: false, reason: 'document_mismatch' }, lists: [ok('a')] }).state, 'failed');
  assert.equal(issuerOutcome({ did, document: { ok: true }, lists: [{ url: 'a', ok: true, entries: 1024 }] }).state, 'failed');
  const waiting = issuerOutcome({ did, document: { ok: true }, lists: [{ url: 'a', ok: false, reason: 'status_signer_unavailable: this estate has no issuance-evidence minter' }] });
  assert.equal(waiting.state, 'waiting');
  assert.match(waiting.detail, /resolves and matches the chain/);
  assert.equal(issuerOutcome({ did, document: { ok: true }, lists: [ok('a')], callerBlocked: 'no ES256_STATUS_SHA256' }).state, 'waiting');
  assert.equal(issuerOutcome({ did, document: { ok: true }, lists: [{ url: 'a', ok: false, reason: 'status_list_signer_mismatch: another key' }] }).state, 'failed', 'a list signed by another key is wrong, not waiting');
});

test('status list paths and freshness (S2: valid 48 h, re-signed daily)', () => {
  const url = statusListUrl('https://h.example/', 'issuer-key:vc-jose:e1-connect-1', 'revocation');
  assert.equal(url, 'https://h.example/status/issuer-key%3Avc-jose%3Ae1-connect-1/revocation/0');
  assert.deepEqual(parseStatusPath(new URL(url).pathname), { keyId: 'issuer-key:vc-jose:e1-connect-1', purpose: 'revocation', n: 0 });
  for (const bad of ['/status/x/revocation/0', '/status/issuer-key%3Avc-jose%3Ae1-connect-1/nope/0', '/status/issuer-key%3Avc-jose%3Ae1-connect-1/token/01', '/other/a/b/0']) assert.equal(parseStatusPath(bad), null, bad);
  const t = Date.parse('2026-12-21T00:00:00Z');
  const list = { validFrom: t, validUntil: t + STATUS_LIST_VALIDITY_MS };
  assert.equal(statusListDue(null, t), true);
  assert.equal(statusListDue(list, t + 23 * 3600_000), false);
  assert.equal(statusListDue(list, t + 24 * 3600_000), true);
});

test('the builder\'s step publishes no raw key: the issuer token goes to a Worker secret, the issuer to a derived var', async () => {
  const { readFileSync } = await import('node:fs');
  const run = readFileSync('scripts/estate-oneclick/run.mts', 'utf8');
  const step = run.slice(run.indexOf('  issuer: {'), run.indexOf("  'town-name': {"));
  assert.ok(step.includes("if (issuer.statusMode === 'bootstrap' && work.includes('token'))"));
  assert.match(step, /putSecret\('runtime', 'AKCS_ISSUER_TOKEN', issuerToken\)/);
  assert.match(step, /setVar\('runtime', 'ISSUER', issuerJson\)/);
  assert.doesNotMatch(step, /generatePrivateKey|PRIVATE_KEY|privateKeyToAccount|setHomeEnv/);
});

test('Connect is local only and its caller cannot issue credentials', () => {
  assert.deepEqual(estateIssuerCredentialTypes(undefined)['es256-sd-jwt'], ['demo-person', 'email-connected']);
  for (const purposes of [[], ['ES256_STATUS_SHA256','ES256_ISSUE_SHA256'], ['*']]) {
    const f = fakeCvm({ purposes });
    assert.equal(ensureIssuerVault(f.run, kms, 'e1', label).caller, false);
  }
});

test('missing or duplicate status lists cannot complete the issuer step', () => {
  const x = { url: 'one', ok: true as const, entries: 131072 };
  for (const lists of [[x], [x,x,x]]) {
    assert.equal(issuerOutcome({ did:'did:web:example.org', document:{ok:true}, lists }).state,'failed');
  }
});

test('issuer refuses a tenant bound to another approved request before key creation', () => {
  const f = fakeCvm();
  assert.throws(() => ensureIssuerVault(f.run, kms, 'e1', 'estate-' + 'b'.repeat(32)), /operator review/);
  assert.deepEqual(f.ran, []);
});

test('the AP1 and AP3 Home builds use their own reviewed town deployment and standing registry', async () => {
  const { getDeployments } = await import('@ap-home/deployments');
  const { signInBuildInputs } = await import('./cloudflare-home.mts');
  for (const id of ['ap1-estate', 'ap3-estate']) {
    const estate = JSON.parse(readFileSync(`estates/${id}.estate.json`, 'utf8'));
    const build = JSON.parse(readFileSync(`estates/${id}.home-build.json`, 'utf8'));
    const { deploymentEpoch, ...deployment } = JSON.parse(readFileSync(`deployments/json/${estate.town}.json`, 'utf8'));
    assert.match(deploymentEpoch, /^ep_[0-9a-f]{16}$/);
    assert.match(deployment.credentialStandingRegistry, /^0x[0-9a-fA-F]{40}$/);
    assert.deepEqual(getDeployments(estate.town), { ...deployment, deploymentEpoch });
    assert.equal(Number(build.NEXT_PUBLIC_CHAIN_ID), deployment.chainId);
    assert.equal(build.NEXT_PUBLIC_HOME_ORIGIN, 'https://' + estate.homeHost);
    assert.deepEqual(JSON.parse(build.NEXT_PUBLIC_CONTRACTS_JSON), deployment);
    if (id === 'ap3-estate') {
      const runtime = readFileSync('apps/agent-runtime/wrangler.toml', 'utf8').split('[env.ap3-estate.vars]')[1]!.split('\n[')[0]!;
      const service = (name: string) => runtime.match(new RegExp('^' + name + ' = "([^"]+)"', 'm'))?.[1];
      assert.equal(service('INTERACTIONS_SERVICE_SA'), estate.agents.interactions);
      assert.equal(build.NEXT_PUBLIC_INTERACTIONS_SERVICE_SA, estate.agents.interactions);
      assert.equal(build.NEXT_PUBLIC_DELIVERY_SERVICE_SA, service('DELIVERY_SERVICE_SA') ?? estate.agents.interactions);
    }
    const signIn = signInBuildInputs(true, id, estate.homeHost, deployment.chainId);
    assert.deepEqual(signIn, { NEXT_PUBLIC_CREDENTIAL_METHODS: 'google,email,wallet', NEXT_PUBLIC_ACCOUNT_FIRST_HOME: '1', NEXT_PUBLIC_RESERVED_APPS: '1' });
    for (const [key, value] of Object.entries(signIn)) assert.equal(build[key], value);
    const email = { NEXT_PUBLIC_CREDENTIAL_METHODS: 'email' };
    assert.deepEqual(signInBuildInputs(false, id, estate.homeHost, deployment.chainId), email);
    assert.deepEqual(signInBuildInputs(true, id, 'alias.' + estate.homeHost, deployment.chainId), email);
    assert.deepEqual(signInBuildInputs(true, id, estate.homeHost, 34348), email);
    assert.deepEqual(signInBuildInputs(true, 'other', estate.homeHost, deployment.chainId), email);
  }
});
