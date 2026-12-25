// The estate's status-revision key at the key service (Ring 0 spec 465 §6.2.3): one P-256 key whose purpose is the
// publication key id, and one dedicated caller that can sign with it under ES256_STATUS_REVISION_SHA256 only. The
// key service refuses a revision signature from any caller shaped otherwise (faithkms `status_revision.rs`), so the
// plan is tested against that rule: exactly one signing purpose, one key purpose, one audience, four operations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commands, ensureRevisionVault, mintEstateToken, revisionKeyId, revisionKeyName, statusKeyNames, statusProgram,
  ISSUER_SIGNING_PURPOSES, REVISION_KEY_SUFFIXES, REVISION_SIGNING_PURPOSES, type CvmRun } from './kms.mts';

const k = { config: '/etc/akcs/akcs.toml', signingKey: '/k', kid: 'kid', issuer: 'https://issuer.example', audience: 'aud', tokenTtlSecs: 60,
  runtimeSigningPurposes: 'EIP712,ES256_SHA256', resourceGroup: 'rg', vm: 'vm' } as never;
const ID = 'ap1-estate', LABEL = 'estate-' + 'a'.repeat(32);
const flag = (command: string, name: string) => command.match(new RegExp(`--${name} ("[^"]*"|\\S+)`))?.[1];

test('the revision key is P-256 and its purpose is the publication key id', () => {
  const c = commands(k, ID).createRevisionKey;
  assert.equal(revisionKeyId(ID), 'issuer-publication:ap1-estate-connect-1');
  assert.equal(flag(c, 'purpose'), revisionKeyId(ID));
  assert.equal(flag(c, 'name'), revisionKeyName(ID));
  assert.equal(flag(c, 'kind'), 'SIGNING');
  assert.equal(flag(c, 'algorithm'), 'P256');
  assert.equal(flag(c, 'tenant-id'), ID);
  assert.match(revisionKeyName(ID), /^[a-z][a-z0-9-]+$/);
  assert.ok(statusKeyNames(ID).includes(revisionKeyName(ID)), 'the build reads its key id from the status line');
  assert.deepEqual(REVISION_KEY_SUFFIXES, ['issuer-publication-connect-1']);
  assert.throws(() => revisionKeyId('Not An Id'));
});

test('the revision caller is dedicated: one signing purpose, one key purpose, one audience, and no other operation', () => {
  const c = commands(k, ID).bindRevision;
  assert.equal(flag(c, 'subject'), `${ID}-issuer-revision`);
  assert.equal(flag(c, 'signing-purposes'), 'ES256_STATUS_REVISION_SHA256');
  assert.equal(flag(c, 'purposes'), revisionKeyId(ID));
  assert.equal(flag(c, 'audiences'), revisionKeyId(ID));
  // The key service refuses the caller if it holds any operation outside these four.
  assert.deepEqual(flag(c, 'operations')!.split(',').sort(), ['key-public-key', 'key-read', 'key-sign', 'status']);
  // Separation: the caller that signs lists is another subject with another purpose, and holds no revision purpose.
  const lists = commands(k, ID).bindIssuer;
  assert.equal(flag(lists, 'subject'), `${ID}-issuer`);
  assert.equal(flag(lists, 'signing-purposes'), ISSUER_SIGNING_PURPOSES);
  assert.notEqual(REVISION_SIGNING_PURPOSES, ISSUER_SIGNING_PURPOSES);
  assert.ok(!flag(lists, 'purposes')!.includes(revisionKeyId(ID)));
});

/** A key service that keeps what the commands create, and answers the status line the build reads. */
function service(start: { keys?: Record<string, string>; callers?: string[]; revisionPurposes?: string[] | null; refuseBind?: boolean } = {}) {
  const state = { keys: { ...start.keys }, callers: [...(start.callers ?? [])], revisionPurposes: start.revisionPurposes ?? null as string[] | null };
  const ran: string[] = [];
  const c = commands(k, ID, ID, LABEL);
  const run: CvmRun = (script) => {
    if (script === c.createRevisionKey) { ran.push('create-key'); state.keys[revisionKeyName(ID)] = '00000000-aaaa-4bbb-8ccc-000000000042'; return '{}'; }
    if (script === c.bindRevision) {
      ran.push('bind-caller');
      if (start.refuseBind) return 'error: caller profile refused';
      state.callers.push(`${ID}-issuer-revision`); state.revisionPurposes = [REVISION_SIGNING_PURPOSES];
      return '{}';
    }
    if (script.includes('mint-token')) { ran.push('mint ' + flag(script, 'subject')); return 'aaa.bbb.ccc\n'; }
    return 'KMS ' + JSON.stringify({ tenant: true, label: LABEL, issuerPurposes: [ISSUER_SIGNING_PURPOSES], revisionPurposes: state.revisionPurposes,
      callers: state.callers, keys: state.keys, runtime: null }) + '\n';
  };
  return { run, ran, state };
}

test('ensureRevisionVault creates the key and binds the caller once, and changes nothing on a second run', () => {
  const s = service();
  const first = ensureRevisionVault(s.run, k, ID, LABEL);
  assert.deepEqual(first, { keyId: '00000000-aaaa-4bbb-8ccc-000000000042', publicationKeyId: revisionKeyId(ID), caller: true });
  assert.deepEqual(s.ran, ['create-key', 'bind-caller']);
  assert.deepEqual(ensureRevisionVault(s.run, k, ID, LABEL), first);
  assert.deepEqual(s.ran, ['create-key', 'bind-caller']);
});

test('a caller the key service would not bind, or one bound with other purposes, is reported and not rebound', () => {
  const refused = service({ refuseBind: true });
  const out = ensureRevisionVault(refused.run, k, ID, LABEL);
  assert.equal(out.caller, false);
  const wide = service({ keys: { [revisionKeyName(ID)]: 'k1' }, callers: [`${ID}-issuer-revision`], revisionPurposes: [REVISION_SIGNING_PURPOSES, ISSUER_SIGNING_PURPOSES] });
  const blocked = ensureRevisionVault(wide.run, k, ID, LABEL);
  assert.equal(blocked.caller, false);
  assert.match((blocked as { blocked: string }).blocked, /exactly ES256_STATUS_REVISION_SHA256/);
  assert.deepEqual(wide.ran, []);
  // Another estate's request is not this tenant's owner.
  assert.throws(() => ensureRevisionVault(service().run, k, ID, 'estate-' + 'b'.repeat(32)), /did not confirm/);
});

test('a token is minted for the revision caller only while it holds exactly its one purpose', () => {
  const s = service({ keys: { [revisionKeyName(ID)]: 'k1' }, callers: [`${ID}-issuer-revision`], revisionPurposes: [REVISION_SIGNING_PURPOSES] });
  assert.equal(mintEstateToken(s.run, k, ID, LABEL, `${ID}-issuer-revision`), 'aaa.bbb.ccc');
  s.state.revisionPurposes = [REVISION_SIGNING_PURPOSES, 'ES256_SHA256'];
  assert.throws(() => mintEstateToken(s.run, k, ID, LABEL, `${ID}-issuer-revision`), /only the revision signing purpose/);
  assert.throws(() => mintEstateToken(service().run, k, ID, LABEL, `${ID}-issuer-revision`), /Revision caller|Unbound/);
});

test('the status program reports the revision caller’s purposes and holds no single quote', () => {
  const program = statusProgram(ID);
  assert.ok(!program.includes("'"));
  assert.match(program, /"revisionPurposes"/);
  assert.match(program, new RegExp(`"${ID}-issuer-revision"`));
});
