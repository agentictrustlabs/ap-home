// Ring 0 spec 472. The Library of a person whose account is not deployed, for one app they allowed.
//
// The records are the ORDINARY ones: `vault:content.catalog` and `vault:content.artifact.<id>`, under the person's plain
// address and their one key, sealed exactly as every deployed person's are. Deploying the account changes none of them.
//
// Only the permission differs. A deployed account's is a delegation the chain can revoke. This one is a row and a sealed
// record in this vault, tested in the SAME statement as the records: stopped, expired, unenrolled or already bound to an
// ordinary key, and the statement returns nothing. It never opens an index entry outside the app's folder.
import type { Hex } from 'viem';
import { recoverAddress } from 'viem';
import { openEnvelope, sealEnvelope, type DekWrapper } from '@agenticprimitives/vault';
import { APP_RECORDS_MAX, APP_REQUEST_SECONDS, APP_SAVES_PER_MINUTE, appAskDigest, appDocumentId, type AppAccessGrant,
  type AppLibraryReply, type AppLibraryRequest, type AppPermission } from '@ap-home/shared/app-access';
import { compactCatalog, expandCatalog } from './catalog-codec.js';
import type { ProfileEnv } from './person-profile-vault.js';
import type { VaultObjectRow } from './db.js';

type Row = Record<string, unknown>;
const CATALOG = 'vault:content.catalog', PAGED = 'vault:content.catalog.root', ARTIFACT = 'vault:content.artifact.';
const classification = 'internal';
/** One document's text, base64: 64 KB of it. */
const BYTES_MAX = 88_000;
const now = () => Math.floor(Date.now() / 1000);
const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
const base64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const list = (raw: unknown): Row[] => {
  const all = expandCatalog(raw);
  if (!Array.isArray(all) || all.some(e => !e || typeof e !== 'object')) throw Error('catalog_shape');
  return all as Row[];
};
const inside = (e: Row, folder: string) => {
  const f = e.folder;
  return typeof f === 'string' && (f === folder || f.startsWith(folder + '/')) && !f.split('/').some(p => !p || p === '.' || p === '..');
};
/** What an entry is worth to others: who may read it and what was released of it. An app changes none of that. */
const standing = (e: Row | undefined) => JSON.stringify([e?.grants ?? [], e?.releases ?? []]);

// `?` order: owner, client, ref, seconds now, pin owner, owner, owner.
const LIVE = `FROM app_permissions p WHERE p.owner_address=? AND p.client_id=? AND p.ref=? AND p.stopped_at IS NULL AND p.expires>?
  AND (SELECT COUNT(*) FROM vault_objects e WHERE e.owner_address=? AND e.resource IN ('private-agent:'||p.ref,'private-agent:'||p.enrollment)
    AND e.classification='secret.high' AND e.rev=0 AND e.deleted_at IS NULL)=2
  AND NOT EXISTS (SELECT 1 FROM vault_key_bindings b WHERE b.owner_address=?)
  AND NOT EXISTS (SELECT 1 FROM vault_key_revocations r WHERE r.owner_address=?)`;

export async function appLibrary(env: ProfileEnv, home: { iss: string; chainId: number }, pinOwner: string,
  wrapper: DekWrapper, { ask, command: cmd }: AppLibraryRequest): Promise<AppLibraryReply> {
  const { signature, ...terms } = ask, { owner } = ask, chain = env.PRIVATE_AGENT_ACCOUNT;
  if (!chain) return { refused: 'unavailable' };
  if (ask.iss !== home.iss || ask.chainId !== home.chainId || Math.abs(now() - ask.at) > APP_REQUEST_SECONDS) return { refused: 'not_allowed' };
  const key = (await recoverAddress({ hash: appAskDigest(terms), signature })).toLowerCase();
  const live = () => [owner, ask.client_id, ask.ref, now(), pinOwner, owner, owner];
  const ids = cmd.op === 'read' ? cmd.ids : [appDocumentId.parse(cmd.document.id)];
  const wanted = [CATALOG, PAGED, ...ids.map(id => ARTIFACT + id)];

  // The permission and the records, in one statement: no moment between them for a stop to land in.
  const [found, state] = await Promise.all([
    env.DB.prepare(`SELECT a.*, v.* FROM (SELECT p.app_key, p.folder, p.minute, p.saves ${LIVE}) a
      LEFT JOIN vault_objects v ON v.owner_address=? AND v.resource IN (${wanted.map(() => '?').join(',')})`)
      .bind(...live(), owner, ...wanted).all<{ app_key: string; folder: string; minute: number; saves: number } & Partial<VaultObjectRow>>(),
    chain.state(owner),
  ]);
  const [allowed] = found.results;
  if (!allowed || allowed.app_key !== key) return { refused: state === 'deployed' ? 'deployed' : 'not_allowed' };
  if (state !== 'undeployed') return { refused: state === 'deployed' ? 'deployed' : 'unavailable' };
  const { folder } = allowed;
  const held = (resource: string) => found.results.find(r => r.resource === resource) as VaultObjectRow | undefined;
  // A document the person removed in their Home is absent, and its name may be used again.
  const at = (resource: string) => { const r = held(resource); return r && r.deleted_at === null ? r : undefined; };
  // A paged index or a removed one is written by the ordinary path only, which this person does not have yet.
  if (held(PAGED) || held(CATALOG)?.deleted_at) return { refused: 'unavailable' };
  const open = async (row: VaultObjectRow) => {
    const crypto = JSON.parse(row.crypto_meta);
    if (row.owner_address !== owner || row.classification !== classification || crypto?.aadFormat !== 2 || crypto.alg !== 'A256GCM' || !crypto.dekKid) throw Error('record_envelope');
    return openEnvelope({ envelope: { owner, resource: row.resource, classification, crypto }, wrapper, ciphertext: bytes(row.ciphertext_b64), wrappedDek: bytes(row.wrapped_dek_b64) });
  };
  const index = at(CATALOG), base = index?.rev ?? -1;

  if (cmd.op === 'read') {
    const [all, ...docs] = await Promise.all([index ? open(index).then(list) : [], ...ids.map(id => { const r = at(ARTIFACT + id); return r ? open(r) : null; })]);
    const entries = all.filter(e => !e.isFolder && inside(e, folder));
    const mine = new Set(entries.map(e => e.id));
    return { op: 'read', base, entries, documents: Object.fromEntries(ids.flatMap((id, i) => mine.has(id) && docs[i] ? [[id, docs[i] as Row]] : [])) };
  }

  const minute = Math.floor(now() / 60);
  if (allowed.minute === minute && allowed.saves >= APP_SAVES_PER_MINUTE) return { refused: 'busy' };
  if (base !== cmd.base) return { refused: 'conflict' };
  const id = ids[0]!, doc = cmd.document, body = doc.bytesB64;
  const all = index ? list(await open(index)) : [];
  const before = new Map(all.map(e => [e.id, e]));
  // One entry changes: the document being saved. It is in the app's folder and was before.
  const { entry } = cmd, old = before.get(id);
  if (entry.id !== id || !inside(entry, folder) || entry.isFolder || (old && (!inside(old, folder) || old.isFolder)) || (!old && at(ARTIFACT + id)) ||
      'bytesB64' in entry || 'pointer' in entry || standing(entry) !== standing(old) ||
      (entry.accessPolicy !== old?.accessPolicy && entry.accessPolicy !== 'private') || typeof entry.name !== 'string' || !entry.name || entry.name.length > 120 ||
      typeof body !== 'string' || !body || body.length > BYTES_MAX || doc.commitment !== entry.contentCommitment || doc.version !== entry.version ||
      entry.version !== (Number(old?.version) || 0) + 1 ||
      doc.commitment !== '0x' + Buffer.from(await crypto.subtle.digest('SHA-256', bytes(body))).toString('hex')) return { refused: 'not_allowed' };
  const stored = all.filter(e => !e.isFolder && inside(e, folder));
  if (!old && stored.length >= APP_RECORDS_MAX) return { refused: 'full' };
  const next = old ? all.map(e => e.id === id ? entry : e) : [...all, entry];

  const seal = async (resource: string, data: unknown) => {
    const s = await sealEnvelope({ owner, resource, classification, data, wrapper });
    if (!s.wrappedDek.length || !s.envelope.crypto.dekKid) throw Error('record_seal');
    return [base64(s.ciphertext), base64(s.wrappedDek), JSON.stringify(s.envelope.crypto)] as const;
  };
  const [catalog, artifact] = await Promise.all([seal(CATALOG, compactCatalog(next)), seal(ARTIFACT + id, doc)]);
  if (await chain.state(owner) !== 'undeployed') return { refused: 'unavailable' };
  // One transaction. The index moves only from the version just read and only under a live permission; the document is
  // written only if THIS index was. A stop, a second save or a new key binding in between leaves both as they were.
  const upsert = (where: string) => `INSERT INTO vault_objects (owner_address,resource,classification,ciphertext_b64,wrapped_dek_b64,crypto_meta,rev)
    SELECT ?,?,?,?,?,?,0 WHERE ${where} ON CONFLICT(owner_address,resource) DO UPDATE SET ciphertext_b64=excluded.ciphertext_b64,
      wrapped_dek_b64=excluded.wrapped_dek_b64, crypto_meta=excluded.crypto_meta, rev=vault_objects.rev+1, deleted_at=NULL, updated_at=CURRENT_TIMESTAMP`;
  const [wrote, kept] = await env.DB.batch([
    env.DB.prepare(upsert(`EXISTS (SELECT 1 ${LIVE}) AND COALESCE((SELECT CASE WHEN deleted_at IS NULL THEN rev ELSE -2 END FROM vault_objects WHERE owner_address=? AND resource=?),-1)=?`))
      .bind(owner, CATALOG, classification, ...catalog, ...live(), owner, CATALOG, base),
    env.DB.prepare(upsert('EXISTS (SELECT 1 FROM vault_objects c WHERE c.owner_address=? AND c.resource=? AND c.wrapped_dek_b64=? AND c.rev=?)'))
      .bind(owner, ARTIFACT + id, classification, ...artifact, owner, CATALOG, catalog[1], base + 1),
    env.DB.prepare(`UPDATE app_permissions SET saves=CASE WHEN minute=? THEN saves+1 ELSE 1 END, minute=? WHERE owner_address=? AND client_id=?`)
      .bind(minute, minute, owner, ask.client_id),
  ]);
  if (wrote?.meta?.changes === 1 && kept?.meta?.changes === 1) return { op: 'save' };
  // Read again and say which it was: stopped, or somebody else's save first.
  const still = await env.DB.prepare(`SELECT 1 AS ok ${LIVE}`).bind(...live()).first<{ ok: number }>();
  return { refused: still?.ok === 1 ? 'conflict' : 'not_allowed' };
}

/** The sealed, signed permission and the enrollment are both here now, in the same statement that starts honouring it. */
export async function permitApp(db: D1Database, scope: { owner: string }, g: AppAccessGrant, ref: Hex): Promise<boolean> {
  const out = await db.prepare(`INSERT INTO app_permissions (owner_address,client_id,ref,app_key,folder,enrollment,expires)
    SELECT ?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM vault_objects WHERE owner_address=? AND resource IN (?,?)
      AND classification='secret.high' AND rev=0 AND deleted_at IS NULL)=2
    ON CONFLICT(owner_address,client_id) DO UPDATE SET ref=excluded.ref, app_key=excluded.app_key, folder=excluded.folder,
      enrollment=excluded.enrollment, expires=excluded.expires, stopped_at=NULL`)
    .bind(g.owner, g.client_id, ref, g.app, g.folder, g.enrollment, g.expires, scope.owner, 'private-agent:' + ref, 'private-agent:' + g.enrollment).run();
  return out.meta?.changes === 1;
}
export async function permittedApps(db: D1Database, owner: Hex): Promise<AppPermission[]> {
  const { results } = await db.prepare(`SELECT client_id, ref, app_key AS app, enrollment, expires FROM app_permissions
    WHERE owner_address=? AND stopped_at IS NULL AND expires>? ORDER BY client_id LIMIT 32`).bind(owner, now()).all<AppPermission>();
  return results;
}
/** The row stops it; the signed record goes with it, so nothing here could be honoured again by mistake. */
export async function stopApp(db: D1Database, chainId: number, owner: Hex, client: string): Promise<void> {
  await db.batch([
    db.prepare(`UPDATE vault_objects SET deleted_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP, rev=rev+1 WHERE owner_address=? AND deleted_at IS NULL
      AND resource=(SELECT 'private-agent:'||ref FROM app_permissions WHERE owner_address=? AND client_id=?)`)
      .bind('eip155:' + chainId + ':' + owner, owner, client),
    db.prepare('UPDATE app_permissions SET stopped_at=? WHERE owner_address=? AND client_id=? AND stopped_at IS NULL').bind(now(), owner, client),
  ]);
}
