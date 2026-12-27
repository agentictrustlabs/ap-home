import { afterEach, describe, expect, it, vi } from 'vitest';
import { credentialDigestOf } from '@agenticprimitives/verifiable-credentials';
import { createIssuerStatusReceiptStore, type IssuerStatusReceiptOptions } from '../src/issuer-status-receipt.js';
import { sqliteAvailable, sqliteVault } from './support/sqlite-vault.js';

const owner = '0x' + 'ab'.repeat(20);
const issuer = 'eip155:41:' + owner;
const observerId = 'eip155:42:0x' + 'cd'.repeat(20);
const hash = (byte: string) => 'sha256:' + byte.repeat(64);
const observerRef = hash('a');
const observedAtMs = 1_800_000_000_123;
const issuedAt = Math.floor(observedAtMs / 1000);
const receipt = {
  type: 'IssuerStatusReadbackV1', issuer, sequence: 5, revisionDigest: hash('1'),
  listDigests: { revocation: hash('2'), suspension: hash('3'), token: hash('4') },
  issuedAt, expiresAt: issuedAt + 48 * 3600, observedAtMs,
};
const receiptDigest = credentialDigestOf(receipt);
const resource = 'vault:credential.publication:' + receiptDigest;
const binding = { issuer, observerId, sequence: 5, receiptDigest };
const record = { receipt, observerId, observerRef };
const evidence = {
  ...binding, observerRef, authenticated: true, independent: true, finalized: true,
  pending: false, observedAtMs, freshUntilMs: observedAtMs + 60_000,
};
const refused = /^status_receipt_refused$/;
const opened: ReturnType<typeof sqliteVault>[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.sqlite.close(); });

function fixture() {
  const db = sqliteVault();
  opened.push(db);
  const read = vi.spyOn(db.vault, 'readStored');
  const write = vi.spyOn(db.vault, 'writeGuarded');
  const authorize = vi.fn<IssuerStatusReceiptOptions['authorize']>(async () => true);
  const verifyObserver = vi.fn<IssuerStatusReceiptOptions['verifyObserver']>(async () => evidence);
  const now = vi.fn(() => observedAtMs + 1_000);
  const options = { vault: db.vault, owner, chainId: 41, observerId, now, authorize, verifyObserver };
  return { ...db, options, read, write, authorize, verifyObserver, now, ...createIssuerStatusReceiptStore(options) };
}

describe.skipIf(!sqliteAvailable)('retaining independent issuer readback observations', () => {
  it('retains only the exact public observation and approved evidence reference in the encrypted issuer vault', async () => {
    const { retain, options, read, write, authorize, verifyObserver, sqlite } = fixture();
    const input = structuredClone(receipt);
    const submitted = retain(input);
    input.listDigests.token = hash('9');
    expect(await submitted).toBe('recorded');
    expect(authorize.mock.calls).toEqual([
      [{ ...binding, resource, phase: 'read' }], [{ ...binding, resource, phase: 'write' }],
    ]);
    expect(verifyObserver.mock.calls).toEqual([[binding], [binding]]);
    expect(read.mock.calls).toEqual([[owner, resource]]);
    expect(write.mock.calls).toEqual([[owner, resource, record, { expectRev: -1 }]]);
    const row = sqlite.prepare('SELECT * FROM vault_objects').get();
    expect(row?.rev).toBe(0);
    for (const privateValue of [observerId, observerRef, receipt.revisionDigest])
      expect(JSON.stringify(row)).not.toContain(privateValue);
    expect(await options.vault.readStored(owner, resource)).toEqual({ data: record, deleted: false, rev: 0 });
    expect(await createIssuerStatusReceiptStore(options).retain(receipt)).toBe('duplicate');
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('pins a nonzero issuer and an independent observer account', () => {
    const { options } = fixture();
    for (const bad of [
      { owner: '0x0' }, { owner: '0x' + '0'.repeat(40) }, { chainId: 0 }, { chainId: 1.25 },
      { observerId: issuer }, { observerId: 'eip155:42:' + owner }, { observerId: 'eip155:42:0x' + '0'.repeat(40) },
      { observerId: 'local' }, { observerId: observerId.replace('42', '042') }, { observerId: observerId.toUpperCase() },
    ]) expect(() => createIssuerStatusReceiptStore({ ...options, ...bad })).toThrow(refused);
  });

  it('rejects private fields, invalid clocks, wrong subjects, incomplete observations and noncanonical digests', async () => {
    const { retain, authorize, read, write } = fixture();
    const bad = [
      { type: 'other' }, { issuer: 'eip155:42:' + owner }, { issuer: observerId }, { issuer: issuer.toUpperCase() },
      { sequence: 0 }, { sequence: 1.25 }, { sequence: '5' }, { revisionDigest: 'sha256:' + 'A'.repeat(64) },
      { revisionDigest: receiptDigest }, { proof: 'untrusted' }, { holder: 'personal' }, { observerId },
      { listDigests: { ...receipt.listDigests, token: null } }, { listDigests: { ...receipt.listDigests, index: 1 } },
      { listDigests: { ...receipt.listDigests, token: receipt.revisionDigest } }, { listDigests: { token: hash('4') } },
      { issuedAt: issuedAt + 1 }, { issuedAt: issuedAt - 0.1 }, { expiresAt: issuedAt + 48 * 3600 + 1 },
      { expiresAt: issuedAt }, { expiresAt: issuedAt + 1 }, { observedAtMs: observedAtMs + 1_001 },
      { observedAtMs: issuedAt * 1000 - 1 }, { observedAtMs: observedAtMs + 0.5 },
    ];
    for (const part of bad) await expect(retain({ ...receipt, ...part })).rejects.toThrow(refused);
    expect(authorize).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses local receipts, pending or conflicting evidence and unavailable grants before touching the vault', async () => {
    const { retain, authorize, verifyObserver, read, write } = fixture();
    authorize.mockResolvedValueOnce(false);
    await expect(retain(receipt)).rejects.toThrow(refused);
    expect(verifyObserver).not.toHaveBeenCalled();
    verifyObserver.mockResolvedValueOnce(null).mockRejectedValueOnce(Error('private diagnostics'));
    await expect(retain(receipt)).rejects.toThrow(refused);
    await expect(retain(receipt)).rejects.toThrow(refused);
    for (const part of [
      { authenticated: false }, { independent: false }, { pending: true }, { finalized: false },
      { issuer: observerId }, { observerId: issuer }, { sequence: 6 }, { observerRef: 'local' },
      { receiptDigest: credentialDigestOf({ different: true }) }, { observedAtMs: observedAtMs - 1 },
      { observedAtMs: observedAtMs + 1_001 }, { freshUntilMs: observedAtMs + 1_000 },
      { freshUntilMs: observedAtMs + 300_001 },
    ]) {
      verifyObserver.mockResolvedValueOnce({ ...evidence, ...part });
      await expect(retain(receipt)).rejects.toThrow(refused);
    }
    await expect(retain({ ...receipt, revisionDigest: hash('e') })).rejects.toThrow(refused);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('rechecks live write entitlement, current finality, stable reference and deadlines at the insert', async () => {
    const { retain, write, authorize, verifyObserver, now } = fixture();
    authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(retain(receipt)).rejects.toThrow(refused);
    for (const part of [{ pending: true }, { sequence: 6 }, { observerRef: hash('b') }]) {
      verifyObserver.mockResolvedValueOnce(evidence).mockResolvedValueOnce({ ...evidence, ...part });
      await expect(retain(receipt)).rejects.toThrow(refused);
    }
    now.mockReturnValueOnce(observedAtMs + 500).mockReturnValueOnce(observedAtMs + 1_001);
    await expect(retain(receipt)).rejects.toThrow(refused);
    verifyObserver.mockResolvedValueOnce(evidence).mockImplementationOnce(async () => {
      now.mockReturnValue(evidence.freshUntilMs);
      return { ...evidence, freshUntilMs: evidence.freshUntilMs + 1_000 };
    });
    await expect(retain(receipt)).rejects.toThrow(refused);
    now.mockReturnValue(observedAtMs + 300_000);
    await expect(retain(receipt)).rejects.toThrow(refused);
    expect(write).not.toHaveBeenCalled();
  });

  it('allows only one racing insertion and refuses changed evidence, tombstones and rewritten records', async () => {
    const { retain, vault, verifyObserver, sqlite } = fixture();
    expect((await Promise.all([retain(receipt), retain(receipt)])).sort()).toEqual(['duplicate', 'recorded']);
    expect(sqlite.prepare('SELECT rev FROM vault_objects').get()?.rev).toBe(0);
    verifyObserver.mockResolvedValueOnce({ ...evidence, observerRef: hash('b') });
    await expect(retain(receipt)).rejects.toThrow(refused);
    await vault.write({ owner, resource, data: record });
    await expect(retain(receipt)).rejects.toThrow(refused);
    await vault.tombstone(owner, resource);
    await expect(retain(receipt)).rejects.toThrow(refused);
    expect(await vault.revOf(owner, resource)).toBe(-2);
  });

  it('keeps fresh observations at the same sequence, then refuses a prior sequence even on retry', async () => {
    const { retain, verifyObserver, sqlite } = fixture();
    const resigned = { ...receipt, revisionDigest: hash('5') };
    const next = { ...receipt, sequence: 6, revisionDigest: hash('6') };
    for (const r of [receipt, resigned, next]) {
      verifyObserver.mockResolvedValue({ ...evidence, sequence: r.sequence, receiptDigest: credentialDigestOf(r) });
      expect(await retain(r)).toBe('recorded');
    }
    verifyObserver.mockResolvedValue(evidence);
    await expect(retain(receipt)).rejects.toThrow(refused);
    expect(sqlite.prepare('SELECT count(*) AS n FROM vault_objects').get()?.n).toBe(3);
  });
});
