// aims-w2 H16 — the M14/M15 judge over the real /health shapes captured 2026-12-04. Run: pnpm exec tsx --test scripts/aims-audit-health.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { judgeRuntimeAuditStore, judgeVaultAuditRetention } from './lib/aims-audit-health.mts';

const load = (f: string) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const runtime = () => load('aims-runtime-audit-store.json').auditStore;
const vault = () => load('aims-vault-audit-retention.json').auditRetention;

test('the deployed shapes pass: faithnet runtime chain anchored, impact-agent vault archived and pruned', () => {
  assert.deepEqual(judgeRuntimeAuditStore(runtime()), { ok: true, failures: [] });
  assert.deepEqual(judgeVaultAuditRetention(vault()), { ok: true, failures: [] });
});

test('NEGATIVE TWIN: an anchor error, an unbound store, a missing head each fail the runtime', () => {
  const a = runtime(); a.chain.anchorError = { at: '2026-12-04T00:00:00Z', error: 'head ahead of table' };
  assert.equal(judgeRuntimeAuditStore(a).ok, false);
  const b = runtime(); b.store.bound = false; b.red = 'no audit store bound (OPS + AUDIT_CHAIN): every act is refused';
  assert.match(judgeRuntimeAuditStore(b).failures.join('\n'), /not bound/);
  const c = runtime(); delete c.chain.head;
  assert.match(judgeRuntimeAuditStore(c).failures.join('\n'), /no anchored chain head/);
  assert.equal(judgeRuntimeAuditStore(undefined).ok, false);
});

test('NEGATIVE TWIN: the real failed faithnet vault run (D1 overloaded) fails; stale and unbound fail', () => {
  const failed = judgeVaultAuditRetention(load('aims-vault-audit-retention-failed.json').auditRetention);
  assert.equal(failed.ok, false);
  assert.match(failed.failures.join('\n'), /overloaded/);
  const s = vault(); s.stale = true;
  assert.equal(judgeVaultAuditRetention(s).ok, false);
  const u = vault(); delete u.bucketBound;
  assert.equal(judgeVaultAuditRetention(u).ok, false);
});
