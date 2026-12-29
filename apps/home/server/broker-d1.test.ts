import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { bumpRotation } from '../src/lib/kv-indexer';
import { d1Broker, type BrokerDB } from '../app/_lib/broker-d1';

function store() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../app/_lib/broker.sql', import.meta.url), 'utf8'));
  return {
    db,
    auth: d1Broker({
      prepare(sql: string) {
        const stmt = db.prepare(sql);
        let args: (string | number | null)[] = [];
        return {
          bind(...params: typeof args) { args = params; return this; },
          async first() { return stmt.get(...args) ?? null; },
          async all() { return { results: stmt.all(...args) }; },
          async run() { stmt.run(...args); },
        };
      },
      async batch(queries: { run(): Promise<void> }[]) {
        for (const q of queries) await q.run();
      },
    } as unknown as BrokerDB),
  };
}

it('spends a code exactly once and preserves raw bytes', async () => {
  const { auth } = store();
  await auth.put('once', '"012"');
  expect(await Promise.all([auth.take('once'), auth.take('once')])).toEqual(['"012"', null]);
  await auth.put('session', 'current', {expirationTtl: 600});
  expect(await auth.compareAndSet('session', 'old', null)).toBe(false);
  expect(await auth.compareAndSet('session', 'current', 'new')).toBe(true);
  expect(await auth.get('session')).toBe('new');
  expect(await auth.compareAndSet('session', 'new', null)).toBe(true);
});

it('does not renew the attempt window, resurrect expired records or regress sign-out time', async () => {
  const { db, auth } = store();
  expect(await auth.incr('tries', 10)).toBe(1);
  expect(await auth.incr('tries', 500)).toBe(2);
  expect(Number(db.prepare('SELECT expires-unixepoch() AS ttl FROM broker').get()?.ttl)).toBeLessThanOrEqual(10);
  await auth.put('time', '101', {onlyIfGreater: true, expirationTtl: 8});
  await auth.put('time', '99', {onlyIfGreater: true, expirationTtl: 8});
  expect(await auth.get('time')).toBe('101');
  db.exec('UPDATE broker SET expires=unixepoch()');
  expect(await auth.get('time')).toBeNull();
  expect(await auth.compareAndSet('time','101','103')).toBe(false);
  expect(await auth.take('time')).toBeNull();
  expect((await auth.list()).keys).toEqual([]);
  expect(await auth.incr('tries', 20)).toBe(1);
});

it('paginates a literal prefix', async () => {
  const { auth } = store();
  await auth.put('other', '1');
  for (let i=0; i<101; i++) await auth.put('a%_'+i, 'ok');
  const first = await auth.list({prefix:'a%_'});
  expect(first.keys).toHaveLength(100);
  expect(first.list_complete).toBe(false);
  const last = await auth.list({prefix:'a%_',cursor:first.cursor});
  expect(last.keys).toHaveLength(1);
  expect(last.list_complete).toBe(true);
});

it('reports only a live counter’s remaining wait without renewing it', async () => {
  const { db, auth } = store();
  expect(await auth.ttl('limit')).toBeNull();
  await auth.incr('limit', 86400);
  db.exec('UPDATE broker SET expires=unixepoch()+425');
  const first = await auth.ttl('limit');
  expect(first).toBeGreaterThan(420);
  expect(first).toBeLessThanOrEqual(425);
  await auth.incr('limit', 86400);
  expect(await auth.ttl('limit')).toBeLessThanOrEqual(first!);
  db.exec('UPDATE broker SET expires=unixepoch()');
  expect(await auth.ttl('limit')).toBeNull();
});

it('advances a custody generation once even when two requests race on the same old session', async () => {
  const { auth, db } = store();
  try {
    for (const current of [0, 1]) {
      const rotate = () => bumpRotation(auth, 'test', 'subject', current);
      const pair = await Promise.all([rotate(), rotate()]);
      expect(pair.filter(v => v !== null)).toEqual([current + 1]);
      expect(await rotate()).toBeNull();
    }
    expect(await auth.get('rotation:test#subject')).toBe('2');
  } finally { db.close(); }
});
