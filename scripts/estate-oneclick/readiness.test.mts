import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureNamingGate, ensurePaymentGate } from './naming-gate.mts';
import { homeFederationEnv, stampEnvBlock } from './env-blocks.mts';
import { HOSTED_STEPS, OWN_STEPS, buildStepIds } from './plan.mts';
import { NOT_JOINED, estateServicesChoice, estateServicesDocument, parseFederationBlock, publishedFindings } from './federation.mts';

test('a retry preserves the gate and custody file; the file stays private', () => {
  const dir = mkdtempSync(join(tmpdir(), 'estate-gate-'));
  try {
    const file = join(dir, '.estate-test.local');
    writeFileSync(file, "RPC_URL='https://rpc.example'\n", { mode: 0o644 });
    const first = ensureNamingGate(file);
    assert.deepEqual(ensureNamingGate(file), first);
    assert.match(readFileSync(file, 'utf8'), /^RPC_URL='https:\/\/rpc.example'/);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    writeFileSync(file, 'NAMING_GATE_PRIVATE_KEY=broken\n');
    assert.throws(() => ensureNamingGate(file), /malformed/);
    assert.equal(readFileSync(file, 'utf8'), 'NAMING_GATE_PRIVATE_KEY=broken\n');
  } finally { rmSync(dir, { recursive: true }); }
});

const toml = '[env.faithnet]\nname = "demo-a2a-faithnet"\n[env.faithnet.vars]\nEMAIL_FROM = "old@faithnet.ai"\nEMAIL_ZONES = "faithnet.me"\n[[env.faithnet.send_email]]\nname = "SEND_EMAIL"\n';
const input = {
  id: 'test-estate', app: 'runtime' as const,
  names: { runtime: 'test-runtime', vault: 'test-vault', edge: 'test-edge', homeMcp: 'test-home-mcp', approval: 'test-approval' },
  hosts: { runtime: 'https://runtime.example', vault: 'https://vault.example', edge: 'https://edge.example', homeMcp: 'https://home-mcp.example' },
  homeOrigin: 'https://home.example', derived: {}, siblingExtras: [],
};
test('hosted outbound mail is explicitly configured without inheriting inbound zones', () => {
  const { block } = stampEnvBlock(toml, { ...input, outboundEmail: { from: 'invites@faithnet.ai', name: 'Test Estate' } });
  assert.match(block, /\[\[env.test-estate.send_email\]\]/);
  assert.match(block, /EMAIL_FROM = "invites@faithnet.ai"/);
  assert.match(block, /EMAIL_FROM_NAME = "Test Estate"/);
  assert.doesNotMatch(block, /EMAIL_ZONES|old@/);
});
test('cross-account mail requires the owner to configure a sender', () => {
  assert.doesNotMatch(stampEnvBlock(toml, { ...input, crossAccount: true }).block, /send_email|EMAIL_FROM/);
  const { block } = stampEnvBlock(toml, { ...input, crossAccount: true, outboundEmail: { from: 'signin@owner.example', name: 'Owner' } });
  assert.match(block, /send_email/);
  assert.match(block, /signin@owner.example/);
});
test('hosted approval precedes Home launch; an owner gets approval from the town finish step', () => {
  assert.ok(HOSTED_STEPS.indexOf('names') < HOSTED_STEPS.indexOf('home'));
  assert.ok(OWN_STEPS.finish.includes('names'));
  assert.ok(!(OWN_STEPS.estate as readonly string[]).includes('names'));
});

test("a stamped vault gets ITS OWN audit archive bucket, never faithnet's (and keeps the hourly cron)", () => {
  const vaultToml = readFileSync('apps/vault/wrangler.toml', 'utf8');
  const { block } = stampEnvBlock(vaultToml, { ...input, app: 'vault' as const, from: 'faithnet' });
  assert.match(block, /\[\[env.test-estate.r2_buckets\]\]\nbinding = "AUDIT_ARCHIVE"\nbucket_name = "test-estate-vault-audit-archive"/);
  assert.doesNotMatch(block, /faithnet-vault-audit-archive/);
  assert.match(block, /\[env.test-estate.triggers\]\ncrons = \["17 \* \* \* \*"\]/);
});

test("aims-w2 H10 — a stamped RUNTIME gets its own runtime audit archive, the chain writer, and only the retention cron", () => {
  const runtimeToml = readFileSync('apps/agent-runtime/wrangler.toml', 'utf8');
  const { block } = stampEnvBlock(runtimeToml, { ...input, app: 'runtime' as const, from: 'faithnet' });
  assert.match(block, /\[\[env.test-estate.r2_buckets\]\]\nbinding = "AUDIT_ARCHIVE"\nbucket_name = "test-estate-runtime-audit-archive"/);
  assert.doesNotMatch(block, /faithnet-runtime-audit-archive|test-estate-vault-audit-archive/);
  assert.match(block, /name = "AUDIT_CHAIN", class_name = "AuditChainDO"/);
  assert.match(block, /\[env.test-estate.triggers\]\ncrons = \["17 \* \* \* \*"\]/);
  assert.doesNotMatch(block, /\*\/2 \* \* \* \*/); // faithnet's cache warmer is not copied
});
test('a new estate\'s vault does not take faithnet\'s declared vault settings', () => {
  const vaultToml = '[env.faithnet]\nname = "faithnet-vault"\n[env.faithnet.vars]\nLEGACY_VAULT_KEY_BINDINGS = "allow-until-rebind"\nLEGACY_VAULT_KEY_DELEGATION_MANAGERS = "0x710cb1bF08C234Df397e0910331e0A29710EF4F7"\nVAULT_KEEP = "yes"\n';
  const { block } = stampEnvBlock(vaultToml, { ...input, app: 'vault' as const });
  assert.doesNotMatch(block, /LEGACY_VAULT_KEY/);
  assert.match(block, /VAULT_KEEP = "yes"/);
});

// ── the federation step (spec 460) ───────────────────────────────────────────────────────────────────────────
const fa = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const fedBlock = { coin: { commonsChainId: 3431798, coin: fa(0x11), credits: fa(0x12), services: fa(0x13), desk: fa(0x14), bridge: fa(0x15), commonsSubregistries: { me: fa(0x16), org: fa(0x17), church: fa(0x18), team: fa(0x19), circle: fa(0x1a) } }, approvals: 'https://federation.example/approvals' };

test('federation runs where the estate\'s keys are, after its estate agent exists, and every step it names is in the builder', () => {
  assert.ok(HOSTED_STEPS.indexOf('federation') > HOSTED_STEPS.indexOf('estate-name'));
  assert.ok(HOSTED_STEPS.indexOf('federation') > HOSTED_STEPS.indexOf('names'));
  assert.ok(HOSTED_STEPS.indexOf('federation') < HOSTED_STEPS.indexOf('check'));
  const own = OWN_STEPS.estate as readonly string[];
  assert.ok(own.indexOf('federation') > own.indexOf('estate-name') && own.indexOf('federation') < own.indexOf('handover'));
  assert.ok(!(OWN_STEPS.town as readonly string[]).includes('federation') && !(OWN_STEPS.finish as readonly string[]).includes('federation'));
  // The site's agree test, held here too: every id the plan names has a step in run.mts's table.
  const run = readFileSync('scripts/estate-oneclick/run.mts', 'utf8');
  const table = run.slice(run.indexOf('const steps: Record<string, Step> = {'));
  for (const id of new Set([...buildStepIds('town'), ...buildStepIds('own')].filter((x) => x !== 'handover'))) {
    assert.ok(new RegExp(`^  ('${id}'|${id}): \\{$`, 'm').test(table), `the builder has a step ${id}`);
  }
});

test('a town without a federation block has not joined: the step is skipped; a malformed one stops the build', () => {
  assert.equal(parseFederationBlock(undefined), null);
  assert.equal(NOT_JOINED, 'the town has not joined the federation coin');
  const f = parseFederationBlock(fedBlock)!;
  assert.equal(f.coin.credits, fa(0x12));
  assert.equal(f.approvals, 'https://federation.example/approvals');
  assert.throws(() => parseFederationBlock({ coin: { ...fedBlock.coin, desk: '0x1' } }), /desk is not an address/);
  assert.throws(() => parseFederationBlock({ coin: { ...fedBlock.coin, commonsChainId: 'x' } }), /commonsChainId/);
  assert.throws(() => parseFederationBlock({ coin: { ...fedBlock.coin, commonsSubregistries: { 'Bad!': fa(1) } } }), /bad ending/);
});

test('by default the estate pays nothing: no amounts chosen (left as on chain), no rules', () => {
  assert.deepEqual(estateServicesChoice(undefined), { dailyCap: null, limit: null, rules: [] });
  assert.deepEqual(estateServicesChoice({ dailyCap: '50', limit: '2.5' }), { dailyCap: 50_000000n, limit: 2_500000n, rules: [] });
  assert.throws(() => estateServicesChoice({ dailyCap: 'lots' }), /dailyCap is not whole APrim/);
  assert.throws(() => estateServicesChoice({ rules: {} as never }), /rules is not a list/);
});

test('the Home\'s ESTATE_SERVICES_JSON: the town\'s coin, this treasury, the estate\'s name — parsed back by the Home\'s own parser', () => {
  const treasury = fa(0xabc);
  const { json, parsed } = estateServicesDocument({ chainId: 3432062, coin: parseFederationBlock(fedBlock)!.coin, estateName: 'Grace Chapel', treasury, dailyCap: 1000_000000n, rules: [] });
  const doc = JSON.parse(json);
  assert.equal(doc.federation.coin.chainId, 3432062);
  assert.equal(doc.federation.coin.commonsChainId, 3431798);
  assert.deepEqual(doc.credits, { estateName: 'Grace Chapel', treasury, dailyCap: '1000', rules: [] });
  assert.equal(doc.credits.estateId, undefined, 'the estate id defaults to the treasury\'s own padded address');
  assert.equal(parsed.credits!.estateId, `0x${'0'.repeat(61)}abc`);
  assert.equal(parsed.coin.commonsSubregistries.circle, fa(0x1a));
  const rules = [{ id: 'email-verified', badge: 'email-verified', limit: '100', kinds: ['naming'] }];
  assert.equal(estateServicesDocument({ chainId: 1, coin: fedBlock.coin, estateName: 'X', treasury, dailyCap: 0n, rules }).parsed.credits!.rules[0].id, 'email-verified');
  assert.throws(() => estateServicesDocument({ chainId: 1, coin: fedBlock.coin, estateName: 'X', treasury, dailyCap: 0n, rules: [{ id: 'x', badge: 'none', limit: '1', kinds: ['naming'] }] }), /badge/);
});

test('the payment gate key is minted once, kept beside the naming gate, and goes to the Home as a sensitive setting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'estate-pay-gate-'));
  try {
    const file = join(dir, '.estate-test.local');
    const naming = ensureNamingGate(file);
    const pay = ensurePaymentGate(file);
    assert.deepEqual(ensurePaymentGate(file), pay);
    assert.deepEqual(ensureNamingGate(file), naming);
    assert.notEqual(pay.address, naming.address);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const env = homeFederationEnv({ paymentGateKey: pay.key, servicesJson: '{"federation":{}}' });
    assert.deepEqual(Object.keys(env.sensitive), ['ESTATE_PAYMENT_GATE_PRIVATE_KEY']);
    // A vault gate: no key at all, only the services document.
    const vault = homeFederationEnv({ servicesJson: '{}' });
    assert.deepEqual(vault.sensitive, {});
    assert.deepEqual(Object.keys(vault.plain), ['ESTATE_SERVICES_JSON']);
    assert.deepEqual(Object.keys(env.plain), ['ESTATE_SERVICES_JSON']);
    assert.throws(() => homeFederationEnv({ paymentGateKey: 'x', servicesJson: '{}' }), /malformed/);
  } finally { rmSync(dir, { recursive: true }); }
});

test('the step\'s check: the Home publishes naming gate, payment gate, treasury and name, or the step fails', () => {
  const want = { gate: fa(1), namingGate: fa(2), treasury: fa(3), estateName: 'Grace Chapel' };
  assert.deepEqual(publishedFindings({ enabled: true, ...want, gate: fa(1).toUpperCase().replace('0X', '0x') }, want), []);
  assert.match(publishedFindings({ enabled: false }, want).join(), /does not publish/);
  assert.match(publishedFindings({ enabled: true, ...want, namingGate: null }, want).join(), /namingGate is null/);
  assert.match(publishedFindings({ enabled: true, ...want, treasury: fa(9) }, want).join(), /treasury is/);
});

import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { approvedWorkers } from './worker-grant.mts';
import type { TownProfile } from './town.mts';

test('only signed, current and separate AKCS callers for the exact town request can be installed', () => {
  const req = { id: 'demotest', requestId: 'req_demo123' };
  const town = { town: 'town', chain: { id: 31337 }, kms: { issuer: 'operator', audience: 'workers', kid: 'issuer-1' } } as TownProfile;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const issuerSpki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const now = 1_800_000_000;
  function token(role: string, changes = {}) {
    const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
    const data = encode({ kid: town.kms.kid, alg: 'EdDSA' }) + '.' + encode({
      iss: town.kms.issuer, aud: town.kms.audience, sub: req.id + '-' + role, iat: now, nbf: now - 5,
      exp: now + 86400, jti: randomUUID(), ...changes,
    });
    return data + '.' + sign(null, Buffer.from(data), privateKey).toString('base64url');
  }
  const issued = { estate: req.id, requestId: req.requestId, town: town.town, chainId: town.chain.id,
    relayKeyId: randomUUID(), interactionsKeyId: randomUUID(), vaultToken: token('vault'), runtimeToken: token('runtime') };
  const record = (fields = {}) => {
    const grant = JSON.stringify({ ...issued, ...fields });
    return { grant, issuerSpki, sha256: createHash('sha256').update(grant).digest('hex') };
  };
  const valid = record();
  assert.equal(approvedWorkers(req, town, valid, now).ids.relay, issued.relayKeyId);
  const reject = (fields: object) => assert.throws(() => approvedWorkers(req, town, fields, now),
    { message: 'Missing or invalid operator grant for this estate request' });
  reject({});
  reject({ ...valid, sha256: '0'.repeat(64) });
  reject({ ...valid, issuerSpki: 'invalid' });
  const homeKeyId = randomUUID();
  const homeToken = token('home');
  const home = approvedWorkers(req, town, record({ homeKeyId, homeToken }), now).home;
  assert.deepEqual(home, { keyId: homeKeyId, token: homeToken });
  const jti = randomUUID();
  for (const fields of [
    { homeKeyId }, { homeToken }, { homeKeyId, homeToken: issued.runtimeToken },
    { homeKeyId: issued.interactionsKeyId.toUpperCase(), homeToken },
    { homeKeyId: issued.relayKeyId, homeToken }, { homeKeyId, homeToken: token('home', { exp: now }) },
    { homeKeyId, homeToken: token('home', { jti }), vaultToken: token('vault', { jti }) },
  ]) reject(record(fields));
  for (const fields of [
    { estate: 'different' }, { town: 'elsewhere' }, { requestId: 'unapproved' }, { chainId: 42 },
    { relayKeyId: issued.interactionsKeyId }, { runtimeToken: issued.vaultToken },
    { runtimeToken: issued.runtimeToken + 'a' }, { extra: 'unreviewed' },
  ]) reject(record(fields));
  for (const changes of [{ exp: now - 1 }, { exp: now + 31536000 }, { exp: now + 1800 },
    { aud: 'elsewhere' }, { iss: 'other' }, { sub: 'other-vault' }, { nbf: now + 200 }, { iat: null }]) {
    reject(record({ vaultToken: token('vault', changes) }));
  }
});

import { deployHomeRevision, homeSource } from './home-deployment.mts';

const build = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'example/home', GITHUB_REF: 'refs/heads/master', GITHUB_SHA: 'a'.repeat(40) };
const gitSource = homeSource('example/home', false, build);
test('Home source is the master push checked by the workflow, including on resume', () => {
  assert.deepEqual(gitSource, { type: 'github', org: 'example', repo: 'home', ref: 'master', sha: build.GITHUB_SHA });
  for (const override of [{ GITHUB_SHA: '' }, { GITHUB_REPOSITORY: 'other/home' }, { GITHUB_REF: 'refs/heads/dev' }, { AP_HOME_REF: 'dev' }]) {
    assert.throws(() => homeSource('example/home', false, { ...build, ...override }));
  }
  assert.equal(homeSource('example/home', true, {}).sha, '1'.repeat(40));
});

function exerciseDeployment(status: object, start = 201, read = 200) {
  const id = 'dpl_test';
  return deployHomeRevision(async (path, init) => {
    if (init?.method === 'POST') {
      assert.equal(path, '/v13/deployments');
      assert.deepEqual(JSON.parse(String(init.body)), { name: 'home', project: 'prj_1', target: 'production', gitSource });
      return { status: start, json: async () => ({ id }) };
    }
    assert.equal(path, '/v13/deployments/' + id);
    return { status: read, json: async () => ({ id, readyState: 'READY', ...status }) };
  }, 'home', 'prj_1', gitSource);
}

test('the same deployment must confirm the exact revision, including on a demo rebuild', async () => {
  await exerciseDeployment({ gitSource });
  await exerciseDeployment({ meta: { githubCommitSha: gitSource.sha } });
  for (const status of [{}, { id: 'dpl_other', gitSource }, { gitSource: { ...gitSource, sha: 'b'.repeat(40) } },
    { gitSource: { ...gitSource, repo: 'other' } }, { gitSource, meta: { githubCommitSha: 'b'.repeat(40) } },
    { readyState: 'ERROR' }, { readyState: 'CANCELED' }]) {
    await assert.rejects(exerciseDeployment(status), /build|revision|ID/);
  }
  await assert.rejects(exerciseDeployment({ gitSource }, 403), /request failed/);
  await assert.rejects(exerciseDeployment({ gitSource }, 201, 500), /Cannot confirm/);
});
