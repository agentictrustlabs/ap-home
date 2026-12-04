// LIVE GATE verify-aims-audit-store — AIMS M14 (a required audit store) and M15 (a chained, retained record), as the
// estate's runtime and vault report them on /health (aims-w2 H16). No session, no key: both routes are public.
//
//   [A2A_URL=<an estate's runtime>] npx tsx scripts/verify-aims-audit-store.mts
//
// Proves: the runtime's REQUIRED audit store is bound and hash-chained, the chain object answers with an anchored head
// and no anchor error, and both the runtime's and the vault's retention ran, did not fail and is not stale.
// Negative twin (run here, live): the same live runtime shape with an anchor error planted is refused by the same judge
// — so the pass is the judge reading this estate's answer, not a judge that passes anything.
import { resolve } from 'node:path';
import { judgeRuntimeAuditStore, judgeVaultAuditRetention } from './lib/aims-audit-health.mts';
import { estateForRuntime } from './lib/estate-hosts.mts';
import { A2A } from './fixture.mts';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const { d, runtime, vault } = estateForRuntime(ROOT, A2A);
const health = async (base: string) => {
  const r = await fetch(`${base}/health`, { headers: { accept: 'application/json' } });
  return (await r.json()) as Record<string, unknown>;
};
const [rt, vt] = await Promise.all([health(runtime), health(vault)]);
const r = judgeRuntimeAuditStore(rt.auditStore);
const v = judgeVaultAuditRetention(vt.auditRetention);
console.log(`${d.id}: runtime ${runtime} · vault ${vault}`);
const head = (rt.auditStore as { chain?: { head?: { seq?: number } } } | undefined)?.chain?.head;
console.log(`  M14/M15 runtime: ${r.ok ? `✓ required + chained, head seq ${head?.seq}` : r.failures.map((x) => `✗ ${x}`).join('\n  ')}`);
console.log(`  M15 vault:       ${v.ok ? '✓ retention ran, archive bound' : v.failures.map((x) => `✗ ${x}`).join('\n  ')}`);
// the twin, against the live shape
const planted = structuredClone(rt.auditStore) as { chain?: { anchorError?: unknown } };
if (planted?.chain) planted.chain.anchorError = { at: new Date().toISOString(), error: 'planted by the gate twin' };
const twin = judgeRuntimeAuditStore(planted);
console.log(`  twin (anchor error planted in the live shape): ${twin.ok ? '✗ PASSED — the judge does not bite' : '✓ refused'}`);
if (twin.ok || !r.ok || !v.ok) { console.error('✗ verify-aims-audit-store'); process.exit(1); }
console.log('✓ verify-aims-audit-store');
