// Associate live holder-session evidence with the credential policy actually shipped to Faithnet.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { declaredDemoHandles, fixtureAccount, runtime } from './lib/faithnet-demo-grant.mts';
import { runtimeSource } from './lib/faithnet-adapter-census.mts';
import type { CredentialLifetimeClassV1 } from '../apps/shared/src/credential-lifetimes.ts';

if (!process.argv[2]) throw new Error('expected the checkout of the deployed Faithnet runtime');
const checkout = resolve(process.argv[2]);
const [flag, commit, ...unexpected] = process.argv.slice(3);
if (flag && (flag !== '--release' || !/^[a-f0-9]{40}$/.test(commit ?? '') || unexpected.length)) {
  throw new Error('expected --release and the full deployed commit');
}
const revision = commit ?? runtimeSource;
const source = 'apps/shared/src/credential-lifetimes.ts';
const file = resolve(checkout, source);
assert.equal(readFileSync(file, 'utf8'), execFileSync('git', ['show', revision + ':' + source], { cwd: checkout, encoding: 'utf8' }));
const { CREDENTIAL_LIFETIMES: classes } = await import(pathToFileURL(file).href) as { CREDENTIAL_LIFETIMES: CredentialLifetimeClassV1[] };
const sessions = classes.find(row => row.id === 'home-session');
assert.ok(sessions && typeof sessions.maxSeconds === 'number');
const observed: number[] = [];
for (const handle of declaredDemoHandles) {
  const person = await fixtureAccount(handle);
  const { exp, iat } = JSON.parse(Buffer.from(person.token.split('.')[1], 'base64url').toString());
  assert.ok(Number.isSafeInteger(exp) && Number.isSafeInteger(iat) && exp > iat && exp - iat <= sessions.maxSeconds);
  assert.ok(iat <= Date.now()/1000 + 5 && exp > Date.now()/1000);
  const accepted = await fetch(runtime + '/workload-identities/me', { redirect: 'error', headers: { authorization: 'Bearer ' + person.token } });
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).agentId, 'eip155:34348:' + person.actor);
  observed.push(exp - iat);
}
const inventory = classes.map(({ id, maxSeconds, profileMaxSeconds, renewal, usedBy, mintedAt, overProfile }) =>
  ({ id, maxSeconds, profileMaxSeconds, renewal, usedBy, mintedAt, ...(overProfile ? { overProfile } : {}) }));
assert.equal(new Set(inventory.map(r => r.id)).size, inventory.length);
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), runtimeSource: revision, classCount: inventory.length,
  exceedsRecommendedDuration: inventory.filter(r => typeof r.maxSeconds === 'number' && typeof r.profileMaxSeconds === 'number' && r.maxSeconds > r.profileMaxSeconds).length,
  homeSessions: { subjects: observed.length, minimumIssuedSeconds: Math.min(...observed), maximumIssuedSeconds: Math.max(...observed), acceptedAtResource: observed.length },
  classes: inventory }, null, 2));
