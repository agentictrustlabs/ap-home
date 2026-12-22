import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { authenticateMail, reserveMail, validMailFields } from '../src/outbound-mail-policy.js';
import { runAccess } from '../src/endeavor-authority-steps.js';
import { signBridgeCall } from '../../home/server/_lib/bridge-hmac.js';

const secret = 'synthetic-test-only';
const now = Date.UTC(2026, 11, 22, 12);
function database() {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    prepare(sql: string) {
      const stmt = sqlite.prepare(sql);
      const action = (...params: (string | number)[]) => ({ run: () => ({ success: true, meta: stmt.run(...params) }) });
      return { ...action(), bind: action };
    },
    batch: (statements: { run(): unknown }[]) => statements.map(s => s.run()),
  };
  return { sqlite, db: db as unknown as D1Database };
}
describe('estate mail', () => {
  it('requires a fresh signed Home envelope for the exact body and endpoint', async () => {
    const payload = { session: 'session', to: 'user@example.invalid', text: 'hi' };
    const seen = new Set<string>();
    const nonces = { has: async (n: string) => seen.has(n), record: async (n: string) => { seen.add(n); } };
    const check = (headers: HeadersInit, rawBody: string) => authenticateMail({ request: new Request('https://runtime.invalid/email/send', { headers }), rawBody, secret, nonces });
    const mail = await signBridgeCall({ payload, audience: 'email.send', secret });
    const other = await signBridgeCall({ payload, audience: 'other', secret });
    expect(await check({}, mail.body)).toBe(false);
    expect(await check(other.headers, other.body)).toBe(false);
    expect(await check(mail.headers, mail.body + ' ')).toBe(false);
    expect(await check(mail.headers, mail.body)).toBe(true);
    expect(await check(mail.headers, mail.body)).toBe(false);
  });
  it('rejects extra recipients and header injection, invalid shape and oversized content', () => {
    const valid = { text: 'example', to: 'user@example.invalid' };
    expect(validMailFields(valid)).toBe(true);
    for (const patch of [{ subject: 'x\ncc: y' }, { to: 'a@b.c,d@e.f' }, {session:''}, {as:'x'}, { text: 1 }, { html:'x'.repeat(50000) }])
      expect(validMailFields({ ...valid, ...patch })).toBe(false);
  });
  it('counts one use per nonce, separates sign-in capacity and refuses missing storage', async () => {
    const { db,sqlite } = database();
    const msg = { nonce: 'one', to: 'user@example.invalid', sender: 'alice' };
    expect(await reserveMail(undefined, secret, msg, now)).toBe(503);
    expect(await reserveMail(db, secret, msg, now)).toBe(200);
    expect(await reserveMail(db, secret, msg, now)).toBe(429);
    const send = (n: number) => reserveMail(db,secret,{...msg,nonce:String(n)},now);
    const result = await Promise.all(Array.from({length:20}, (_, i) => send(i)));
    expect(result.filter(n => n === 200)).toHaveLength(14);
    expect(await reserveMail(db,secret,{...msg,nonce:'system',sender:null},now)).toBe(200);
    expect(await reserveMail(db,secret,{...msg,nonce:'tomorrow'},now+86400000)).toBe(200);
    expect(JSON.stringify(sqlite.prepare('SELECT * FROM outbound_mail_v1').all())).not.toMatch(/alice|example\.invalid/);
    sqlite.close();
    expect(await send(42)).toBe(503);
  });
  it('enforces sender limits across recipients', async () => {
    const { db,sqlite } = database();
    for (let n = 0; n <= 20; n++) {
      const msg = { nonce: String(n), to: n+'@example.invalid', sender: 'alice' };
      expect(await reserveMail(db,secret,msg,now)).toBe(n < 20 ? 200 : 429);
    }
    sqlite.close();
  });
});

describe('open work items', () => {
  const asker = '0x1111111111111111111111111111111111111111' as const;
  const caller = '0x2222222222222222222222222222222222222222' as const;
  const row = { asker, supplied: [], openToStewards: true };
  it('requires standing for this principal on each request and excludes answered items', async () => {
    const check = vi.fn(async (who: string) => who === asker);
    const read = runAccess(caller, check);
    expect(await read(row)).toBe(true);
    expect(await read(row)).toBe(true);
    expect(check).toHaveBeenCalledTimes(1);
    expect(await read({...row, supplied:[{} as never]})).toBe(false);
    expect(await read({...row, asker:'0x3333333333333333333333333333333333333333'})).toBe(false);
    expect(await runAccess(caller, async () => false)(row)).toBe(false);
    expect(await runAccess(caller, async () => {throw Error('unavailable');})(row)).toBe(false);
    expect(await runAccess(asker, async () => false)(row)).toBe(true);
  });
});
