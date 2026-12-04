// An R2 bucket in memory with the production lock rule on `audit_events/` (added, never overwritten), create-only puts
// (`onlyIf: { etagDoesNotMatch: '*' }`), and failure switches — for the audit retention tests of the vault and the runtime.
export class FakeR2 {
  objects = new Map<string, Uint8Array>();
  puts: string[] = [];
  failPut = false;
  /** the object is "stored" but reads back wrong */
  corruptGet: ((key: string) => boolean) | null = null;
  /** put reports success and stores nothing */
  dropPut = false;
  unreachable = false;
  /** list page size (R2 truncates at 1000; the fake can truncate at 1 to exercise the cursor) */
  pageSize = Infinity;
  listCalls = 0;
  gets = 0;
  /** runs just before a manifest is written (an overlapping invocation, in the review's scenario) */
  beforeManifestPut: ((key: string) => Promise<void>) | null = null;
  async put(key: string, value: string | Uint8Array, opts?: { onlyIf?: { etagDoesNotMatch?: string } }) {
    if (this.beforeManifestPut && key.startsWith('audit_events/manifests/')) { const h = this.beforeManifestPut; this.beforeManifestPut = null; await h(key); }
    // Production (observed 2026-12-04 on a bucket with the lock rule): a put over an existing key under the locked prefix is
    // refused with error 10069 BEFORE the create-only precondition is evaluated, so it does not answer null. Outside the
    // locked prefix create-only yields null on an existing key.
    if (key.startsWith('audit_events/') && this.objects.has(key)) throw new Error('put: The object is locked by the bucket policy. (10069)');
    if (opts?.onlyIf?.etagDoesNotMatch === '*' && this.objects.has(key)) return null;
    if (this.unreachable || this.failPut) throw new Error('R2 put failed (simulated)');
    // The production lock rule: objects under audit_events/ can be added, never overwritten.
    if (key.startsWith('audit_events/') && this.objects.has(key)) throw new Error('409 Conflict: object is locked');
    this.puts.push(key);
    if (this.dropPut) return {};
    this.objects.set(key, typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value));
    return {};
  }
  async head(key: string) { if (this.unreachable) throw new Error('R2 unreachable'); return this.objects.has(key) ? { key } : null; }
  async get(key: string) {
    if (this.unreachable) throw new Error('R2 unreachable');
    this.gets++;
    const b = this.objects.get(key);
    if (!b) return null;
    const out = this.corruptGet?.(key) ? Uint8Array.from(b, (x, i) => (i === 40 ? x ^ 0xff : x)) : b;
    return { arrayBuffer: async () => out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength), text: async () => new TextDecoder().decode(out) };
  }
  async list(o: { prefix?: string; cursor?: string; limit?: number }) {
    if (this.unreachable) throw new Error('R2 unreachable');
    this.listCalls++;
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(o.prefix ?? '')).sort();
    const start = o.cursor ? Number(o.cursor) : 0;
    const page = keys.slice(start, start + this.pageSize);
    const truncated = start + this.pageSize < keys.length;
    return { objects: page.map((key) => ({ key })), truncated, cursor: truncated ? String(start + this.pageSize) : undefined };
  }
  keys(prefix: string) { return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort(); }
}
