import { expect, it, vi } from 'vitest';
import { callName, logCallTimes } from '@ap-home/shared/call-times';
import { timedDb } from '../src/timed-db';

it('names a trip without anything a person would mind, and gives the database its own statement', async () => {
  expect(callName('https://kms.example/v1/keys/person-1/sign')).toBe('kms.example/sign');
  expect(callName('https://kms.example/v1/keys/person-1')).toBe('kms.example');
  const said = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stmt = { bind: vi.fn(() => stmt), first: vi.fn(async () => ({ id: 1 })) };
  const db = { prepare: () => stmt, batch: vi.fn(async (l: unknown[]) => l) } as never;
  const batched = await logCallTimes('vault-call', '/tools/x', async () => {
    const t = timedDb(db);
    expect(await t.prepare('SELECT * FROM vault_objects WHERE owner = ?').bind('0xsecret').first()).toEqual({ id: 1 });
    return t.batch([t.prepare('INSERT OR IGNORE INTO token_usage (a) VALUES (?)').bind('n')]);
  });
  expect(batched[0]).toBe(stmt);
  const line = said.mock.calls[0]![0] as string;
  expect(JSON.parse(line).calls.map((c: unknown[]) => c[0])).toEqual(['db select vault_objects', 'batch[db insert token_usage]']);
  expect(line).not.toContain('0xsecret');
  said.mockRestore();
});
