// Negative twin for audit 2026-12-02 P3c-1: the public read picked the entry from the public catalog, then served whatever
// body the artifact record held — during (or after a failed) re-save to private, the new private bytes under the old
// public entry.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { publicLibraryRead, LIBRARY_PUBLIC_READ } from '../src/library-tools.js';

const OWNER = '0x' + 'a'.repeat(40);
const entry = { id: 'f1', kind: 'md', name: 'notes.md', contentType: 'text/markdown', version: 1, contentCommitment: '0xc1', accessPolicy: 'public', size: 5 };
const depsWith = (body: Record<string, unknown>) => ({
  readSubjectRecord: async (_o: string, rt: string) => (rt === 'content.catalog' || rt.startsWith('content.catalog') ? [entry] : rt === 'content.artifact.f1' ? body : null),
}) as never;

describe('the public read serves only the body the public entry names (audit P3c-1)', () => {
  it('a body of another version or commitment is not served under the public entry', async () => {
    const out = await publicLibraryRead(depsWith({ id: 'f1', bytesB64: btoa('PRIVATE NEW TEXT'), version: 2, commitment: '0xc2' }), OWNER, LIBRARY_PUBLIC_READ, { id: 'f1' });
    expect(JSON.stringify(out)).not.toContain('PRIVATE NEW TEXT');
    expect((out as { read?: boolean }).read).toBe(false);
  });
  it('the matching body is served', async () => {
    const out = await publicLibraryRead(depsWith({ id: 'f1', bytesB64: btoa('hello'), version: 1, commitment: '0xc1' }), OWNER, LIBRARY_PUBLIC_READ, { id: 'f1' });
    expect(JSON.stringify(out)).toContain('hello');
  });
});
