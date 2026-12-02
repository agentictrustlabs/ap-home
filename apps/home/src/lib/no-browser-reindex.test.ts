// (audit P9-3) The indexer has no public hostname and requires a bearer; the browser must not call it.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(n)) out.push(p);
  }
  return out;
}

describe('no browser reindex (audit P9-3)', () => {
  const root = join(__dirname, '..');
  it('lib/reindex.ts is gone', () => {
    expect(existsSync(join(__dirname, 'reindex.ts'))).toBe(false);
  });
  it('no source references requestReindex or POSTs the indexer /project', () => {
    const self = join(__dirname, 'no-browser-reindex.test.ts');
    const offenders = walk(root).filter((f) => f !== self).filter((f) => {
      const s = readFileSync(f, 'utf8');
      return /requestReindex|lib\/reindex|DISCOVERY_INDEX_URL/.test(s);
    });
    expect(offenders).toEqual([]);
  });
});
