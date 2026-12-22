// Negative twin for audit 2026-12-02 H-6 (rule 7) in the runtime: the only D1 audit sink swallowed every failure, so a
// fail-hard composition over it resolved when nothing was stored. The required form rejects.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildEvent, composeFailHardSinks, isRequiredAuditSink } from '@agenticprimitives/audit';
import { createRequiredD1AuditSink, createD1AuditSink } from '../src/audit-d1.js';

import { buildAuditSink, budgetedDelegationToken } from '../src/index.js';
import { realChainEnv, sqliteD1 } from './helpers/audit-store.js';

const db = (run: () => Promise<unknown>) => ({ prepare: () => ({ bind: () => ({ run }) }) }) as unknown as D1Database;
const event = { id: 'e1', timestamp: '2026-12-02T00:00:00Z', action: 'interactions.messaging.send', outcome: 'success' } as never;

describe('a required audit sink rejects when nothing was stored (audit H-6)', () => {
  it('a failed insert, or one that stored no row, rejects through a fail-hard composition', async () => {
    await expect(composeFailHardSinks(createRequiredD1AuditSink(db(async () => { throw new Error('D1 down'); }))).write(event)).rejects.toThrow();
    await expect(composeFailHardSinks(createRequiredD1AuditSink(db(async () => ({ success: true, meta: { changes: 0 } })))).write(event)).rejects.toThrow(/not stored/);
    await expect(composeFailHardSinks(createRequiredD1AuditSink(db(async () => ({ success: true, meta: { changes: 1 } })))).write(event)).resolves.toEqual({ stored: true });
  });
  it('NEGATIVE TWIN (pin bump): the best-effort form is refused as the only sink of a fail-hard composition; the required one is accepted', () => {
    expect(() => composeFailHardSinks(createD1AuditSink(db(async () => ({ success: true, meta: { changes: 1 } }))))).toThrow(TypeError);
    expect(isRequiredAuditSink(createRequiredD1AuditSink(db(async () => ({}))))).toBe(true);
  });
  it('the best-effort form never rejects (it is telemetry, and says so)', async () => {
    await expect(createD1AuditSink(db(async () => { throw new Error('D1 down'); })).write(event)).resolves.toBeUndefined();
  });
});

const authority = (action: string) => buildEvent({ action, outcome: 'success' });
const acknowledged = { success: true, meta: { changes: 1 } };
describe('the runtime requires durable signing and delegation events (ARCH-H5)', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { meta: { changes: 1 } },
    { success: false, meta: { changes: 1 } },
    { success: 'true', meta: { changes: 1 } },
    { success: true, meta: { changes: 2 } },
    { success: true },
  ])('requires an explicit success and exactly one changed row for D1 (%j)', async result => {
    await expect(createRequiredD1AuditSink(db(async () => result)).write(event)).rejects.toThrow(/not stored/);
  });

  it.each([
    'key-custody.sign', 'key-custody.relay.sign', 'credential.issuance-evidence.mint', 'delegation.mint', 'delegation.revoke',
    'delegation.verify.accept', 'mcp-runtime.service-mac.issue', 'mcp-runtime.service-mac.accept',
    'mcp-runtime.with-delegation.accept', 'mcp-runtime.verify-resource.accept',
    'mcp-runtime.invocation-proof.accept', 'key_release.approved', 'read',
  ])('refuses %s with no store or no acknowledgement, even with waitUntil', async action => {
    const waitUntil = vi.fn();
    const signal = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const env of [{}, { DB: db(async () => ({ meta: { changes: 1 } })) }]) {
      const sink = buildAuditSink(env as never, { deferVia: { waitUntil } });
      await expect(sink.write(authority(action))).rejects.toThrow('required runtime audit');
    }
    expect(signal).toHaveBeenCalledTimes(2);
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('awaits a pending insert while ordinary telemetry can be deferred', async () => {
    let acknowledge!: () => void;
    const pending = new Promise(resolve => { acknowledge = () => resolve(acknowledged); });
    const waitUntil = vi.fn();
    const sink = buildAuditSink({ DB: db(async () => pending) } as never, { deferVia: { waitUntil } });
    let settled = false;
    const stored = sink.write(authority('delegation.mint')).then(value => { settled = true; return value; });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(waitUntil).not.toHaveBeenCalled();
    await sink.write(authority('harness.run.completed'));
    expect(waitUntil).toHaveBeenCalledOnce();
    acknowledge();
    expect(await stored).toEqual({ stored: true });
    await waitUntil.mock.calls[0]![0];
  });

  it('uses the real chained store on estates and never retries through a standalone DB', async () => {
    const { d, env, actions } = await realChainEnv();
    const fallback = vi.fn(async () => acknowledged);
    const local = db(fallback);
    const sink = buildAuditSink({ ...env, DB: local } as never);
    await expect(sink.write(authority('key-custody.sign'))).resolves.toEqual({ stored: true });
    expect(actions()).toEqual(['key-custody.sign']);
    d.down = true;
    await expect(sink.write(authority('delegation.mint'))).rejects.toThrow('required runtime audit');
    for (const partial of [{ OPS: env.OPS }, { AUDIT_CHAIN: env.AUDIT_CHAIN }]) {
      await expect(buildAuditSink({ ...partial, DB: local } as never).write(authority('delegation.mint')))
        .rejects.toThrow('required runtime audit');
    }
    expect(fallback).not.toHaveBeenCalled();
  });

  it.each([{ ok: true }, { ok: true, stored: false }, { ok: true, stored: 1 }])(
    'rejects a successful chain response without an explicit storage acknowledgement (%j)', async out => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { d, env } = await realChainEnv();
      try {
        const sink = buildAuditSink({
          ...env,
          AUDIT_CHAIN: { idFromName: () => 'test', get: () => ({ fetch: async () => Response.json(out) }) },
        } as never);
        await expect(sink.write(authority('key-custody.sign'))).rejects.toThrow('required runtime audit');
      } finally { d.sqlite.close(); }
    },
  );

  it('refuses an unacknowledged chain insert without advancing the chain', async () => {
    const d = sqliteD1();
    const prepare = d.db.prepare.bind(d.db);
    let simulateMissingAck = true;
    d.db.prepare = ((sql: string) => {
      if (simulateMissingAck && /^\s*INSERT INTO audit_events/i.test(sql)) {
        return { bind: () => ({ run: async () => ({ meta: { changes: 1 } }) }) };
      }
      return prepare(sql);
    }) as typeof d.db.prepare;
    const { env, rows } = await realChainEnv(d);
    const sink = buildAuditSink(env as never);
    await expect(sink.write(authority('delegation.mint'))).rejects.toThrow('required runtime audit');
    expect(rows()).toHaveLength(0);
    simulateMissingAck = false;
    await expect(sink.write(authority('delegation.mint'))).resolves.toEqual({ stored: true });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.chain_seq).toBe(0); // first entry follows the genesis head at -1
  });

  it('a failed audit prevents returning or caching a minted token until the store recovers', async () => {
    const { d, env, actions } = await realChainEnv();
    const signer = '0x1111111111111111111111111111111111111111' as const;
    let attempts = 0;
    const mint = () => budgetedDelegationToken({
      delegation: {
        delegator: '0x' + '22'.repeat(20), delegate: signer, authority: '0x' + 'ff'.repeat(32),
        caveats: [], signature: '0x03', salt: '76',
      } as never,
      signerAddress: signer, env: env as never, correlationId: 'test',
      signMessage: async () => { attempts++; return '0x03'; },
    });
    d.failInserts = true;
    await expect(mint()).rejects.toThrow('required runtime audit');
    d.failInserts = false;
    await expect(mint()).resolves.toBeTypeOf('string');
    expect(attempts).toBe(2);
    expect(actions()).toEqual(['delegation.mint']);
  });
});
