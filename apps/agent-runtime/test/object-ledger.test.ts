import { describe, expect, it } from 'vitest';
import { ledgerPorts, objectLedger, LEDGER_RETENTION_SECONDS } from '../src/evidence/object-ledger.js';
import { mapStorage } from './helpers/object-storage.js';

const op = (n: string) => '0x' + n.repeat(64);

describe('the evidence Workers’ ledger over one object’s storage', () => {
  it('gives a mandate’s single use to the first attempt and to that attempt again', async () => {
    const ledger = objectLedger(mapStorage(), () => 1000);
    const use = { mandateRef: op('a'), stepNonce: op('b') };
    expect(await ledger.claim({ ...use, holder: 'one' })).toBe(true);
    expect(await ledger.claim({ ...use, holder: 'one' })).toBe(true);
    expect(await ledger.claim({ ...use, holder: 'two' })).toBe(false);
    expect(await ledger.claim({ ...use, stepNonce: op('c'), holder: 'two' })).toBe(true);
    expect(await ledger.claim({ ...use, holder: '' })).toBe(false);
  });

  it('spends every key or none', async () => {
    const storage = mapStorage();
    const ledger = objectLedger(storage, () => 1000);
    expect(await ledger.consume(['order:1', 'operation:1'])).toBe(true);
    expect(await ledger.consume(['order:2', 'operation:1'])).toBe(false);
    // The refused call spent nothing: its other key is still free.
    expect(await ledger.consume(['order:2'])).toBe(true);
    expect(await ledger.consume([])).toBe(false);
    expect(await ledger.consume(['same', 'same'])).toBe(false);
    expect(storage.alarm).not.toBeNull();
  });

  it('keeps the first value for a key while it is live, then lets a new one in', async () => {
    let now = 1000;
    const ledger = objectLedger(mapStorage(), () => now);
    expect(await ledger.kept('child')).toBeNull();
    expect(await ledger.keep('child', { wire: 1 }, 1270)).toEqual({ wire: 1 });
    expect(await ledger.keep('child', { wire: 2 }, 1270)).toEqual({ wire: 1 });
    expect(await ledger.kept('child')).toEqual({ wire: 1 });
    now = 1270;
    expect(await ledger.kept('child')).toBeNull();
    expect(await ledger.keep('child', { wire: 2 }, 1500)).toEqual({ wire: 2 });
    await expect(ledger.keep('late', 1, 1270)).rejects.toThrow('ledger_entry_expired');
  });

  it('spends a mailbox receipt for one issuance, and remembers it past the receipt’s end', async () => {
    let now = 1000;
    const ledger = objectLedger(mapStorage(), () => now);
    const jti = 'j'.repeat(22);
    expect(await ledger.claimReceipt(jti, op('1'), 1300)).toBe(true);
    expect(await ledger.claimReceipt(jti, op('1'), 1300)).toBe(true);
    expect(await ledger.claimReceipt(jti, op('2'), 1300)).toBe(false);
    now = 1400;
    expect(await ledger.claimReceipt(jti, op('2'), 1500)).toBe(false);
    for (const bad of [['short', op('1'), 2000], [jti, 'operation', 2000], [jti, op('1'), now]] as const)
      expect(await ledger.claimReceipt(bad[0], bad[1], bad[2])).toBe(false);
  });

  it('forgets what has ended and keeps what has not', async () => {
    let now = 1000;
    const storage = mapStorage();
    const ledger = objectLedger(storage, () => now);
    await ledger.consume(['spent']);
    await ledger.keep('child', 1, 1100);
    now = 1200;
    await ledger.sweep();
    expect(storage.map.size).toBe(1);
    expect(await ledger.consume(['spent'])).toBe(false);
    now = 1000 + LEDGER_RETENTION_SECONDS;
    await ledger.sweep();
    expect(storage.map.size).toBe(0);
  });

  it('serves the authority’s ports, with no handover of an attempt', async () => {
    const ports = ledgerPorts(objectLedger(mapStorage(), () => 1000));
    expect(await ports.uses.claim({ mandateRef: op('a') as never, stepNonce: op('b') as never, holder: 'one' } as never)).toBe(true);
    expect(await ports.consume('a', 'b')).toBe(true);
    expect(await ports.consume('b')).toBe(false);
    expect(await ports.receipts.claim('j'.repeat(22), op('1'), 1300)).toBe(true);
    await expect((ports.uses.release as () => Promise<unknown>)()).rejects.toThrow('evidence_attempt_is_final');
  });
});
