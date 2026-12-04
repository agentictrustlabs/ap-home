// LIVE GATE verify-aims-audit-posture — AIMS M16 (each audit event records the authority posture it rested on), read
// from the vault's public /health summary (counts and key names over the newest rows; never a value, never a row).
//
//   [A2A_URL=<an estate's runtime>] npx tsx scripts/verify-aims-audit-posture.mts
//
// Proves: every one of the vault's newest audit rows carries a posture, some rest on a chain observation, and the
// observation names its kind and block. Negative twin (live): the same live summary with one row's posture removed is
// refused by the same judge. Unit twins: scripts/aims-posture-health.test.mts.
// RED until the vault carrying M16 is deployed AND has written POSTURE_HEALTH_ROWS (50) rows since — older rows have none.
import { resolve } from 'node:path';
import { judgeVaultPosture } from './lib/aims-posture-health.mts';
import { estateForRuntime } from './lib/estate-hosts.mts';
import { A2A } from './fixture.mts';

const ROOT = resolve(new URL('..', import.meta.url).pathname);
const { d, vault } = estateForRuntime(ROOT, A2A);
const health = (await (await fetch(`${vault}/health`, { headers: { accept: 'application/json' } })).json()) as Record<string, unknown>;
const v = judgeVaultPosture(health.auditPosture);
console.log(`${d.id}: vault ${vault}`);
console.log(`  M16 vault: ${v.ok ? `✓ ${JSON.stringify(health.auditPosture)}` : v.failures.map((x) => `✗ ${x}`).join('\n  ')}`);
const planted = structuredClone(health.auditPosture) as { withPosture?: number } | undefined;
if (planted && typeof planted === 'object') planted.withPosture = Number(planted.withPosture ?? 0) - 1;
const twin = judgeVaultPosture(planted);
console.log(`  twin (one row's posture removed from the live summary): ${twin.ok ? '✗ PASSED — the judge does not bite' : '✓ refused'}`);
if (twin.ok || !v.ok) { console.error('✗ verify-aims-audit-posture'); process.exit(1); }
console.log('✓ verify-aims-audit-posture');
