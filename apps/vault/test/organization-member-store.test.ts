// Spec 470 §7. Exercise the exact vault adapter and atomic create statement over local SQLite.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MIN_STATUS_LIST_ENTRIES } from '@agenticprimitives/verifiable-credentials';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import { reservedIssuerResource } from '../src/credential-status-store.js';
import { organizationMemberStore } from '../src/organization-member-store.js';
import { sqliteAvailable, sqliteVault, vaultTools } from './support/sqlite-vault.js';

const owner = '0x' + 'ab'.repeat(20);
const agreementDigest = accountDigest({ agreement: 'church' });
const reservation = accountDigest({ reservation: 'synthetic' });
const signed = 'signed:' + reservation;
const keys = ['allocation:' + reservation, signed, 'batch:1800000000'];
const recordType = (key: string) => 'credential.publication:organization:' + agreementDigest + ':' + key;
const path = (key: string) => 'vault:' + recordType(key);
const artifact = { credential: 'sealed-test-credential', nested: { receipt: 'private-receipt' } };
const close: (() => void)[] = [];
afterEach(() => { while (close.length) close.pop()!(); });

function fixture() {
  const { vault, sqlite } = sqliteVault();
  close.push(() => sqlite.close());
  const allow = vi.fn<Parameters<typeof organizationMemberStore>[0]['allow']>(async () => true);
  const ports = { vault, owner, agreementDigest, allow };
  const open = () => organizationMemberStore(ports);
  return { vault, sqlite, allow, ports, open, station: open() };
}

describe.skipIf(!sqliteAvailable)('private organization issuance artifacts', () => {
  it.each(keys)('keeps %s encrypted and accessible only through the scoped station', async key => {
    const { station, allow, vault, sqlite, open } = fixture();
    let stored: object;
    if (key.startsWith('allocation:')) {
      stored = await station.allocation({ reservation, bindingDigest: accountDigest({ operation: 'allocation' }),
        slots: { revocation: 35, suspension: 71 } });
    } else {
      expect(await station.read(key)).toBeNull();
      await station.create(key, artifact);
      stored = artifact;
    }
    expect(await open().read(key)).toEqual(stored);
    expect(allow.mock.calls).toEqual([[owner, path(key), 'read'], [owner, path(key), 'create'], [owner, path(key), 'read']]);
    const row = sqlite.prepare('SELECT * FROM vault_objects').get();
    expect(row).toMatchObject({ owner_address: owner, resource: path(key), rev: 0 });
    const hidden = 'salt' in stored ? [stored.salt] : [artifact.credential, artifact.nested.receipt];
    for (const value of hidden) expect(JSON.stringify(row)).not.toContain(value);

    const ordinary = vaultTools(vault, owner);
    const type = recordType(key);
    await ordinary('set_vault_record', { recordType: 'notes', data: { visible: true } });
    expect((await ordinary('get_vault_record', { recordType: type })).body.data).toBeNull();
    expect((await ordinary('get_vault_records', { recordTypes: [type, 'notes'] })).body.records)
      .toEqual({ [type]: null, notes: { visible: true } });
    expect((await ordinary('get_catalog_records', { recordTypes: [type] })).body.ok).toBe(false);
    for (const data of [{ replacement: true }, null]) {
      expect((await ordinary('set_vault_record', { recordType: type, data })).body)
        .toMatchObject({ ok: false, error: 'status_history_reserved' });
    }
    // The list handler applies this same exclusion before returning record types and timestamps.
    const refs = await vault.list(owner);
    expect(refs.filter(r => !reservedIssuerResource(r.resource)).map(r => r.resource)).toEqual(['vault:notes']);
    expect(await open().read(key)).toEqual(stored);
  });

  it('requires a fresh grant for reads, creates and conflict reconciliation', async () => {
    const { station, vault, allow } = fixture();
    const read = vi.spyOn(vault, 'readStored');
    const write = vi.spyOn(vault, 'writeGuarded');
    allow.mockResolvedValue(false);
    await expect(station.read(signed)).rejects.toThrow();
    await expect(station.create(signed, artifact)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    allow.mockImplementation(async (_owner, _path, action) => action === 'create');
    await station.create(signed, artifact);
    await expect(station.create(signed, artifact)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(allow).toHaveBeenLastCalledWith(owner, path(signed), 'read');
    allow.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(station.read(signed)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });

  it('recovers a dropped acknowledgment only by comparing the exact committed artifact', async () => {
    const { station, vault, open } = fixture();
    const write = vault.writeGuarded.bind(vault);
    vi.spyOn(vault, 'writeGuarded').mockImplementationOnce(async (...args) => {
      await write(...args);
      throw Error('lost acknowledgment');
    });
    await expect(station.create(signed, artifact)).rejects.toThrow();
    await open().create(signed, { nested: { ...artifact.nested }, credential: artifact.credential });
    await expect(open().create(signed, { ...artifact, nested: { receipt: 'changed' } })).rejects.toThrow();
    expect(await vault.revOf(owner, path(signed))).toBe(0);
    expect(await open().read(signed)).toEqual(artifact);
  });

  it('serializes competing cold creators and converges identical retries on the winning bytes', async () => {
    const { open, vault } = fixture();
    const inputs = [artifact, { ...artifact, credential: 'different' }];
    const answers = await Promise.allSettled(inputs.map(value => open().create(signed, value)));
    expect(answers.filter(a => a.status === 'fulfilled')).toHaveLength(1);
    const winner = inputs[answers.findIndex(a => a.status === 'fulfilled')]!;
    expect(await open().read(signed)).toEqual(winner);
    await Promise.all([open().create(signed, winner), open().create(signed, winner)]);
    expect(await vault.revOf(owner, path(signed))).toBe(0);
  });

  it('isolates issuers and agreements and distinguishes a tombstone from absence', async () => {
    const { station, vault, ports, open } = fixture();
    await station.create(signed, artifact);
    expect(await organizationMemberStore({ ...ports, owner: '0x' + 'cd'.repeat(20) }).read(signed)).toBeNull();
    expect(await organizationMemberStore({ ...ports, agreementDigest: reservation }).read(signed)).toBeNull();
    await vault.tombstone(owner, path(signed));
    await expect(open().read(signed)).rejects.toThrow();
    await expect(open().create(signed, artifact)).rejects.toThrow();
    expect(await vault.revOf(owner, path(signed))).toBe(-2);
  });

  it.each(['key', 'agreement', 'digest', 'missing artifact'])('withholds a stored record with invalid %s', async cause => {
    const { vault, open } = fixture();
    const data = { key: signed, agreementDigest, digest: accountDigest(artifact), artifact };
    if (cause === 'key') data.key = 'batch:100';
    if (cause === 'agreement') data.agreementDigest = reservation;
    if (cause === 'digest') data.digest = reservation;
    if (cause === 'missing artifact') Object.assign(data, { artifact: null });
    await vault.write({ owner, resource: path(signed), data });
    await expect(open().read(signed)).rejects.toThrow();
    await expect(open().create(signed, artifact)).rejects.toThrow();
  });

  it('rejects malformed issuer settings and out-of-family operations before checking a grant', async () => {
    const { ports, allow, station } = fixture();
    for (const change of [{ owner: '0x' + '0'.repeat(40) }, { owner: owner.toUpperCase() }, { agreementDigest: '0x' + '0'.repeat(64) }])
      expect(() => organizationMemberStore({ ...ports, ...change })).toThrow();
    for (const key of ['batch:0', 'batch:01', 'batch:1:2', 'batch:1234567890123', 'signed:0x' + '0'.repeat(64),
      'allocation:' + owner, 'delivery:' + reservation, path(signed)]) {
      await expect(station.read(key)).rejects.toThrow();
      await expect(station.create(key, artifact)).rejects.toThrow();
    }
    expect(allow).not.toHaveBeenCalled();
  });

  it('propagates storage outages without turning them into absence or a successful retry', async () => {
    const { station, vault } = fixture();
    vi.spyOn(vault, 'readStored').mockRejectedValueOnce(new Error('reader unavailable'));
    await expect(station.read(signed)).rejects.toThrow();
    vi.spyOn(vault, 'writeGuarded').mockRejectedValueOnce(new Error('writer unavailable'));
    await expect(station.create(signed, artifact)).rejects.toThrow();
    expect(await station.read(signed)).toBeNull();
  });

  it('refuses invalid artifacts and takes a detached snapshot before the grant check', async () => {
    const { allow, station, vault } = fixture();
    for (const value of [null, {}, [], false, 'artifact']) await expect(station.create(signed, value as object)).rejects.toThrow();
    expect(await vault.revOf(owner, path(signed))).toBe(-1);
    const pending = structuredClone(artifact);
    allow.mockImplementationOnce(async () => {
      pending.nested.receipt = 'changed during authorization';
      return true;
    });
    await station.create(signed, pending);
    expect(await station.read(signed)).toEqual(artifact);
  });

  it('rejects an indeterminate read and a rewritten row, even if the payload is identical', async () => {
    const { station, vault } = fixture();
    vi.spyOn(vault, 'readStored').mockResolvedValueOnce(undefined as never);
    await expect(station.read(signed)).rejects.toThrow();
    await station.create(signed, artifact);
    const row = await vault.readStored(owner, path(signed));
    expect(row?.rev).toBe(0);
    await vault.write({ owner, resource: path(signed), data: row!.data });
    expect(await vault.revOf(owner, path(signed))).toBe(1);
    await expect(station.read(signed)).rejects.toThrow();
    await expect(station.create(signed, artifact)).rejects.toThrow();
  });

  it('converges on one salt when two independent allocations race and refuses changed bindings or slots', async () => {
    const { open, vault, allow, sqlite } = fixture();
    const slots = { revocation: 0, suspension: MIN_STATUS_LIST_ENTRIES - 1 };
    const id = { reservation, bindingDigest: accountDigest({ approval: 'exact' }), slots };
    // Both requests must see absence before either reaches its atomic write.
    let creates = 0;
    let resume!: () => void;
    const start = new Promise<void>(resolve => { resume = resolve; });
    allow.mockImplementation(async (_owner, _path, action) => {
      if (action === 'create') {
        if (++creates === 2) resume();
        await start;
      }
      return true;
    });
    const [a, b] = await Promise.all([open().allocation(id), open().allocation(id)]);
    expect(creates).toBe(2);
    expect(a).toEqual(b);
    expect(a).toEqual({ slots, bindingDigest: id.bindingDigest, salt: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    expect(await open().allocation(id)).toEqual(a);
    expect(await vault.revOf(owner, path('allocation:' + reservation))).toBe(0);
    expect(JSON.stringify(sqlite.prepare('SELECT * FROM vault_objects').all())).not.toContain(a.salt);
    for (const change of [{ bindingDigest: agreementDigest }, { slots: { ...slots, revocation: 1 } },
      { slots: { ...slots, suspension: 2 } }, { slots: { ...slots, revocation: -1 } },
      { slots: { ...slots, suspension: MIN_STATUS_LIST_ENTRIES } }]) {
      await expect(open().allocation({ ...id, ...change })).rejects.toThrow();
    }
    expect(await open().allocation(id)).toEqual(a);
  });
});
