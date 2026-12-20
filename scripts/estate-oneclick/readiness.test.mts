import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureNamingGate } from './naming-gate.mts';
import { stampEnvBlock } from './env-blocks.mts';
import { HOSTED_STEPS, OWN_STEPS } from './plan.mts';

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
