import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareRecovery } from './prepare-oidc-recovery.mts';

const addr = (n: number) => '0x' + String(n).repeat(40);
const factory = addr(1), account = addr(2);
const scope = { chainId: 31337, factory };
const entry = { digest: 'a'.repeat(64), account, original:addr(3), replacement:addr(4), rotation:0, epoch:'1' };
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const baseline = Buffer.from(JSON.stringify({ ...scope, version:1, kind:'baseline', estate:'synthetic',
  capturedAt:'2026-01-01T00:00:00.000Z', bindings:[['oidc-sa:31337:' + factory + ':' + entry.digest, account]] }));
const approved = (entries = [entry]) => Buffer.from(JSON.stringify({ ...scope, version:1, generation:5,
  sessionsAfter: 1767225600, entries }));
const pins = { ...scope, estate:'synthetic', generation:5, count:1, baselineSha256:sha(baseline), approvalSha256:sha(approved()) };

test('refuses wrong pins, another account, duplicate rows and unknown subjects', () => {
  for (const patch of [{ count:0 }, { count:2 }, { generation:4 }, { approvalSha256:'0'.repeat(64) },
    { baselineSha256:'0'.repeat(64) }, { factory:addr(8) }]) {
    assert.throws(() => prepareRecovery({ ...pins, ...patch }, baseline, approved()));
  }
  for (const entries of [[entry,entry], [{ ...entry, account:addr(6) }], [{ ...entry, digest:'b'.repeat(64) }]]) {
    const doc = approved(entries);
    assert.throws(() => prepareRecovery({ ...pins, approvalSha256:sha(doc) }, baseline, doc));
  }
});

test('writes a private unsigned self-call batch once and reports no identifiers', t => {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-example-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = join(dir,'baseline.json'), file = join(dir,'approval.json');
  writeFileSync(original, baseline, {mode:0o600});
  writeFileSync(file, approved(), {mode:0o600});
  const run = () => spawnSync(process.execPath, ['--import','tsx',fileURLToPath(new URL('./prepare-oidc-recovery.mts',import.meta.url)),
    'synthetic','31337',factory,'5','1',pins.baselineSha256,pins.approvalSha256,original,file], { encoding:'utf8', env:{} });
  const result = run();
  assert.equal(result.status,0);
  for (const marker of [account, factory, entry.digest, dir, entry.original, entry.replacement]) assert(!(result.stdout+result.stderr).includes(marker));
  const path = join(dir,'unsigned-recovery.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const prepared = JSON.parse(readFileSync(path,'utf8'));
  assert.equal(prepared.proposals[0].calls.length,3);
  for (const call of prepared.proposals[0].calls) {
    assert.equal(call.to,account);
    assert.equal(call.value,'0');
  }
  assert.equal(run().status,1);
});
