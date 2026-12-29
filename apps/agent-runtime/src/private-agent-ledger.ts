// Spec 470. One private writer per estate. Only commitments and ephemeral
// session/replay rows here. The plan and delegation bytes live in the vault.
import type { Hex } from 'viem';
import type { MembershipSql } from './organization-member-sql.js';

export function privateAgentLedger(db: MembershipSql, now: () => number, configuration: Hex) {
  const run = (sql: string, ...args: Array<string | number>) => db.exec(sql, ...args);
  // Changing issuer, audience, chain or factory must not make a returning
  // subject look new. Migration requires an explicit reconciliation.
  db.transaction(() => {
    run('CREATE TABLE IF NOT EXISTS private_agent_config (id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL)');
    run('INSERT OR IGNORE INTO private_agent_config VALUES (1,?)', configuration);
    if (run('SELECT digest FROM private_agent_config WHERE id=1')[0]?.digest !== configuration)
      throw Error('private_agent_configuration_changed');
  });
  run('CREATE TABLE IF NOT EXISTS private_agent_pins (subject TEXT PRIMARY KEY, account TEXT UNIQUE NOT NULL, plan TEXT NOT NULL, frozen INTEGER NOT NULL DEFAULT 0)');
  run('CREATE TABLE IF NOT EXISTS private_agent_sessions (id TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL)');
  run('CREATE TABLE IF NOT EXISTS private_agent_uses (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
  run('CREATE TABLE IF NOT EXISTS private_agent_grants (id TEXT PRIMARY KEY, account TEXT NOT NULL, recipient TEXT NOT NULL, expires INTEGER NOT NULL, withdrawn INTEGER NOT NULL DEFAULT 0)');
  run('CREATE INDEX IF NOT EXISTS private_agent_active ON private_agent_grants(account,withdrawn,expires)');
  run('CREATE INDEX IF NOT EXISTS private_agent_ttl ON private_agent_sessions(expires)');
  run('CREATE INDEX IF NOT EXISTS private_agent_replay_ttl ON private_agent_uses(expires)');
  const pin = (account: Hex) => run('SELECT subject,plan,frozen FROM private_agent_pins WHERE account=?', account)[0];
  const same = (account: Hex, plan: Hex) => {
    const p = pin(account);
    return p?.frozen === 0 && p.plan === plan;
  };
  const session = (id: Hex, account: Hex, plan: Hex) => same(account, plan) &&
    run('SELECT id FROM private_agent_sessions WHERE id=? AND account=? AND expires>?', id, account, now()).length === 1;
  const grants = (account: Hex) => run(
    'SELECT id,recipient,expires FROM private_agent_grants WHERE account=? AND withdrawn=0 AND expires>? ORDER BY expires DESC LIMIT 32', account, now());
  const active = (id: Hex, account: Hex, recipient: Hex) => run(
    'SELECT id FROM private_agent_grants WHERE id=? AND account=? AND recipient=? AND withdrawn=0 AND expires>?',
    id, account, recipient, now()).length === 1;
  return {
    pin, same, session, grants, active,
    expiry(id: Hex) {
      return Number(run('SELECT expires FROM private_agent_sessions WHERE id=?', id)[0]?.expires);
    },
    consume(id: Hex, actor: Hex, plan: Hex, owner: Hex, ownerPlan: Hex, grant: Hex) {
      return db.transaction(() => session(id, actor, plan) && same(owner, ownerPlan) && active(grant, owner, actor) &&
        run('UPDATE private_agent_grants SET withdrawn=1 WHERE id=? AND withdrawn=0 RETURNING id', grant).length === 1);
    },
    take(id: Hex) {
      return db.transaction(() => {
        const t = now();
        run('DELETE FROM private_agent_uses WHERE expires<=?', t);
        run('DELETE FROM private_agent_sessions WHERE expires<=?', t);
        if (run('SELECT id FROM private_agent_uses WHERE id=?', id).length) return false;
        run('INSERT INTO private_agent_uses VALUES (?,?)', id, t + 1800);
        return true;
      });
    },
    enroll(subject: Hex, account: Hex, plan: Hex, id: Hex, expires: number) {
      return db.transaction(() => {
        const rows = run('SELECT * FROM private_agent_pins WHERE subject=? OR account=?', subject, account);
        if (expires <= now() || rows.length > 1) return false;
        if (!rows.length) run('INSERT INTO private_agent_pins(subject,account,plan) VALUES (?,?,?)', subject, account, plan);
        else if (rows[0]!.subject !== subject || !same(account, plan)) return false;
        run('INSERT INTO private_agent_sessions VALUES (?,?,?)', id, account, expires);
        return true;
      });
    },
    issue(id: Hex, account: Hex, plan: Hex, grant: Hex, recipient: Hex, expires: number) {
      return db.transaction(() => {
        const existing = grants(account);
        if (expires <= now() || !session(id, account, plan) || existing.length >= 32 ||
            existing.some(r => r.recipient === recipient) || pin(recipient)?.frozen !== 0) return false;
        run('INSERT INTO private_agent_grants(id,account,recipient,expires) VALUES (?,?,?,?)', grant, account, recipient, expires);
        return true;
      });
    },
    withdraw(grant: Hex, account: Hex) {
      return run('UPDATE private_agent_grants SET withdrawn=1 WHERE id=? AND account=? RETURNING id', grant, account).length === 1;
    },
    logout(id: Hex) { run('DELETE FROM private_agent_sessions WHERE id=?', id); },
    // Accessible only through separately authenticated protective maintenance.
    freeze(account: Hex) {
      db.transaction(() => {
        run('UPDATE private_agent_pins SET frozen=1 WHERE account=?', account);
        run('UPDATE private_agent_grants SET withdrawn=1 WHERE account=? OR recipient=?', account, account);
        run('DELETE FROM private_agent_sessions WHERE account=?', account);
      });
    },
  };
}
