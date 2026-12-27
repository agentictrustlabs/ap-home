// The status line must fit what `az vm run-command` returns (about 4 KB). A tenant with many vaults has one
// `vault-kek-…` key per vault; the line carried all of them, arrived cut and failed to parse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { commands, readStatus, statusKeyNames, statusProgram, type KmsState } from './kms.mts';

const k = { signingKey: '/k', kid: 'kid', issuer: 'https://issuer.example', audience: 'aud', tokenTtlSecs: 60,
  runtimeSigningPurposes: 'EIP712,ES256_SHA256', resourceGroup: 'rg', vm: 'vm' } as never;
const ID = 'ap1-estate';
const uuid = (n: number) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
const python = spawnSync('python3', ['--version']).status === 0;

/** The key service's status for a tenant with `vaults` vault keys, beside another tenant with its own. */
function fixture(vaults: number) {
  const own = statusKeyNames(ID).map((name, n) => ({ name, keyId: uuid(900 + n), kind: 'SIGNING' }));
  const keys = [...Array.from({ length: vaults }, (_, n) => ({ name: 'vault-kek-0x' + n.toString(16).padStart(40, '0'), keyId: uuid(n), kind: 'KEK' })), ...own];
  const caller = (subject: string, n: number, extra: object = {}) => ({ callerId: uuid(500 + n), subject, status: 'ACTIVE', ...extra });
  return { tenants: [
    { tenantId: 'other-estate', name: 'estate-' + 'b'.repeat(32), callers: [caller('other-estate-runtime', 9)],
      keys: [{ name: `${ID}-relay`, keyId: 'not-ours' }, { name: 'vault-kek-0xabc', keyId: uuid(77) }] },
    { tenantId: ID, name: 'estate-' + 'a'.repeat(32), keys, callers: [
      caller(`${ID}-vault`, 1), caller(`${ID}-runtime`, 2, { signingPurposes: ['EIP712', 'ES256_SHA256'] }), caller(`${ID}-home`, 3),
      caller(`${ID}-issuer`, 4, { signingPurposes: ['ES256_STATUS_SHA256'] }), { ...caller(`${ID}-old`, 5), status: 'REVOKED' }] },
  ] };
}
const emit = (status: object, id = ID) => {
  const r = spawnSync('python3', ['-c', statusProgram(id)], { input: JSON.stringify(status), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test('the status line for a tenant with 200 vault keys stays under 3,000 bytes and still names what the build reads', { skip: !python }, () => {
  const status = fixture(200);
  assert.ok(JSON.stringify(status).length > 20_000, 'the fixture is the size that was cut');
  const out = emit(status);
  assert.equal(out.trim().split('\n').length, 1);
  assert.ok(Buffer.byteLength(out) < 3000, `${Buffer.byteLength(out)} bytes`);
  const st: KmsState = readStatus(() => out, k, ID);
  assert.equal(st.tenant, true);
  assert.equal(st.label, 'estate-' + 'a'.repeat(32));
  assert.deepEqual(st.callers, [`${ID}-vault`, `${ID}-runtime`, `${ID}-home`, `${ID}-issuer`]);
  assert.deepEqual(st.runtime, { callerId: uuid(502), signingPurposes: ['EIP712', 'ES256_SHA256'] });
  assert.deepEqual(st.issuerPurposes, ['ES256_STATUS_SHA256']);
  // Exactly the keys the build looks up by name, each with this tenant's id for it, and no vault key.
  assert.deepEqual(Object.keys(st.keys).sort(), statusKeyNames(ID).sort());
  assert.equal(st.keys[`${ID}-relay`], uuid(900));
  assert.ok(!out.includes('vault-kek-'));
});

test('the size of the line does not depend on how many vaults the tenant holds', { skip: !python }, () => {
  assert.equal(emit(fixture(0)), emit(fixture(200)));
  assert.equal(emit(fixture(200)), emit(fixture(2000)));
});

test('an absent tenant and a tenant with none of the keys read as before', { skip: !python }, () => {
  assert.deepEqual(JSON.parse(emit({ tenants: [] }).slice(4)), { tenant: false, label: null, issuerPurposes: null, approverPurposes: null, callers: [], keys: {}, runtime: null });
  const bare = fixture(3);
  bare.tenants[1]!.keys = bare.tenants[1]!.keys.filter((x) => x.name.startsWith('vault-kek-'));
  assert.deepEqual(readStatus(() => emit(bare), k, ID).keys, {});
});

test('the status command is the key service’s status piped through that program, as one quoted argument', () => {
  const program = statusProgram(ID);
  assert.ok(!program.includes("'"), 'the program is passed inside single quotes');
  assert.ok(commands(k, ID).status.includes(`status 2>/dev/null | python3 -c '${program}'`));
  assert.throws(() => statusProgram('Not An Id'), /not an estate id/);
});
