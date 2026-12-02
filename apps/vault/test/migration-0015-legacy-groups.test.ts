// Migration 0015 retires every group grant written under the old keying (audit H-11, legacy grants).
//
// Before 0015 a group grant was stored as `group:<group_id>` with an id anyone chose, and the roster was keyed by id
// alone. After 0015 a group grant is `group:<owner>:<group_id>`. Both share the `group:` prefix, so an old id SHAPED like
// `<0x owner>:<id>` is byte-for-byte a new key, and would start matching the roster that owner keeps now — a grant
// nobody issued against that roster. The rule: 0015 retires (status 'revoked') every group grant that exists when it
// runs; an issuer re-issues with `subjectGroupOwner`. Direct grants are untouched.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { ledgerEntitlementResolver, writeOwnedGroupRoster } from '../src/entitlements.js';
import { d1Available } from './support/d1.js';

let DatabaseSync: (typeof import('node:sqlite'))['DatabaseSync'] | undefined;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* unavailable */ }

const ORG = '0x00000000000000000000000000000000000000a1';
const ALLIANCE = '0x00000000000000000000000000000000000000b2';
const MEMBER = '0x00000000000000000000000000000000000000c3';
const DIRECT = '0x00000000000000000000000000000000000000d4';
const AUD = 'urn:mcp:server:person';

function d1Upto(last: string) {
  const sqlite = new DatabaseSync!(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  const files = readdirSync(dir).filter((n) => n.endsWith('.sql')).sort();
  const apply = (pred: (f: string) => boolean) => { for (const f of files.filter(pred)) sqlite.exec(readFileSync(new URL(f, dir), 'utf8')); };
  const db = {
    prepare(sql: string) {
      let params: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) { params = args; return stmt; },
        async run() { const r = sqlite.prepare(sql).run(...(params as never[])); return { meta: { changes: Number(r.changes) } }; },
        async first<T>() { return (sqlite.prepare(sql).get(...(params as never[])) as T | undefined) ?? null; },
        async all<T>() { return { results: sqlite.prepare(sql).all(...(params as never[])) as T[] }; },
      };
      return stmt;
    },
  } as unknown as D1Database;
  apply((f) => f <= last);
  return { sqlite, db, rest: () => apply((f) => f > last) };
}

const cred = (subject: string, resource: string) => JSON.stringify({
  type: ['VerifiableCredential', 'AgenticEntitlementCredentialV1'], id: 'urn:ap:entitlement:x', issuer: ORG, validFrom: '2026-01-01T00:00:00Z',
  credentialSubject: { id: subject, principal: ORG, audience: AUD, resource, actions: ['read'] },
});

describe.skipIf(!d1Available)('migration 0015 retires legacy group grants (audit H-11)', () => {
  it('an old grant whose id is shaped like an owner-qualified key does not match the roster that owner keeps after 0015 (audit H-11)', async () => {
    const { sqlite, db, rest } = d1Upto('0014_entitlement_groups.sql');
    const legacyKey = `group:${ALLIANCE}:urn:coalition`; // written under 0014 as group id "<alliance>:urn:coalition"
    sqlite.prepare(`INSERT INTO entitlements_issued (id, principal, actor, resource, audience, credential, issued_by, valid_until, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'granted', ?)`)
      .run('urn:ap:entitlement:legacy', ORG, legacyKey, 'vault:uupg:attestation', AUD, cred(legacyKey, 'vault:uupg:attestation'), ORG, '2026-01-01T00:00:00Z');
    sqlite.prepare(`INSERT INTO entitlements_issued (id, principal, actor, resource, audience, credential, issued_by, valid_until, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'granted', ?)`)
      .run('urn:ap:entitlement:direct', ORG, DIRECT, 'vault:uupg:attestation', AUD, cred(DIRECT, 'vault:uupg:attestation'), ORG, '2026-01-01T00:00:00Z');
    rest();
    // After the migration the alliance keeps a roster under that id and enrols a member.
    await writeOwnedGroupRoster(db, ALLIANCE, 'urn:coalition', [MEMBER], 'set');
    const may = (actor: string) => ledgerEntitlementResolver({ DB: db }).resolve({ actor, principal: ORG, audience: AUD, resource: 'vault:uupg:attestation', action: 'read', classification: 'internal', at: new Date() } as never);
    expect((await may(MEMBER)).decision).toBe('deny');
    const legacy = sqlite.prepare(`SELECT status FROM entitlements_issued WHERE id = 'urn:ap:entitlement:legacy'`).get() as { status: string };
    expect(legacy.status).toBe('revoked');
    // A direct grant is not a group grant and survives.
    expect((await may(DIRECT)).decision).toBe('allow');
  });
});
