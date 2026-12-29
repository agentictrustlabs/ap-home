// Spec 470. Only the trusted private gate holds this binding. It verifies the
// enrollment proof and the owner's signatures before asking to create a record.
// Personal documents have their own strictly scoped commands. No arbitrary
// resource, key operation or HTTP route is available.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { composeFailHardSinks, createPiiGuardrailSink } from '@agenticprimitives/audit';
import { buildMethodAuthorityCaveats, hashDelegation, ROOT_AUTHORITY } from '@agenticprimitives/delegation';
import { AKCS_KEY_REF_PREFIX, akcsVaultKeyRef, provisionEnvelopeKey, selectVaultKeyProvider } from '@agenticprimitives/key-custody';
import { sealEnvelope, openEnvelope } from '@agenticprimitives/vault';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { addr, enrolled, privateSignInHomeOf, signedGrant, privateRecordCommand, privateRecordKind, privateRecordCapacity, privateRecord,
  type PrivateRecordCommand, type PrivateRecordMeta, type PrivateRecordReply } from '@ap-home/shared/private-agent';
import { APP_RECORDS_MAX, appAccess, appAccessDigest, appRecordName, appVaultRequest, type AppRecordReply, type AppVaultRequest } from '@ap-home/shared/app-access';
import { workspaceAuthorization } from '@ap-home/shared/workspace-session';
import { personHomeOf, reservedAuthorization, reservedHolder, personAskAssignmentReply, personAskAssignmentRequest, personAskProposal,
  type PersonAskAssignmentRequest, type PersonAskAssignmentReply, personProfileAccess, personProfileRequest, type PersonProfileRequest } from '@ap-home/shared/person-access';
import type { PersonProfileReply } from '@ap-home/shared/person-profile';
import { accessProfile, validGoogleEnrollment, validProfileAccess, type ProfileEnv } from './person-profile-vault.js';
import { z } from 'zod';
import { keccak256, sha256, stringToHex, type Hex } from 'viem';
import { agenticKmsConfig, isAgenticKms, type AkcsEnv } from './akcs.js';
import { withPosture } from './audit-posture.js';
import { createD1AuditSink, getVaultObjectRowAny, putVaultObjectRowGuarded, VaultRevConflictError, type VaultObjectRow } from './db.js';

type Env = AkcsEnv & ProfileEnv & {
  DB: D1Database; CHAIN_ID: string; ESTATE_ID?: string; DELEGATION_MANAGER: string;
  ALLOWED_METHODS_ENFORCER: string; ALLOWED_TARGETS_ENFORCER: string; TIMESTAMP_ENFORCER: string;
  DEMO_VAULT_PROVISION_ENABLED?: string; DEMO_VAULT_PROVISION_SKIP_PROOF?: string;
};
const classification = 'secret.high';
const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
const base64 = (b: Uint8Array) => Buffer.from(b).toString('base64');

// The ontology binds content.artifact.* to fulfillment:Artifact. These are
// documents, never executable playbooks, credentials accepted as proof, or
// changes to an agent's live profile, grants or settings.
const artifact = z.strictObject({
  type: z.literal('https://agenticprimitives.dev/ns/fulfillment#Artifact'), kind: privateRecordKind,
  commitment: z.string().regex(/^sha256:[0-9a-f]{64}$/), record: privateRecord,
});
// Spec 471. A record an app keeps for the person before deployment, in that app's own folder.
const appArtifact = z.strictObject({
  type: z.literal('https://agenticprimitives.dev/ns/fulfillment#Artifact'), app: z.string(), name: appRecordName,
  commitment: z.string().regex(/^sha256:[0-9a-f]{64}$/), revision: z.int().positive(), text: z.string(),
});
const commitment = (body: string) => 'sha256:' + sha256(stringToHex(body)).slice(2);
const now = () => Math.floor(Date.now() / 1000);
const validRef = (id: Hex) => typeof id === 'string' && /^0x(?!0{64}$)[a-f0-9]{64}$/.test(id);
function scoped(env: Env, owner: Hex, id: Hex) {
  const chain = Number(env.CHAIN_ID);
  if (!Number.isSafeInteger(chain) || chain < 1 || String(chain) !== env.CHAIN_ID ||
      !addr.safeParse(owner).success || !validRef(id) ||
      !isAgenticKms(env) || !env.ESTATE_ID || env.AKCS_TENANT_ID !== env.ESTATE_ID ||
      !env.AKCS_TOKEN?.trim() || !env.AKCS_BASE_URL?.startsWith('https://') ||
      new URL(env.AKCS_BASE_URL).origin !== env.AKCS_BASE_URL || env.DEMO_VAULT_PROVISION_SKIP_PROOF === 'true')
    throw Error('private_vault_scope');
  const cfg = agenticKmsConfig(env);
  const protectionLevel = env.AKCS_KEY_PROTECTION_LEVEL ?? 'CVM_WRAPPED';
  if ((protectionLevel !== 'CVM_WRAPPED' && protectionLevel !== 'CVM_DERIVED') ||
      !cfg.acceptedProtectionLevels?.includes(protectionLevel) ||
      cfg.acceptedProtectionLevels.some(level => level !== 'CVM_WRAPPED' && level !== 'CVM_DERIVED'))
    throw Error('private_vault_protection');
  const kmsKeyRef = akcsVaultKeyRef(owner);
  const provision = { purpose: kmsKeyRef.slice(AKCS_KEY_REF_PREFIX.length),
    externalName: 'vault-kek-' + owner, protectionLevel } as const;
  const auditSink = withPosture(composeFailHardSinks(createPiiGuardrailSink(createD1AuditSink(env.DB), { mode: 'redact' })));
  const wrapper = selectVaultKeyProvider({ kmsKeyRef, agenticKms: cfg, auditSink });
  const scope = { owner: 'eip155:' + chain + ':' + owner, resource: 'private-agent:' + id, classification } as const;

  const home = personHomeOf(env);
  // Spec 471. An app's records need the Home's own origin and chain, not a person-service or membership issuer.
  const signInHome = privateSignInHomeOf(env);

  // Reconstruct the storage key from the exact approved record. A grant's ID is
  // the signed delegation digest, including its owner, target, window and actor.
  function validateEnrollment(record: z.infer<typeof enrolled>, ref: Hex) {
    const { plan } = record;
    // A Google sign-in Home need not be a profile delegate or an Estate Member issuer.
    const custodyMatches = record.method === 'email' ? !!record.custody && 'hash' in record.custody
      : record.method === 'google' ? validGoogleEnrollment(record, privateSignInHomeOf(env))
      : !record.custody;
    if (plan.address !== owner || plan.chainId !== chain || plan.initializationDigest !== keccak256(plan.factoryCalldata) ||
        !custodyMatches || accountDigest(record) !== ref)
      throw Error('private_vault_plan');
    return record;
  }
  function validateWorkspace(record: z.infer<typeof workspaceAuthorization>) {
    const { proof } = record;
    if (proof.owner !== owner || proof.chainId !== chain || proof.created > now() || proof.expires <= now() ||
        accountDigest(record) !== id) throw Error('invalid_workspace_approval');
    return record;
  }
  function validate(raw: unknown) {
    const enrollment = enrolled.safeParse(raw);
    if (enrollment.success) return validateEnrollment(enrollment.data, id);
    const access = personProfileAccess.safeParse(raw);
    if (access.success) {
      if (accountDigest(access.data) !== id || !validProfileAccess(env, owner, access.data)) throw Error('profile_access_invalid');
      return access.data;
    }
    const allowed = appAccess.safeParse(raw);
    if (allowed.success) {
      const { grant: g } = allowed.data;
      if (!signInHome || g.iss !== signInHome.iss || g.owner !== owner || g.chainId !== chain || g.created > now() || g.expires <= now() ||
          accountDigest(allowed.data) !== id || !appAccessDigest(g)) throw Error('app_access_invalid');
      return allowed.data;
    }
    const holder = reservedHolder.safeParse(raw);
    if (holder.success) {
      const file = holder.data;
      if (!home || file.owner !== owner || accountDigest(file) !== id)
        throw Error('invalid_member_record');
      return file;
    }
    const workspace = workspaceAuthorization.safeParse(raw);
    if (workspace.success) return validateWorkspace(workspace.data);
    const approval = reservedAuthorization.safeParse(raw);
    if (approval.success) {
      const { proof, plan } = approval.data;
      if (proof.owner !== owner || plan.address !== owner || proof.chainId !== chain || plan.chainId !== chain ||
          proof.estate !== env.ESTATE_ID || proof.created > now() || proof.expires <= now() ||
          proof.initializationDigest !== plan.initializationDigest || accountDigest(approval.data) !== id)
        throw Error('invalid_member_proof');
      return approval.data;
    }
    const proposal = personAskProposal.safeParse(raw);
    if (proposal.success) {
      const p = proposal.data;
      if (!home || p.iss !== home.iss ||
          p.owner !== owner || p.chainId !== chain || p.created > now() ||
          p.expires <= now() || accountDigest(p) !== id) throw Error('ask_proposal_invalid');
      return p;
    }
    const record = signedGrant.parse(raw);
    const enforcers = {
      allowedMethods: addr.parse(env.ALLOWED_METHODS_ENFORCER.toLowerCase()),
      allowedTargets: addr.parse(env.ALLOWED_TARGETS_ENFORCER.toLowerCase()),
      timestamp: addr.parse(env.TIMESTAMP_ENFORCER.toLowerCase()),
    };
    const method = 'agent.profile.displayName.read';
    if (record.delegate === owner || record.grant !== id || record.expires !== record.created + 900 ||
        hashDelegation({
          delegator: owner, delegate: record.delegate, authority: ROOT_AUTHORITY,
          salt: BigInt(record.salt), signature: '0x', caveats: buildMethodAuthorityCaveats({
            target: owner, method, enforcers, window: { validAfter: record.created, validUntil: record.expires - 1 },
          }),
        }, chain, addr.parse(env.DELEGATION_MANAGER.toLowerCase())) !== id) throw Error('private_vault_grant');
    return record;
  }

  async function openSealed<T>(row: VaultObjectRow, resource: string, check: (raw: unknown) => T): Promise<T> {
    if (row.owner_address !== scope.owner || row.resource !== resource || row.deleted_at !== null ||
        row.rev !== 0 || row.classification !== classification) throw Error('private_vault_row');
    const crypto = JSON.parse(row.crypto_meta);
    if (crypto?.aadFormat !== 2 || crypto.alg !== 'A256GCM' || typeof crypto.dekKid !== 'string' ||
        !crypto.dekKid || !/^[1-9][0-9]*$/.test(crypto.keyVersion)) throw Error('private_vault_crypto');
    const data = await openEnvelope({ envelope: { ...scope, resource, crypto }, wrapper,
      ciphertext: bytes(row.ciphertext_b64), wrappedDek: bytes(row.wrapped_dek_b64) });
    return check(data);
  }
  async function readSealed<T>(resource: string, check: (raw: unknown) => T): Promise<T | null> {
    const row = await getVaultObjectRowAny(env.DB, scope.owner, resource);
    return row ? openSealed(row, resource, check) : null;
  }

  // A revision-zero key can also hold a grant or a document. Open this
  // reference only as an enrollment. Never follow a chain of record links.
  const checkEnrollment = (ref: Hex) => (raw: unknown) => validateEnrollment(enrolled.parse(raw), ref);
  type Validated = ReturnType<typeof validate>;
  function requireMatchingEnrollment(data: Validated, pin: z.infer<typeof enrolled>, ref: Hex) {
    if ('proof' in data && (data.proof.enrollment !== ref || pin.method !== data.proof.method ||
        accountDigest(pin.plan) !== accountDigest(data.plan) || data.proof.expires <= now()))
      throw Error('invalid_member_enrollment');
  }
  async function checkMemberEnrollment(data: Validated) {
    const ref = 'proof' in data ? data.proof.enrollment : 'credential' in data ? data.enrollment : null;
    if (!ref) return;
    const pin = await readSealed('private-agent:' + ref, checkEnrollment(ref));
    if (!pin) throw Error('invalid_member_enrollment');
    requireMatchingEnrollment(data, pin, ref);
    return ref;
  }
  const livePair = ' FROM vault_objects WHERE owner_address=? AND resource IN (?,?) ' +
    'AND classification=? AND rev=0 AND deleted_at IS NULL';
  // Both immutable rows must still be present together after the key unwraps,
  // including on a put retry. Recheck the proof window after this last await.
  async function requireLive(data: Validated, ref: Hex) {
    const live = await env.DB.prepare('SELECT count(*) AS live' + livePair)
      .bind(scope.owner, scope.resource, 'private-agent:' + ref, classification).first<{ live: number }>();
    if (live?.live !== 2 || ('proof' in data && (data.proof.created > now() || data.proof.expires <= now())))
      throw Error('invalid_member_enrollment');
  }
  async function read() {
    const data = await readSealed(scope.resource, validate);
    const ref = data && await checkMemberEnrollment(data);
    if (ref && data) await requireLive(data, ref);
    return data;
  }
  // Only the gate knows both immutable references up front. Open each once
  // with its own authenticated context. A failure never follows a different
  // reference, returns either half, or abandons the other key operation.
  async function readWorkspace(ref: Hex) {
    if (!validRef(ref) || ref === id) return null;
    // Fetch the two exact envelopes in one snapshot. Match by resource,
    // never by result order. A missing or tombstoned row costs no unwrap.
    const pin = 'private-agent:' + ref;
    const { results } = await env.DB.prepare('SELECT *' + livePair)
      .bind(scope.owner, scope.resource, pin, classification).all<VaultObjectRow>();
    if (results.length !== 2) return null;
    const grantRow = results.find(r => r.resource === scope.resource);
    const pinRow = results.find(r => r.resource === pin);
    if (!grantRow || !pinRow) return null;
    const [authorization, enrollment] = await Promise.all([
      openSealed(grantRow, scope.resource, raw => validateWorkspace(workspaceAuthorization.parse(raw))).catch(() => null),
      openSealed(pinRow, pin, checkEnrollment(ref)).catch(() => null),
    ]);
    if (!authorization || !enrollment) return null;
    requireMatchingEnrollment(authorization, enrollment, ref);
    await requireLive(authorization, ref);
    return { authorization, enrollment };
  }

  async function put(input: object) {
    const data = validate(input);
    const enrollment = 'proof' in data ? data.proof.enrollment : 'profile' in data ? data.enrollment
      : 'wrapper' in data && 'app' in data.grant ? data.grant.enrollment : null;
    const guard = enrollment ? { resource: 'private-agent:' + enrollment, rev: 0 } : undefined;
    const existing = await read();
    if (existing) return accountDigest(existing) === accountDigest(data);
    await checkMemberEnrollment(data);
    if ('plan' in data && !('proof' in data)) {
      if (env.DEMO_VAULT_PROVISION_ENABLED !== 'true') return false;
      await provisionEnvelopeKey(cfg, provision);
    }
    const sealed = await sealEnvelope({ ...scope, data, wrapper });
    if (!sealed.wrappedDek.length || !sealed.envelope.crypto.dekKid) return false;
    try {
      await putVaultObjectRowGuarded(env.DB, {
        owner_address: scope.owner, resource: scope.resource, classification,
        ciphertext_b64: base64(sealed.ciphertext), wrapped_dek_b64: base64(sealed.wrappedDek),
        crypto_meta: JSON.stringify(sealed.envelope.crypto),
      }, { expectRev: -1, ...(guard && { guard }) });
    } catch (e) {
      if (!(e instanceof VaultRevConflictError)) throw e;
    }
    // An overlapping create must return the same authenticated contents.
    const saved = await read();
    return !!saved && accountDigest(saved) === accountDigest(data);
  }
  async function personal(expires: number, input: PrivateRecordCommand): Promise<PrivateRecordReply | null> {
    const cmd = privateRecordCommand.parse(input);
    const { kind } = cmd;
    const max = privateRecordCapacity(kind);
    const prefix = 'vault:content.artifact.private-home.' + kind + '.';
    const fresh = () => Number.isSafeInteger(expires) && expires > now() && expires <= now() + 905;
    if (!fresh()) return null;
    // The gate verified and opened the exact enrollment. Do not allow a
    // missing, replaced or tombstoned pin to create a second vault namespace.
    const pin = await read();
    if (!pin || !('plan' in pin) || 'proof' in pin || !fresh()) return null;

    async function open(row: VaultObjectRow, resource: string) {
      if (!fresh() || row.owner_address !== scope.owner || row.resource !== resource ||
          row.deleted_at !== null || row.classification !== classification || !Number.isSafeInteger(row.rev) || row.rev < 0)
        throw Error('private_document_scope');
      const crypto = JSON.parse(row.crypto_meta);
      if (crypto?.aadFormat !== 2 || crypto.alg !== 'A256GCM' || !crypto.dekKid ||
          !/^[1-9][0-9]*$/.test(crypto.keyVersion)) throw Error('private_document_crypto');
      const value = artifact.parse(await openEnvelope({ envelope: { ...scope, resource, crypto }, wrapper,
        ciphertext: bytes(row.ciphertext_b64), wrappedDek: bytes(row.wrapped_dek_b64) }));
      if (value.kind !== kind || prefix + value.record.id !== resource || value.record.revision !== row.rev + 1 ||
          value.commitment !== commitment(value.record.body) || !fresh()) throw Error('private_document_mismatch');
      return value.record;
    }

    if (cmd.action === 'list') {
      // One bounded snapshot. Decrypt inside the Vault Worker only, with
      // limited KMS parallelism. A single failure withholds the whole list.
      const rows = await env.DB.prepare(`SELECT * FROM vault_objects
        WHERE owner_address=? AND resource>=? AND resource<? AND deleted_at IS NULL
        ORDER BY updated_at DESC, resource LIMIT ?`)
        .bind(scope.owner, prefix, prefix.slice(0,-1) + '/', max + 1).all<VaultObjectRow>();
      if (!Array.isArray(rows.results) || rows.results.length > max) return null;
      const records: PrivateRecordMeta[] = [];
      for (let i = 0; i < rows.results.length; i += 4) {
        records.push(...await Promise.all(rows.results.slice(i, i + 4).map(async row => {
          const { id, title, revision } = await open(row, row.resource);
          return { id, title, revision };
        })));
      }
      return fresh() ? { action: 'list', kind, records } : null;
    }
    const key = cmd.action === 'save' ? cmd.record.id : cmd.id;
    const resource = prefix + key;
    const row = await getVaultObjectRowAny(env.DB, scope.owner, resource);
    const existing = row ? await open(row, resource) : null;
    if (cmd.action === 'get') return existing ? { action: 'get', kind, record: existing } : null;
    if (cmd.action === 'remove') {
      if (!existing || existing.revision !== cmd.revision || !fresh()) return null;
      const result = await env.DB.prepare(`UPDATE vault_objects SET deleted_at=CURRENT_TIMESTAMP,
        updated_at=CURRENT_TIMESTAMP, rev=rev+1
        WHERE owner_address=? AND resource=? AND rev=? AND deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM vault_objects WHERE owner_address=? AND resource=? AND rev=0 AND deleted_at IS NULL)`)
        .bind(scope.owner, resource, cmd.revision - 1, scope.owner, scope.resource).run();
      return result.meta?.changes === 1 && fresh() ? { action: 'remove', kind, id: key } : null;
    }
    if ((existing?.revision ?? 0) !== cmd.record.revision || !fresh()) return null;
    const record = privateRecord.parse({ ...cmd.record, revision: cmd.record.revision + 1 });
    const data = artifact.parse({ type: 'https://agenticprimitives.dev/ns/fulfillment#Artifact',
      kind, commitment: commitment(record.body), record });
    const sealed = await sealEnvelope({ ...scope, resource, data, wrapper });
    if (!fresh() || !sealed.wrappedDek.length || !sealed.envelope.crypto.dekKid) return null;
    await putVaultObjectRowGuarded(env.DB, {
      owner_address: scope.owner, resource, classification, ciphertext_b64: base64(sealed.ciphertext),
      wrapped_dek_b64: base64(sealed.wrappedDek), crypto_meta: JSON.stringify(sealed.envelope.crypto),
    }, { expectRev: cmd.record.revision - 1, guard: { resource: scope.resource, rev: 0 },
      ...(!existing && { createLimit: { prefix, max } }) });
    const saved = await getVaultObjectRowAny(env.DB, scope.owner, resource);
    if (!saved || saved.rev !== record.revision - 1 || saved.deleted_at !== null ||
        saved.ciphertext_b64 !== base64(sealed.ciphertext) || saved.wrapped_dek_b64 !== base64(sealed.wrappedDek) ||
        saved.crypto_meta !== JSON.stringify(sealed.envelope.crypto) || !fresh()) return null;
    return { action: 'save', kind, record };
  }
  // Spec 471. The gate has checked the app, the permission and the chain. Here: one owner, one app, its one folder, and
  // the person's enrollment still in place in the same statement as the record.
  async function app(input: AppVaultRequest): Promise<AppRecordReply | null> {
    const { client_id, folder, command: cmd, expires } = appVaultRequest.parse(input);
    const fresh = () => now() < expires && expires <= now() + 65;
    if (!signInHome || !fresh()) return null;
    const prefix = 'vault:content.artifact.private-app.' + client_id + '.' + folder + '/';
    const enrolledLive = `EXISTS (SELECT 1 FROM vault_objects p WHERE p.owner_address=? AND p.resource=? AND p.rev=0
      AND p.classification=? AND p.deleted_at IS NULL)`;
    const pin = [scope.owner, scope.resource, classification] as const;
    if (cmd.op === 'list') {
      const live = await env.DB.prepare('SELECT ' + enrolledLive + ' AS ok').bind(...pin).first<{ ok: number }>();
      if (live?.ok !== 1) return null;
      const { results } = await env.DB.prepare(`SELECT resource, rev FROM vault_objects WHERE owner_address=? AND resource>=?
        AND resource<? AND deleted_at IS NULL ORDER BY resource LIMIT ?`)
        .bind(scope.owner, prefix, prefix.slice(0, -1) + '0', APP_RECORDS_MAX).all<Pick<VaultObjectRow, 'resource' | 'rev'>>();
      return fresh() ? { op: 'list', records: results.map(r => ({ name: r.resource.slice(prefix.length), revision: r.rev + 1 })) } : null;
    }
    const resource = prefix + cmd.name;
    if (cmd.op === 'read') {
      const row = await env.DB.prepare('SELECT * FROM vault_objects WHERE owner_address=? AND resource=? AND deleted_at IS NULL AND ' + enrolledLive)
        .bind(scope.owner, resource, ...pin).first<VaultObjectRow>();
      if (!row) {
        // Nothing kept under this name is an answer only while the person is enrolled.
        const live = await env.DB.prepare('SELECT ' + enrolledLive + ' AS ok').bind(...pin).first<{ ok: number }>();
        return live?.ok === 1 ? { op: 'read', record: null } : null;
      }
      const crypto = JSON.parse(row.crypto_meta);
      if (row.owner_address !== scope.owner || row.resource !== resource || row.classification !== classification ||
          crypto?.aadFormat !== 2 || crypto.alg !== 'A256GCM' || !crypto.dekKid || !/^[1-9][0-9]*$/.test(crypto.keyVersion)) return null;
      const value = appArtifact.parse(await openEnvelope({ envelope: { ...scope, resource, crypto }, wrapper,
        ciphertext: bytes(row.ciphertext_b64), wrappedDek: bytes(row.wrapped_dek_b64) }));
      if (value.app !== client_id || value.name !== cmd.name || value.revision !== row.rev + 1 ||
          value.commitment !== commitment(value.text) || !fresh()) return null;
      return { op: 'read', record: { name: cmd.name, revision: value.revision, text: value.text } };
    }
    const revision = cmd.revision + 1;
    const data = appArtifact.parse({ type: 'https://agenticprimitives.dev/ns/fulfillment#Artifact', app: client_id,
      name: cmd.name, commitment: commitment(cmd.text), revision, text: cmd.text });
    const sealed = await sealEnvelope({ ...scope, resource, data, wrapper });
    if (!fresh() || !sealed.wrappedDek.length || !sealed.envelope.crypto.dekKid) return null;
    try {
      await putVaultObjectRowGuarded(env.DB, {
        owner_address: scope.owner, resource, classification, ciphertext_b64: base64(sealed.ciphertext),
        wrapped_dek_b64: base64(sealed.wrappedDek), crypto_meta: JSON.stringify(sealed.envelope.crypto),
      }, { expectRev: cmd.revision - 1, guard: { resource: scope.resource, rev: 0 },
        ...(cmd.revision === 0 && { createLimit: { prefix, max: APP_RECORDS_MAX } }) });
    } catch (e) {
      if (!(e instanceof VaultRevConflictError)) throw e;
      if (cmd.revision > 0) return { refused: 'conflict' };
      // A refused create is either a record that exists after all, or a full folder.
      return await getVaultObjectRowAny(env.DB, scope.owner, resource) ? { refused: 'conflict' } : { refused: 'full' };
    }
    return { op: 'save', record: { name: cmd.name, revision } };
  }
  async function profile(input: PersonProfileRequest) {
    const pin = enrolled.parse(await read());
    return accessProfile(env, input, wrapper, pin);
  }
  // Private binding only. A tombstone, unreadable envelope or invalid key
  // state is not evidence that the person has no assigned playbook.
  async function assignment(input: PersonAskAssignmentRequest): Promise<PersonAskAssignmentReply | null> {
    const { expires } = input;
    const fresh = () => now() < expires && expires <= now() + 905;
    if (!home || !fresh() ||
        await env.PRIVATE_AGENT_ACCOUNT?.state(owner) !== 'undeployed') return null;
    enrolled.parse(await read());
    const resource = 'vault:archetype.assignment';
    const row = await getVaultObjectRowAny(env.DB, owner, resource);
    let data: unknown = null;
    if (row) {
      if (row.owner_address !== owner || row.resource !== resource || row.deleted_at !== null ||
          row.classification !== 'internal' || !Number.isSafeInteger(row.rev) || row.rev < 0) return null;
      const crypto = JSON.parse(row.crypto_meta);
      if (crypto?.aadFormat !== 2 || crypto.alg !== 'A256GCM' || !crypto.dekKid ||
          !/^[1-9][0-9]*$/.test(crypto.keyVersion)) return null;
      data = await openEnvelope({ envelope: { owner, resource, classification: 'internal', crypto }, wrapper,
        ciphertext: bytes(row.ciphertext_b64), wrappedDek: bytes(row.wrapped_dek_b64) });
      if (!data) return null;
    }
    const current = await env.DB.prepare(`SELECT 1 AS ok WHERE unixepoch() < ?
      AND EXISTS (SELECT 1 FROM vault_objects WHERE owner_address=? AND resource=? AND rev=0
        AND classification='secret.high' AND deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM vault_key_bindings WHERE owner_address=?)
      AND NOT EXISTS (SELECT 1 FROM vault_key_revocations WHERE owner_address=?)
      AND COALESCE((SELECT CASE WHEN deleted_at IS NULL THEN rev ELSE -2 END FROM vault_objects
        WHERE owner_address=? AND resource=?),-1)=?`)
      .bind(expires, scope.owner, scope.resource, owner, owner, owner, resource, row?.rev ?? -1).first<{ok: number}>();
    if (current?.ok !== 1 || !fresh()) return null;
    return personAskAssignmentReply.parse({ ok: true, assignment: data });
  }
  return { read, readWorkspace, put, personal, profile, assignment, app };
}

export class HomePrivateAgentVault extends WorkerEntrypoint<Env> {
  async assignment(raw: PersonAskAssignmentRequest): Promise<PersonAskAssignmentReply | null> {
    try {
      const input = personAskAssignmentRequest.parse(raw);
      return await scoped(this.env, input.owner, input.enrollment).assignment(input);
    } catch { return null; }
  }
  async profile(raw: PersonProfileRequest): Promise<PersonProfileReply | null> {
    try {
      const input = personProfileRequest.parse(raw);
      return await scoped(this.env, input.owner, input.enrollment).profile(input);
    } catch { return null; }
  }
  async app(raw: AppVaultRequest): Promise<AppRecordReply | null> {
    try {
      const input = appVaultRequest.parse(raw);
      return await scoped(this.env, input.owner, input.enrollment).app(input);
    } catch { return null; }
  }
  async personal(owner: Hex, enrollment: Hex, expires: number, cmd: PrivateRecordCommand): Promise<PrivateRecordReply | null> {
    try { return await scoped(this.env, owner, enrollment).personal(expires, cmd); } catch { return null; }
  }
  async readWorkspace(owner: Hex, id: Hex, enrollment: Hex): Promise<{ authorization: unknown; enrollment: unknown } | null> {
    try { return await scoped(this.env, owner, id).readWorkspace(enrollment); } catch { return null; }
  }
  async read(owner: Hex, id: Hex): Promise<object | null> {
    try { return await scoped(this.env, owner, id).read(); } catch { return null; }
  }
  async put(owner: Hex, id: Hex, data: object): Promise<boolean> {
    try { return await scoped(this.env, owner, id).put(data); } catch { return false; }
  }
}
