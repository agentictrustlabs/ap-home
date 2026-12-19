import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyEnrollment } from './verify-oidc-enrollment.mjs';

const scope = { estate:'synthetic', chainId:123, factory:'0x' + 'b'.repeat(40) };
const pair = digit => ['oidc-sa:123:' + scope.factory + ':' + digit.repeat(64), '0x' + digit.repeat(40)];
const inventory = (kind, bindings) => Buffer.from(JSON.stringify({ version:1, ...scope, kind,
  capturedAt:'2026-01-01T00:00:00.000Z', bindings }));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const existing = pair('1'), addition = pair('2'), other = pair('3');
const files = (before = [existing], current = before, delta = [addition], after = [...delta, ...before]) =>
  [inventory('baseline',before), inventory('current',current), inventory('approved',delta), inventory('rederived',after)];
function verify(input, override = {}) {
  return verifyEnrollment({ ...scope, count:1, added:1, sha256:digest(input[0]), approvalSha256:digest(input[2]),
    ...override }, ...input);
}

test('accepts only the approved add-only delta, including an explicitly empty new estate', () => {
  assert.equal(verify(files()).total, 2);
  assert.equal(verify(files([]), { count:0, newEstate:true }).total, 1);
  assert.throws(() => verify(files([]), { count:0 }));
  assert.throws(() => verify(files(), { newEstate:true }));
});

test('refuses map loss, replacements, account reuse, unapproved extras and either changed pin', () => {
  for (const input of [files([existing],[]), files([existing],[other]), files([existing],[existing],[existing]),
    files([existing],[existing],[[addition[0],existing[1]]]), files([existing],[existing],[addition],[addition,other]),
    files([existing],[existing],[addition],[existing,other]), files([existing],[existing],[addition],[existing,addition,other])]) {
    assert.throws(() => verify(input));
  }
  for (const change of [{ count:2 },{ added:0 },{ sha256:'0'.repeat(64) },{ approvalSha256:'0'.repeat(64) },
    { estate:'different' },{ chainId:321 }]) assert.throws(() => verify(files(), change));
});

test('the private-file CLI verifies synthetic inputs and reports no identities or file paths', t => {
  const dir = mkdtempSync(join(tmpdir(), 'enroll-check-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const data = files();
  const paths = data.map((bytes, i) => {
    const path = join(dir, String(i));
    writeFileSync(path, bytes, { mode:0o600 });
    return path;
  });
  for (const proof of [digest(data[2]), 'wrong']) {
    const call = spawnSync(process.execPath,[fileURLToPath(new URL('./verify-oidc-enrollment.mjs', import.meta.url)),
      scope.estate,'123',scope.factory,'1',digest(data[0]),'1',proof,...paths], { env:{},encoding:'utf8' });
    assert.equal(call.status, proof === 'wrong' ? 1 : 0);
    for (const marker of [dir,...existing,...addition]) assert(!(call.stdout + call.stderr).includes(marker));
  }
});
