// Spec 447 §3.5 / GC's upgrade rehearsal (2026-11-30): a positive signature verdict EXPIRES. A smart account's ERC-1271
// stops accepting a custodian's signature once that custodian is retired, so a verdict cached forever kept a delegation
// signed by a retired credential working at the vault indefinitely. Real SQL against node:sqlite.
import { describe, it, expect, beforeEach } from 'vitest';
import { hasSigVerdict, putSigVerdict, SIG_VERDICT_TTL_SECONDS } from '../src/db';
import { readFileSync } from 'node:fs';

let DatabaseSync: (typeof import('node:sqlite'))['DatabaseSync'] | undefined;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* unavailable → skip */ }

function makeD1(sqlite: InstanceType<NonNullable<typeof DatabaseSync>>): unknown {
  return {
    prepare(sql: string) {
      let params: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) { params = args; return stmt; },
        async run() { const r = sqlite.prepare(sql).run(...(params as never[])); return { meta: { changes: Number(r.changes) } }; },
        async first<T>() { return (sqlite.prepare(sql).get(...(params as never[])) as T | undefined) ?? null; },
      };
      return stmt;
    },
  };
}

describe.skipIf(!DatabaseSync)('delegation signature verdicts expire', () => {
  let sqlite: InstanceType<NonNullable<typeof DatabaseSync>>;
  let db: never;
  beforeEach(() => {
    sqlite = new DatabaseSync!(':memory:');
    sqlite.exec(readFileSync(new URL('../migrations/0012_delegation_sig_verdicts.sql', import.meta.url), 'utf8'));
    db = makeD1(sqlite) as never;
  });

  it('a fresh verdict is trusted', async () => {
    await putSigVerdict(db, 'k1', 34348);
    expect(await hasSigVerdict(db, 'k1')).toBe(true);
  });

  it('a verdict older than the TTL is not — the chain is asked again', async () => {
    await putSigVerdict(db, 'k2', 34348);
    sqlite.prepare("UPDATE delegation_sig_verdicts SET verified_at = datetime('now', ?) WHERE verdict_key = 'k2'").run(`-${SIG_VERDICT_TTL_SECONDS + 60} seconds`);
    expect(await hasSigVerdict(db, 'k2')).toBe(false);
  });

  it('re-verifying refreshes an expired verdict (no duplicate row)', async () => {
    await putSigVerdict(db, 'k3', 34348);
    sqlite.prepare("UPDATE delegation_sig_verdicts SET verified_at = datetime('now', '-1 day') WHERE verdict_key = 'k3'").run();
    await putSigVerdict(db, 'k3', 34348);
    expect(await hasSigVerdict(db, 'k3')).toBe(true);
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM delegation_sig_verdicts").get() as { n: number }).n).toBe(1);
  });

  it('an unknown key is never trusted', async () => {
    expect(await hasSigVerdict(db, 'nope')).toBe(false);
  });
});
