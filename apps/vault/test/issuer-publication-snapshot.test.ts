// One publication, one view of the vault (spec 466 L12; issuer-list-publisher.ts `publicationSnapshot`).
import { describe, expect, it } from 'vitest';
import { eachInOrder, INVENTORY_READS } from '../src/credential-status-store.js';
import { publicationSnapshot } from '../src/issuer-list-publisher.js';

function world() {
  const w = { time: 1_000, sequence: 2, fresh: 60_000, refuse: false, calls: { current: 0, restore: 0, release: 0 } };
  const head = () => ({ issuer: 'eip155:41:0xabc', sequence: w.sequence, count: 1, inventoryDigest: '0x' + String(w.sequence).repeat(64), freshUntilMs: w.fresh });
  const snapshot = publicationSnapshot({
    now: () => w.time,
    source: {
      current: async () => { w.calls.current++; return w.refuse ? null : head(); },
      restore: async (h) => { w.calls.restore++; if (h.sequence !== w.sequence) throw Error('status_projection_unavailable'); return [{ list: 'a', index: w.calls.restore }]; },
    },
    authorizeRelease: async (h) => { w.calls.release++; return !w.refuse && h.sequence === w.sequence && h.inventoryDigest === head().inventoryDigest; },
  });
  return { w, head, snapshot };
}

describe('the publication’s view of the vault', () => {
  it('answers each question once inside one publication, for the same head only', async () => {
    const { w, snapshot } = world();
    await snapshot.during(async () => {
      const first = (await snapshot.source.current())!;
      for (let i = 0; i < 5; i++) {
        expect(await snapshot.source.current()).toEqual(first);
        expect(await snapshot.source.restore(first)).toEqual([{ list: 'a', index: 1 }]);
        expect(await snapshot.authorizeRelease(first)).toBe(true);
      }
      expect(w.calls).toEqual({ current: 1, restore: 1, release: 1 });
      // Another head is never answered from what was kept.
      await expect(snapshot.source.restore({ ...first, sequence: 3 })).rejects.toThrow();
      expect(await snapshot.authorizeRelease({ ...first, inventoryDigest: '0x' + '9'.repeat(64) })).toBe(false);
      expect(w.calls).toEqual({ current: 1, restore: 2, release: 2 });
    });
  });

  it('keeps nothing outside a publication, nothing past the head’s own freshness, and never a refusal', async () => {
    const { w, head, snapshot } = world();
    // Outside: every call goes through. This is the read the publisher makes after signing.
    await snapshot.source.current(); await snapshot.source.current();
    expect(await snapshot.authorizeRelease(head())).toBe(true);
    expect(await snapshot.authorizeRelease(head())).toBe(true);
    expect(w.calls).toEqual({ current: 2, restore: 0, release: 2 });
    await snapshot.during(async () => {
      const first = (await snapshot.source.current())!;
      await snapshot.source.restore(first);
      // The head's freshness has passed: it is read anew, and what was kept for it is dropped.
      w.time = w.fresh;
      w.fresh += 60_000;
      const again = (await snapshot.source.current())!;
      expect(again.freshUntilMs).toBe(w.fresh);
      await snapshot.source.restore(again);
      expect(w.calls).toEqual({ current: 4, restore: 2, release: 2 });
      // A refusal is asked again every time.
      w.refuse = true; w.time = w.fresh; w.fresh += 60_000;
      expect(await snapshot.source.current()).toBeNull();
      expect(await snapshot.source.current()).toBeNull();
      expect(await snapshot.authorizeRelease(again)).toBe(false);
      expect(await snapshot.authorizeRelease(again)).toBe(false);
      expect(w.calls).toEqual({ current: 6, restore: 2, release: 4 });
    });
    // The next publication starts with nothing.
    w.refuse = false;
    await snapshot.during(async () => { await snapshot.source.current(); });
    expect(w.calls.current).toBe(7);
    await expect(snapshot.during(() => snapshot.during(async () => 1))).rejects.toThrow('publication_snapshot_busy');
  });
});

describe('an inventory read a few records at a time', () => {
  it('returns results in the items’ order, runs at most the limit at once, and fails as a whole', async () => {
    let running = 0, most = 0;
    const out = await eachInOrder(Array.from({ length: 40 }, (_, i) => i), async (i) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, (i * 7) % 5));
      running--;
      return i * 2;
    });
    expect(out).toEqual(Array.from({ length: 40 }, (_, i) => i * 2));
    expect(most).toBe(INVENTORY_READS);
    expect(await eachInOrder([], async () => 1)).toEqual([]);
    await expect(eachInOrder([1, 2, 3], async (i) => { if (i === 2) throw Error('incomplete_status_inventory'); return i; })).rejects.toThrow('incomplete_status_inventory');
  });
});
