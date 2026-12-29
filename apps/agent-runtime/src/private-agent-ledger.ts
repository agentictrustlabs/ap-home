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
  // A session may have one pending review or one live profile grant. Keep
  // the signature in the encrypted vault. A signing race cannot reactivate
  // a withdrawn grant, even if the same person immediately prepares another.
  run('CREATE TABLE IF NOT EXISTS private_agent_profiles (session TEXT PRIMARY KEY, nonce TEXT NOT NULL, created INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, proof TEXT)');
  // Positive, single-use eligibility only for fresh custodian sign-ins.
  // Existing sessions have no entry, including ones withdrawn before rollout.
  run('CREATE TABLE IF NOT EXISTS private_agent_profile_open (session TEXT PRIMARY KEY)');
  // Holder credentials and request proofs are encrypted in Vault. This
  // ledger retains only one immutable reference and a per-session challenge.
  run('CREATE TABLE IF NOT EXISTS private_agent_members (account TEXT PRIMARY KEY, sealed TEXT NOT NULL)');
  run('CREATE TABLE IF NOT EXISTS private_agent_join (session TEXT PRIMARY KEY, nonce TEXT NOT NULL, created INTEGER NOT NULL, operation TEXT UNIQUE, authorization TEXT)');
  // Ask keeps only digests and time bounds. The selected note, assignment,
  // candidate text and original request stay out of session storage.
  run(`CREATE TABLE IF NOT EXISTS private_agent_ask (
    session TEXT NOT NULL, request TEXT NOT NULL, started INTEGER NOT NULL,
    assignment TEXT, proposal TEXT, deadline INTEGER, sealed TEXT, consumed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(session,request), UNIQUE(session,proposal))`);
  run('CREATE INDEX IF NOT EXISTS private_agent_active ON private_agent_grants(account,withdrawn,expires)');
  run('CREATE INDEX IF NOT EXISTS private_agent_ttl ON private_agent_sessions(expires)');
  run('CREATE INDEX IF NOT EXISTS private_agent_replay_ttl ON private_agent_uses(expires)');
  // Spec 471. One live permission per person and app. This row IS the withdrawal: no row, no access. If this store were
  // lost, every app would be refused until the person approves again.
  run(`CREATE TABLE IF NOT EXISTS private_agent_app_reviews (scope TEXT PRIMARY KEY, session TEXT NOT NULL,
    nonce TEXT NOT NULL, created INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0)`);
  run(`CREATE TABLE IF NOT EXISTS private_agent_apps (scope TEXT PRIMARY KEY, account TEXT NOT NULL, client TEXT NOT NULL,
    ref TEXT NOT NULL, app TEXT NOT NULL, plan TEXT NOT NULL, expires INTEGER NOT NULL,
    minute INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0)`);
  run('CREATE INDEX IF NOT EXISTS private_agent_apps_account ON private_agent_apps(account)');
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
    membership(account: Hex) {
      return run('SELECT sealed FROM private_agent_members WHERE account=?', account)[0]?.sealed;
    },
    challenge(id: Hex) {
      return run('SELECT nonce,created,operation,authorization FROM private_agent_join WHERE session=? AND created>?',
        id, now() - 300)[0];
    },
    prepareMember(id: Hex, account: Hex, pin: Hex, nonce: Hex, created: number) {
      return db.transaction(() => session(id, account, pin) && run(`INSERT INTO private_agent_join(session,nonce,created)
        VALUES (?,?,?) ON CONFLICT(session) DO UPDATE SET nonce=excluded.nonce,created=excluded.created,
        operation=NULL,authorization=NULL WHERE created<=? OR operation IS NULL RETURNING session`,
        id, nonce, created, now() - 300).length === 1);
    },
    claimMember(id: Hex, account: Hex, pin: Hex, nonce: Hex, operation: Hex) {
      return db.transaction(() => session(id, account, pin) &&
        run(`UPDATE private_agent_join SET operation=? WHERE session=? AND nonce=? AND operation IS NULL
          AND created<=? AND created>? RETURNING session`, operation, id, nonce, now(), now() - 300).length === 1);
    },
    proveMember(id: Hex, account: Hex, pin: Hex, operation: Hex, authorization: Hex) {
      return db.transaction(() => session(id, account, pin) && run(`UPDATE private_agent_join SET authorization=?
        WHERE session=? AND operation=? AND authorization IS NULL AND created>? RETURNING session`,
        authorization, id, operation, now() - 300).length === 1);
    },
    holdMember(id: Hex, account: Hex, pin: Hex, operation: Hex, sealed: Hex) {
      return db.transaction(() => {
        if (!session(id,account,pin)) return false;
        const result = run(`INSERT INTO private_agent_members(account,sealed) SELECT ?,? WHERE EXISTS
          (SELECT 1 FROM private_agent_join WHERE session=? AND operation=? AND authorization IS NOT NULL AND created>?)
          ON CONFLICT(account) DO NOTHING RETURNING account`, account, sealed, id, operation, now() - 300);
        return result.length === 1;
      });
    },
    // A begin or consume request is spent before any assignment or note read.
    // Failed attempts count too. Never roll back a request on an RPC failure.
    askRequest(id: Hex, account: Hex, plan: Hex, request: Hex) {
      return db.transaction(() => {
        const t = now();
        return session(id, account, plan) &&
          Number(run('SELECT count(*) AS total FROM private_agent_ask WHERE session=? AND started>?', id, t - 60)[0]?.total) < 12 &&
          run(`INSERT INTO private_agent_ask(session,request,started) VALUES (?,?,?)
            ON CONFLICT(session,request) DO NOTHING RETURNING request`, id, request, t).length === 1;
      });
    },
    readyAsk(id: Hex, account: Hex, plan: Hex, request: Hex, assignment: Hex) {
      return db.transaction(() => session(id, account, plan) &&
        run(`UPDATE private_agent_ask SET assignment=? WHERE session=? AND request=?
          AND assignment IS NULL AND started<=? AND started>? RETURNING request`,
          assignment, id, request, now(), now() - 300).length === 1);
    },
    reserveProposal(id: Hex, account: Hex, plan: Hex, request: Hex, proposal: Hex, deadline: number) {
      return db.transaction(() => session(id, account, plan) && deadline > now() && deadline <= now() + 300 &&
        run(`UPDATE private_agent_ask SET proposal=?,deadline=? WHERE session=? AND request=?
          AND assignment IS NOT NULL AND proposal IS NULL AND started<=? AND started>? RETURNING request`,
          proposal, deadline, id, request, now(), now() - 300).length === 1);
    },
    sealProposal(id: Hex, account: Hex, plan: Hex, request: Hex, proposal: Hex, sealed: Hex) {
      return db.transaction(() => session(id, account, plan) &&
        run(`UPDATE private_agent_ask SET sealed=? WHERE session=? AND request=? AND proposal=?
          AND sealed IS NULL AND deadline>? RETURNING request`, sealed, id, request, proposal, now()).length === 1);
    },
    // One reader may release the reviewed bytes. A lost or refused answer
    // cannot be retried as another approval, even under a fresh request ID.
    consumeProposal(id: Hex, account: Hex, plan: Hex, proposal: Hex) {
      return db.transaction(() => session(id, account, plan) ?
        run(`UPDATE private_agent_ask SET consumed=1 WHERE session=? AND proposal=? AND consumed=0
          AND sealed IS NOT NULL AND deadline>? RETURNING request,assignment,sealed,deadline`, id, proposal, now())[0]
        : undefined);
    },
    prepareApp(id: Hex, account: Hex, plan: Hex, scope: Hex, nonce: Hex, created: number) {
      return db.transaction(() => {
        if (!session(id, account, plan)) return false;
        run('DELETE FROM private_agent_app_reviews WHERE created<=?', now() - 120);
        run('INSERT OR REPLACE INTO private_agent_app_reviews(scope,session,nonce,created) VALUES (?,?,?,?)', scope, id, nonce, created);
        return true;
      });
    },
    // Spent once, whatever happens next. A second try needs a second review.
    claimApp(id: Hex, account: Hex, plan: Hex, scope: Hex, nonce: Hex) {
      return db.transaction(() => {
        if (!session(id, account, plan)) return null;
        const row = run(`UPDATE private_agent_app_reviews SET claimed=1 WHERE scope=? AND session=? AND nonce=? AND claimed=0
          AND created<=? AND created>? RETURNING created`, scope, id, nonce, now(), now() - 120)[0];
        return row ? Number(row.created) : null;
      });
    },
    // A withdrawal during signing removes the review, so a late approval cannot bring the access back.
    enableApp(id: Hex, account: Hex, plan: Hex, scope: Hex, nonce: Hex, client: string, ref: Hex, app: Hex, expires: number) {
      return db.transaction(() => {
        if (!session(id, account, plan) || expires <= now() ||
            !run('DELETE FROM private_agent_app_reviews WHERE scope=? AND session=? AND nonce=? AND claimed=1 RETURNING scope',
              scope, id, nonce).length) return false;
        run('INSERT OR REPLACE INTO private_agent_apps(scope,account,client,ref,app,plan,expires) VALUES (?,?,?,?,?,?,?)',
          scope, account, client, ref, app, plan, expires);
        return true;
      });
    },
    app(scope: Hex, account: Hex, ref: Hex, app: Hex) {
      const row = run('SELECT plan,expires FROM private_agent_apps WHERE scope=? AND account=? AND ref=? AND app=? AND expires>?',
        scope, account, ref, app, now())[0];
      return row && same(account, row.plan as Hex) ? { plan: row.plan as Hex, expires: Number(row.expires) } : null;
    },
    /** The permission this account already gave under this scope, while its enrollment stands. */
    givenApp(scope: Hex, account: Hex, app: Hex) {
      const row = run('SELECT ref,plan,expires FROM private_agent_apps WHERE scope=? AND account=? AND app=? AND expires>?',
        scope, account, app, now())[0];
      return row && same(account, row.plan as Hex) ? { ref: row.ref as Hex, expires: Number(row.expires) } : null;
    },
    useApp(scope: Hex, max: number) {
      const minute = Math.floor(now() / 60);
      return run(`UPDATE private_agent_apps SET used=CASE WHEN minute=? THEN used+1 ELSE 1 END, minute=?
        WHERE scope=? AND (minute<>? OR used<?) RETURNING scope`, minute, minute, scope, minute, max).length === 1;
    },
    apps(account: Hex) {
      return run('SELECT client,expires FROM private_agent_apps WHERE account=? AND expires>? ORDER BY client LIMIT 32', account, now());
    },
    withdrawApp(scope: Hex) {
      db.transaction(() => {
        run('DELETE FROM private_agent_app_reviews WHERE scope=?', scope);
        run('DELETE FROM private_agent_apps WHERE scope=?', scope);
      });
    },
    canOpenProfile(id: Hex) {
      return run('SELECT session FROM private_agent_profile_open WHERE session=?', id).length === 1;
    },
    prepareProfile(id: Hex, account: Hex, plan: Hex, nonce: Hex, created: number, automatic = false) {
      return db.transaction(() => {
        if (!session(id, account, plan) || created > now() || created <= now() - 60) return false;
        // A manual review also supersedes automatic access. Spend the marker
        // before signing and never restore it after a failed or abandoned run.
        const permitted = run('DELETE FROM private_agent_profile_open WHERE session=? RETURNING session', id).length === 1;
        if (automatic) return permitted && run(`INSERT INTO private_agent_profiles(session,nonce,created)
          VALUES (?,?,?) ON CONFLICT(session) DO NOTHING RETURNING session`, id, nonce, created).length === 1;
        return run(`INSERT INTO private_agent_profiles(session,nonce,created) VALUES (?,?,?)
          ON CONFLICT(session) DO UPDATE SET nonce=excluded.nonce,created=excluded.created,claimed=0
          WHERE proof IS NULL RETURNING session`, id, nonce, created).length === 1;
      });
    },
    claimProfile(id: Hex, account: Hex, plan: Hex, nonce: Hex) {
      return db.transaction(() => {
        if (!session(id, account, plan)) return null;
        const t = now();
        const row = run(`UPDATE private_agent_profiles SET claimed=1 WHERE session=? AND nonce=?
          AND claimed=0 AND proof IS NULL AND created<=? AND created>? RETURNING created`, id, nonce, t, t - 60)[0];
        return row ? Number(row.created) : null;
      });
    },
    pendingProfile(id: Hex, nonce: Hex) {
      return run(`SELECT session FROM private_agent_profiles WHERE session=? AND nonce=?
        AND claimed=1 AND proof IS NULL AND created>?`, id, nonce, now() - 60).length === 1;
    },
    enableProfile(id: Hex, account: Hex, plan: Hex, nonce: Hex, proof: Hex) {
      return db.transaction(() => session(id, account, plan) &&
        run(`UPDATE private_agent_profiles SET proof=? WHERE session=? AND nonce=? AND claimed=1
          AND proof IS NULL AND created>? RETURNING session`, proof, id, nonce, now() - 60).length === 1);
    },
    profile(id: Hex) {
      return run('SELECT proof FROM private_agent_profiles WHERE session=? AND proof IS NOT NULL', id)[0]?.proof;
    },
    disableProfile(id: Hex) {
      db.transaction(() => {
        run('DELETE FROM private_agent_profile_open WHERE session=?', id);
        run('DELETE FROM private_agent_profiles WHERE session=?', id);
      });
    },
    consume(id: Hex, actor: Hex, plan: Hex, owner: Hex, ownerPlan: Hex, grant: Hex) {
      return db.transaction(() => session(id, actor, plan) && same(owner, ownerPlan) && active(grant, owner, actor) &&
        run('UPDATE private_agent_grants SET withdrawn=1 WHERE id=? AND withdrawn=0 RETURNING id', grant).length === 1);
    },
    take(id: Hex) {
      return db.transaction(() => {
        const t = now();
        run('DELETE FROM private_agent_uses WHERE expires<=?', t);
        run('DELETE FROM private_agent_join WHERE session IN (SELECT id FROM private_agent_sessions WHERE expires<=?)', t);
        run('DELETE FROM private_agent_ask WHERE session IN (SELECT id FROM private_agent_sessions WHERE expires<=?)', t);
        run('DELETE FROM private_agent_profile_open WHERE session IN (SELECT id FROM private_agent_sessions WHERE expires<=?)', t);
        run('DELETE FROM private_agent_profiles WHERE session IN (SELECT id FROM private_agent_sessions WHERE expires<=?)', t);
        run('DELETE FROM private_agent_sessions WHERE expires<=?', t);
        if (run('SELECT id FROM private_agent_uses WHERE id=?', id).length) return false;
        run('INSERT INTO private_agent_uses VALUES (?,?)', id, t + 1800);
        return true;
      });
    },
    enroll(subject: Hex, account: Hex, plan: Hex, id: Hex, expires: number, allowProfileOpen: boolean) {
      return db.transaction(() => {
        const rows = run('SELECT * FROM private_agent_pins WHERE subject=? OR account=?', subject, account);
        if (expires <= now() || rows.length > 1) return false;
        if (!rows.length) run('INSERT INTO private_agent_pins(subject,account,plan) VALUES (?,?,?)', subject, account, plan);
        else if (rows[0]!.subject !== subject || !same(account, plan)) return false;
        run('INSERT INTO private_agent_sessions VALUES (?,?,?)', id, account, expires);
        if (allowProfileOpen) run('INSERT INTO private_agent_profile_open(session) VALUES (?)', id);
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
    logout(id: Hex) {
      db.transaction(() => {
        run('DELETE FROM private_agent_sessions WHERE id=?', id);
        run('DELETE FROM private_agent_join WHERE session=?', id);
        run('DELETE FROM private_agent_ask WHERE session=?', id);
        run('DELETE FROM private_agent_profile_open WHERE session=?', id);
        run('DELETE FROM private_agent_profiles WHERE session=?', id);
      });
    },
    // Accessible only through separately authenticated protective maintenance.
    freeze(account: Hex) {
      db.transaction(() => {
        run('UPDATE private_agent_pins SET frozen=1 WHERE account=?', account);
        run('UPDATE private_agent_grants SET withdrawn=1 WHERE account=? OR recipient=?', account, account);
        run('DELETE FROM private_agent_app_reviews WHERE session IN (SELECT id FROM private_agent_sessions WHERE account=?)', account);
        run('DELETE FROM private_agent_apps WHERE account=?', account);
        run('DELETE FROM private_agent_join WHERE session IN (SELECT id FROM private_agent_sessions WHERE account=?)', account);
        run('DELETE FROM private_agent_ask WHERE session IN (SELECT id FROM private_agent_sessions WHERE account=?)', account);
        run('DELETE FROM private_agent_profile_open WHERE session IN (SELECT id FROM private_agent_sessions WHERE account=?)', account);
        run('DELETE FROM private_agent_profiles WHERE session IN (SELECT id FROM private_agent_sessions WHERE account=?)', account);
        run('DELETE FROM private_agent_sessions WHERE account=?', account);
      });
    },
  };
}
