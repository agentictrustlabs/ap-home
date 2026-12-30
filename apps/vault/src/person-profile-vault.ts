// Spec 470. One named, non-public operation. An enrolled account may edit
// its contact fields using a short-lived signed grant. All ordinary vault
// access continues to require the connected-custodian ceremony.
import type { Hex } from 'viem';
import { z } from 'zod';
import { akcsVaultKeyRef } from '@agenticprimitives/key-custody';
import { openEnvelope, sealEnvelope, type DekWrapper } from '@agenticprimitives/vault';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { enrolled } from '@ap-home/shared/private-agent';
import { grantCovers, personHomeOf, type PersonHome, personProfileDigest, type PersonProfileAccess, type PersonProfileRequest } from '@ap-home/shared/person-access';
import { isOwnRecord, personProfile, personProfileContactKeys, personProfileLocationKeys, type OwnRecordCommand, type OwnRecordReply, type PersonProfile, type PersonProfileCommand, type PersonProfileReply } from '@ap-home/shared/person-profile';
import { getVaultObjectRowAny, type VaultObjectRow } from './db.js';

type Enrollment = z.infer<typeof enrolled>;
export type ProfileEnv = {
  DB: D1Database; CHAIN_ID: string; ESTATE_ID?: string; VAULT_KEY_SERVER_DELEGATE?: string;
  PRIVATE_AGENT_ACCOUNT?: {
    state(owner: Hex): Promise<'undeployed' | 'deployed' | 'unavailable'>;
    verify(input: { plan: Enrollment['plan']; purpose: 'delegation-grant'; digest: Hex; wrapper: Hex }): Promise<boolean>;
  };
};
const resource = 'vault:impact-profile';
const classification = 'internal';
const now = () => Math.floor(Date.now() / 1000);
type RecordData = Record<string, unknown>;
function map(value: unknown): RecordData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('profile_record_invalid');
  return value as RecordData;
}
function fields(data: RecordData, keys: readonly string[], visible: boolean) {
  return Object.fromEntries(Object.entries(data).filter(([key]) => keys.includes(key) === visible));
}

// Only the current editor's fields cross the boundary. Preserve everything
// else across an edit, including attestations and future contact extensions.
function view(raw: unknown) {
  const prior = map(raw);
  const original = prior.contact === undefined ? {} : map(prior.contact);
  const contact = fields(original, personProfileContactKeys, true);
  const place = original.location === undefined ? undefined : map(original.location);
  if (place) contact.location = fields(place, personProfileLocationKeys, true);
  const record = personProfile.parse({ v: prior.v, contact });
  return {
    record,
    replace(next: PersonProfile) {
      const merged: RecordData = { ...fields(original, personProfileContactKeys, false), ...next.contact };
      if (place) {
        const extra = fields(place, personProfileLocationKeys, false);
        if (next.contact.location) merged.location = { ...extra, ...next.contact.location };
        else if (Object.keys(extra).length) throw Error('profile_location_extension');
      }
      return { ...prior, contact: merged };
    },
  };
}

// The grant contains only the enrollment commitment. Rebuild the sign-in
// subject from the encrypted pin, with the provider distinct from Home.
export function validGoogleEnrollment(pin: Enrollment, home: Pick<PersonHome, 'iss' | 'chainId'> | null): boolean {
  const { custody } = pin;
  return !!home && home.chainId === pin.plan.chainId && pin.method === 'google' && !!custody && 'sub' in custody &&
    pin.subject === accountDigest({ iss: home.iss, aud: 'demo-sso', chainId: pin.plan.chainId,
      method: pin.method, issuer: custody.iss, sub: custody.sub });
}

export function validProfileAccess(env: ProfileEnv, owner: Hex, auth: PersonProfileAccess): boolean {
  const grant = auth.grant;
  const home = personHomeOf(env);
  return !!home && grant.chainId === home.chainId && grant.iss === home.iss && grant.owner === owner && grant.kmsKeyRef === akcsVaultKeyRef(owner) &&
    env.VAULT_KEY_SERVER_DELEGATE?.toLowerCase() === grant.delegate && grant.created <= now() && now() < grant.expires;
}

function profileGuard(input: PersonProfileRequest) {
  const { owner, enrollment, authorization, expires } = input;
  const pinOwner = 'eip155:' + input.authorization.grant.chainId + ':' + owner;
  // Read and compare-and-set use the SAME predicates. The pin and proof
  // remain under the chain-qualified address even during an ordinary write.
  // A later installed, superseded or revoked binding bars this private path.
  const sql = `unixepoch() < ?
    AND (SELECT COUNT(*) FROM vault_objects p WHERE p.owner_address=?
      AND p.resource IN (?,?) AND p.classification='secret.high' AND p.rev=0 AND p.deleted_at IS NULL)=2
    AND NOT EXISTS (SELECT 1 FROM vault_key_bindings b WHERE b.owner_address=?)
    AND NOT EXISTS (SELECT 1 FROM vault_key_revocations r WHERE r.owner_address=?)`;
  const args = [expires, pinOwner, 'private-agent:' + enrollment, 'private-agent:' + accountDigest(authorization), owner, owner];
  return { sql, args };
}

async function open(row: VaultObjectRow, owner: Hex, wrapper: DekWrapper) {
  if (row.owner_address !== owner || row.resource !== resource || row.classification !== classification ||
      row.deleted_at !== null || !Number.isSafeInteger(row.rev) || row.rev < 0 || row.rev > 2147483646)
    throw Error('profile_row_invalid');
  const crypto = JSON.parse(row.crypto_meta);
  if (crypto?.aadFormat !== 2 || crypto.alg !== 'A256GCM' || typeof crypto.dekKid !== 'string' ||
      !crypto.dekKid || !/^[1-9][0-9]*$/.test(crypto.keyVersion)) throw Error('profile_envelope_invalid');
  return view(await openEnvelope({ envelope: { owner, resource, classification, crypto }, wrapper,
    ciphertext: new Uint8Array(Buffer.from(row.ciphertext_b64, 'base64')),
    wrappedDek: new Uint8Array(Buffer.from(row.wrapped_dek_b64, 'base64')) }));
}

export async function accessProfile(env: ProfileEnv, input: PersonProfileRequest,
  wrapper: DekWrapper, enrolled: Promise<Enrollment>): Promise<PersonProfileReply | OwnRecordReply | null> {
  const { owner, enrollment, authorization } = input;
  const any = input.command as PersonProfileCommand | OwnRecordCommand;
  const { grant, wrapper: proof } = authorization;
  const reader = env.PRIVATE_AGENT_ACCOUNT;
  if (!reader || !validProfileAccess(env, owner, authorization) || grant.enrollment !== enrollment ||
      !grantCovers(grant.resources, any.recordType) || !grant.operations.includes(any.op)) return null;
  const { sql, args } = profileGuard(input);
  async function current() {
    const result = await env.DB.prepare('SELECT 1 AS yes WHERE ' + sql).bind(...args).first<{ yes: number }>();
    return result?.yes === 1 && validProfileAccess(env, owner, authorization);
  }
  // The sealed enrollment is read while the permission's rows are checked.
  const [pin, held] = await Promise.all([enrolled, current()]);
  if (!held || accountDigest(pin) !== enrollment ||
      pin.method !== grant.method || pin.plan.address !== owner || pin.plan.chainId !== grant.chainId ||
      !grantCovers(grant.resources, any.recordType) || !grant.operations.includes(any.op)) return null;
  if (grant.method === 'google' && !validGoogleEnrollment(pin, personHomeOf(env))) return null;
  if (grant.method === 'email' && (!pin.custody || !('hash' in pin.custody) || pin.subject !== accountDigest({ iss: grant.iss,
    aud: 'demo-sso', chainId: grant.chainId, method: grant.method, hash: pin.custody.hash }))) return null;
  if (grant.method === 'siwe-eoa' && pin.subject !== accountDigest({ iss: grant.iss, aud: 'demo-sso',
    chainId: grant.chainId, method: grant.method, eoa: grant.controller })) return null;

  // verify checks current undeployed state, pinned factory + exact initializer,
  // the owner's signature in ephemeral execution and manager revocation.
  const verify = () => reader.verify({ plan: pin.plan, digest: personProfileDigest(grant), wrapper: proof, purpose: 'delegation-grant' });
  if (isOwnRecord(input.command) && input.command.op === 'record.get') {
    // A read changes nothing, so the record is opened while the signature is verified. Its own last step reads the
    // account's state and the permission's rows again. Nothing is returned unless every one of these holds.
    const [verified, answer] = await Promise.all([verify(),
      ownRecord(env, owner, input.command as OwnRecordCommand, wrapper, { sql, args }, current, () => reader.state(owner))]);
    return verified === true && validProfileAccess(env, owner, authorization) ? answer : null;
  }
  const [state, verified] = await Promise.all([
    reader.state(owner),
    reader.verify({ plan: pin.plan, digest: personProfileDigest(grant), wrapper: proof, purpose: 'delegation-grant' }),
  ]);
  if (state !== 'undeployed' || verified !== true || !validProfileAccess(env, owner, authorization)) return null;
  if (isOwnRecord(input.command)) return ownRecord(env, owner, input.command as OwnRecordCommand, wrapper, { sql, args }, current, () => reader.state(owner));
  const command = input.command as PersonProfileCommand;
  const row = await getVaultObjectRowAny(env.DB, owner, resource);
  const previous = row ? await open(row, owner, wrapper) : null;
  const revision = row ? row.rev + 1 : 0;
  if (command.op === 'record.get') {
    if (await reader.state(owner) !== 'undeployed' || !await current()) return null;
    return previous ? { ok: true, revision, record: previous.record } : { ok: true, revision: 0, record: null };
  }
  if (revision !== command.revision) return null;
  const data = previous ? previous.replace(command.record) : command.record;
  const sealed = await sealEnvelope({ owner, resource, classification, data, wrapper });
  if (!sealed.wrappedDek.length || !sealed.envelope.crypto.dekKid || await reader.state(owner) !== 'undeployed' ||
      !validProfileAccess(env, owner, authorization)) return null;
  const ciphertext = Buffer.from(sealed.ciphertext).toString('base64');
  const wrapped = Buffer.from(sealed.wrappedDek).toString('base64');
  const meta = JSON.stringify(sealed.envelope.crypto);
  // A zero revision requires a truly absent row. Never resurrect a
  // tombstone or change the version of an object we did not just open.
  const written = revision === 0
    ? await env.DB.prepare(`INSERT INTO vault_objects
        (owner_address, resource, classification, ciphertext_b64, wrapped_dek_b64, crypto_meta, rev)
        SELECT ?, ?, ?, ?, ?, ?, 0 WHERE ${sql} ON CONFLICT(owner_address, resource) DO NOTHING`)
      .bind(owner, resource, classification, ciphertext, wrapped, meta, ...args).run()
    : await env.DB.prepare(`UPDATE vault_objects SET ciphertext_b64=?, wrapped_dek_b64=?, crypto_meta=?,
        rev=rev+1, updated_at=CURRENT_TIMESTAMP
        WHERE owner_address=? AND resource=? AND classification=? AND rev=? AND deleted_at IS NULL AND ${sql}`)
      .bind(ciphertext, wrapped, meta, owner, resource, classification, revision - 1, ...args).run();
  if (written.meta?.changes !== 1) return null;
  const saved = await getVaultObjectRowAny(env.DB, owner, resource);
  if (!saved || saved.rev !== revision || saved.deleted_at !== null || saved.classification !== classification ||
      saved.ciphertext_b64 !== ciphertext || saved.wrapped_dek_b64 !== wrapped || saved.crypto_meta !== meta ||
      !await current()) return null;
  return { ok: true, revision: revision + 1 };
}

// Ring 0 spec 472 step 2. One of the person's own ordinary records, under the same permission and the same guard as
// the profile. The row is the one their deployed account reads: plain owner, `vault:<recordType>`, class `internal`.
// A tombstone is an answer ("none"), and a new write over one continues its revisions, as the ordinary store does.
async function ownRecord(env: ProfileEnv, owner: Hex, command: OwnRecordCommand, wrapper: DekWrapper,
  guard: { sql: string; args: unknown[] }, current: () => Promise<boolean>,
  state: () => Promise<'undeployed' | 'deployed' | 'unavailable'>): Promise<OwnRecordReply | null> {
  const name = 'vault:' + command.recordType, { sql, args } = guard;
  const row = await getVaultObjectRowAny(env.DB, owner, name);
  if (row && (row.owner_address !== owner || row.resource !== name || row.classification !== classification ||
      !Number.isSafeInteger(row.rev) || row.rev < 0 || row.rev > 2147483646)) throw Error('record_row_invalid');
  const live = !!row && row.deleted_at === null, revision = row ? row.rev + 1 : 0;
  if (command.op === 'record.get') {
    const opened = async () => {
      if (!live) return null;
      const crypto = JSON.parse(row.crypto_meta);
      if (crypto?.aadFormat !== 2 || crypto.alg !== 'A256GCM' || typeof crypto.dekKid !== 'string' ||
          !crypto.dekKid || !/^[1-9][0-9]*$/.test(crypto.keyVersion)) throw Error('record_envelope_invalid');
      const body = await openEnvelope({ envelope: { owner, resource: name, classification, crypto }, wrapper,
        ciphertext: new Uint8Array(Buffer.from(row.ciphertext_b64, 'base64')),
        wrappedDek: new Uint8Array(Buffer.from(row.wrapped_dek_b64, 'base64')) });
      if (body === null || typeof body !== 'object') throw Error('record_body_invalid');
      return body as unknown;
    };
    // Opened while the account's state and the permission are read once more. Nothing is returned unless both hold.
    const [record, stays, allowed] = await Promise.all([opened(), state(), current()]);
    if (stays !== 'undeployed' || !allowed) return null;
    return record === null ? { ok: true, revision: 0, record: null } : { ok: true, revision, record };
  }
  // The revision a caller names for a record that is absent or removed is 0.
  if (command.revision !== (live ? revision : 0)) return { ok: false, conflict: true };
  let written;
  if (command.record === null) {
    if (await state() !== 'undeployed') return null;
    written = await env.DB.prepare(`UPDATE vault_objects SET deleted_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP, rev=rev+1
      WHERE owner_address=? AND resource=? AND classification=? AND rev=? AND deleted_at IS NULL AND ${sql}`)
      .bind(owner, name, classification, revision - 1, ...args).run();
    if (written.meta?.changes !== 1) return await current() ? { ok: false, conflict: true } : null;
    return await current() ? { ok: true, revision: command.revision + 1 } : null;
  }
  const sealed = await sealEnvelope({ owner, resource: name, classification, data: command.record, wrapper });
  if (!sealed.wrappedDek.length || !sealed.envelope.crypto.dekKid || await state() !== 'undeployed') return null;
  const ciphertext = Buffer.from(sealed.ciphertext).toString('base64');
  const wrapped = Buffer.from(sealed.wrappedDek).toString('base64');
  const meta = JSON.stringify(sealed.envelope.crypto);
  written = !row
    ? await env.DB.prepare(`INSERT INTO vault_objects
        (owner_address, resource, classification, ciphertext_b64, wrapped_dek_b64, crypto_meta, rev)
        SELECT ?, ?, ?, ?, ?, ?, 0 WHERE ${sql} ON CONFLICT(owner_address, resource) DO NOTHING`)
      .bind(owner, name, classification, ciphertext, wrapped, meta, ...args).run()
    : await env.DB.prepare(`UPDATE vault_objects SET ciphertext_b64=?, wrapped_dek_b64=?, crypto_meta=?,
        rev=rev+1, deleted_at=NULL, updated_at=CURRENT_TIMESTAMP
        WHERE owner_address=? AND resource=? AND classification=? AND rev=? AND ${sql}`)
      .bind(ciphertext, wrapped, meta, owner, name, classification, row.rev, ...args).run();
  if (written.meta?.changes !== 1) return await current() ? { ok: false, conflict: true } : null;
  const saved = await getVaultObjectRowAny(env.DB, owner, name);
  if (!saved || saved.deleted_at !== null || saved.ciphertext_b64 !== ciphertext || saved.wrapped_dek_b64 !== wrapped ||
      saved.crypto_meta !== meta || !await current()) return null;
  // What the next write must name: this row's revision as a reader sees it.
  return { ok: true, revision: saved.rev + 1 };
}
