import { describe, it, expect } from 'vitest';
import { refreshIndex, searchNames, searchText, NAME_READ_BUDGET, type NameEntry, type NameReader } from './name-search';

const people = (n: number): NameEntry[] => Array.from({ length: n }, (_, i) => ({ label: 'person' + i, agent: '0x' + i.toString(16).padStart(40, '0') }));
const readerOf = (all: NameEntry[], calls: number[] = []): NameReader => ({
  count: async () => all.length,
  page: async (offset, limit) => { calls.push(offset); return all.slice(offset, offset + limit); },
});

describe('the list of names', () => {
  it('reads every name, then only the new ones', async () => {
    const all = people(250), calls: number[] = [];
    const first = await refreshIndex(null, 'me', readerOf(all, calls));
    expect(first.names).toHaveLength(250);
    expect(calls).toEqual([0, 100, 200]);
    calls.length = 0;
    expect(await refreshIndex(first, 'me', readerOf(all, calls))).toBe(first);
    expect(calls).toEqual([]);
    const more = [...all, { label: 'newcomer', agent: '0x' + 'f'.repeat(40) }];
    const second = await refreshIndex(first, 'me', readerOf(more, calls));
    expect(calls).toEqual([250]);
    expect(second.names.at(-1)?.label).toBe('newcomer');
  });
  it('stops at one request’s budget and goes on from there', async () => {
    const all = people(NAME_READ_BUDGET + 150);
    const first = await refreshIndex(null, 'me', readerOf(all));
    expect(first.names).toHaveLength(NAME_READ_BUDGET);
    expect((await refreshIndex(first, 'me', readerOf(all))).names).toHaveLength(all.length);
  });
  it('starts again for another root or a count that shrank', async () => {
    const first = await refreshIndex(null, 'me', readerOf(people(5)));
    expect((await refreshIndex(first, 'me', readerOf(people(3)))).names).toHaveLength(3);
    expect((await refreshIndex(first, 'org', readerOf(people(2)))).root).toBe('org');
  });
});

describe('searching names', () => {
  const index = { root: 'me', count: 5, names: ['rich', 'richard', 'aldrich', 'ryan', ''].map((label) => ({ label, agent: '0x' + '1'.repeat(40) })) };
  it('wants two letters', () => { expect(searchNames(index, 'r')).toEqual([]); });
  it('puts the exact name first, then names that start with the text, then names that contain it', () => {
    expect(searchNames(index, 'rich').map((n) => n.label)).toEqual(['rich', 'richard', 'aldrich']);
    expect(searchNames(index, 'ry').map((n) => n.label)).toEqual(['ryan']);
  });
  it('returns a handful', () => { expect(searchNames({ ...index, names: people(50) }, 'person')).toHaveLength(8); });
  it('reads what a person typed as a label', () => {
    expect(searchText(' @Rich.me ', 'me')).toBe('rich');
    expect(searchText('rich.', 'me')).toBe('rich');
    expect(searchText('rich@example.org', 'me')).toBe('');
    expect(searchText('', 'me')).toBe('');
  });
});
