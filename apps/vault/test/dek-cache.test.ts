import { describe, it, expect } from 'vitest';
import type { DekWrapper } from '@agenticprimitives/vault';
import { cachingDekWrapper, FreshKeys } from '../src/dek-cache';

// A stub DekWrapper that counts unwrap calls and returns a deterministic DEK derived from its inputs,
// so a cache HIT (inner not called) vs MISS (inner called) is observable.
function stub() {
  let unwraps = 0;
  let generates = 0;
  const inner: DekWrapper = {
    async generateSessionDataKey(input) {
      generates++;
      void input;
      return { plaintextDataKey: new Uint8Array([9, 9]), encryptedDataKey: new Uint8Array([9]), keyId: 'k', keyVersion: '1' };
    },
    async decryptSessionDataKey(input) {
      unwraps++;
      // DEK bytes = first wrapped byte + a marker, so identical inputs yield identical output.
      return new Uint8Array([input.encryptedDataKey[0] ?? 0, 0xaa]);
    },
  };
  return { inner, get unwraps() { return unwraps; }, get generates() { return generates; } };
}

const req = (edk: number[], keyId = 'kek-A', keyVersion = '1', aad: Record<string, string> = { owner: '0xabc', resource: 'vault:x' }) => ({
  encryptedDataKey: new Uint8Array(edk),
  aadContext: aad,
  keyId,
  keyVersion,
});

describe('cachingDekWrapper', () => {
  it('memoizes an identical unwrap (2nd call is a cache hit — inner NOT called again)', async () => {
    const s = stub();
    const w = cachingDekWrapper(s.inner);
    const a = await w.decryptSessionDataKey(req([1, 2, 3]));
    const b = await w.decryptSessionDataKey(req([1, 2, 3]));
    expect(s.unwraps).toBe(1);
    expect([...a]).toEqual([...b]);
  });

  it('misses on a different wrapped DEK, keyId, keyVersion, or aad (each re-calls KMS)', async () => {
    const s = stub();
    const w = cachingDekWrapper(s.inner);
    await w.decryptSessionDataKey(req([4, 0, 0]));                                   // 1
    await w.decryptSessionDataKey(req([5, 0, 0]));                                   // 2 — different DEK
    await w.decryptSessionDataKey(req([4, 0, 0], 'kek-B'));                          // 3 — different KEK (owner)
    await w.decryptSessionDataKey(req([4, 0, 0], 'kek-A', '2'));                     // 4 — rotated KEK version
    await w.decryptSessionDataKey(req([4, 0, 0], 'kek-A', '1', { owner: '0xZ', resource: 'vault:x' })); // 5 — different aad
    expect(s.unwraps).toBe(5);
  });

  it('returns a COPY — mutating the result never corrupts a later cache hit', async () => {
    const s = stub();
    const w = cachingDekWrapper(s.inner);
    const first = await w.decryptSessionDataKey(req([7, 7, 7]));
    first.fill(0); // caller scribbles on its DEK buffer
    const second = await w.decryptSessionDataKey(req([7, 7, 7]));
    expect(s.unwraps).toBe(1);            // still a hit
    expect([...second]).toEqual([7, 0xaa]); // uncorrupted
  });

  it('never caches generateSessionDataKey (a fresh DEK per write)', async () => {
    const s = stub();
    const w = cachingDekWrapper(s.inner);
    await w.generateSessionDataKey({ aadContext: { owner: '0xabc', resource: 'vault:x' } });
    await w.generateSessionDataKey({ aadContext: { owner: '0xabc', resource: 'vault:x' } });
    expect(s.generates).toBe(2);
  });
});

describe('FreshKeys: a request asks for its writes\' data keys early (spec 466 L51)', () => {
  const to = { owner: '0xABC', resource: 'vault:x', classification: 'internal' };
  const seal = (over: Partial<typeof to> = {}) => ({ aadContext: { profile: 'agentic-delegated-vault-v1', ...to, owner: '0xabc', ...over } });

  it('gives each prepared key once, to the exact owner, record and key it was made for', async () => {
    const s = stub(), keys = new FreshKeys();
    keys.prepare(s.inner, 'kek-A', to);
    expect(s.generates).toBe(1);
    const w = keys.over(s.inner, 'kek-A');
    await w.generateSessionDataKey(seal({ resource: 'vault:y' }));            // another record: its own key
    await keys.over(s.inner, 'kek-B').generateSessionDataKey(seal());         // the binding moved to another key: its own
    expect(s.generates).toBe(3);
    await w.generateSessionDataKey(seal());                                   // the prepared one
    expect(s.generates).toBe(3);
    await w.generateSessionDataKey(seal());                                   // never given twice
    expect(s.generates).toBe(4);
  });

  it('a key that could not be made fails its own write and no other', async () => {
    const s = stub(), keys = new FreshKeys();
    keys.prepare({ ...s.inner, generateSessionDataKey: async () => { throw Error('kms_down'); } }, 'kek-A', to);
    const w = keys.over(s.inner, 'kek-A');
    await expect(w.generateSessionDataKey(seal())).rejects.toThrow('kms_down');
    await w.generateSessionDataKey(seal());
    expect(s.generates).toBe(1);
  });

  it('reads of one record at the same moment share one unwrap, and a failure is not kept', async () => {
    const s = stub(), keys = new FreshKeys();
    let down = true;
    const inner: DekWrapper = { ...s.inner, decryptSessionDataKey: async (i) => { if (down) throw Error('kms_down'); return s.inner.decryptSessionDataKey(i); } };
    const read = () => cachingDekWrapper(inner, keys.unwraps).decryptSessionDataKey(req([8, 1, 8]));
    expect((await Promise.allSettled([read(), read()])).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    down = false;
    const [a, b] = await Promise.all([read(), read()]);
    expect(s.unwraps).toBe(1);
    a!.fill(0);
    expect([...b!]).toEqual([8, 0xaa]);
  });
});
