import { describe, expect, it } from 'vitest';
import { sqliteD1 } from './helpers/audit-store.js';
import { reserveDeploy } from '../src/sponsorship-limits.js';

const now = new Date('2026-12-19T02:30:00Z');
const ip = '192.0.2.1';
const who = { person: 'person-one', credential: 'wallet-test' };

describe('durable deployment sponsorship reservations', () => {
  it('enforces one estate cap across worker instances before signing and a separate submission cap', async () => {
    const { db } = sqliteD1();
    const take = (source: string, phase: 'build' | 'submit') =>
      reserveDeploy({ OPS: db, SIGNUP_DEPLOY_DAILY_QUOTA:'1' }, 'sign-up', source, phase, now);
    const responses = await Promise.all([take(ip,'build'),take('192.0.2.2','build')]);
    expect(responses.filter(r=>r===null)).toHaveLength(1);
    expect(responses.filter(r=>r?.status===429)).toHaveLength(1);
    expect(await take(ip,'submit')).toBeNull();
    expect((await take(ip,'submit'))?.status).toBe(429);
  });
  it('limits a source across isolates while preserving other users and later hours', async () => {
    const { db, sqlite } = sqliteD1();
    for (let i=0;i<10;i++) expect(await reserveDeploy({ OPS:db },'sign-up',ip,'build',now)).toBeNull();
    expect((await reserveDeploy({ OPS:db },'sign-up',ip,'build',now))?.status).toBe(429);
    expect(await reserveDeploy({ OPS:db },'sign-up','192.0.2.2','build',now)).toBeNull();
    expect(await reserveDeploy({ OPS:db },'sign-up',ip,'build',new Date(+now+3600000))).toBeNull();
    expect(JSON.stringify(sqlite.prepare('SELECT * FROM deployment_reservations').all())).not.toContain(ip);
  });
  it('counts a verified credential once across its accounts and expires old rows', async () => {
    const { db, sqlite } = sqliteD1();
    const env = { OPS: db, SESSION_DEPLOY_DAILY_CAP: '1' };
    expect(await reserveDeploy(env,who,undefined,'build',now)).toBeNull();
    const other = { ...who, person:'person-two' };
    expect((await reserveDeploy(env,other,ip,'build',now))?.status).toBe(429);
    expect(await reserveDeploy(env,{...other,credential:'wallet-b'},ip,'build',now)).toBeNull();
    expect(await reserveDeploy(env,other,undefined,'build',new Date(+now+2*86400000))).toBeNull();
    const rows = sqlite.prepare('SELECT * FROM deployment_reservations').all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('wallet');
  });
  it('refuses missing counters, absent source, invalid caps, failed writes and missing acknowledgements', async () => {
    const d = sqliteD1();
    const take = (OPS?: D1Database, source?: string, limit?: string) =>
      reserveDeploy({ OPS, SIGNUP_DEPLOY_DAILY_QUOTA:limit },'sign-up',source,'submit',now);
    expect((await take(undefined,ip))?.status).toBe(503);
    expect((await take(d.db))?.status).toBe(503);
    for (const invalid of ['0','-2','0.5','unknown']) expect((await take(d.db,ip,invalid))?.status).toBe(503);
    d.failInserts = true;
    expect((await take(d.db,ip))?.status).toBe(503);
    const fake = { prepare:()=>({ run:async()=>({}) }) } as never;
    expect((await take(fake,ip))?.status).toBe(503);
  });
});
