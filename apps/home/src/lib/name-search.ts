// FINDING A PERSON BY NAME — the list of names under one root of the naming registry (`.me`: people), and a search of it.
//
// The registry lists a root's children itself (`childCount`, `getChildrenPage`, `label`): view calls, no log walk. The
// list only grows, so Home keeps what it has read and reads on from where it stopped; a count that shrank starts it
// again. A person's name is already public on the chain. What this adds is finding one by a few letters, so the route
// answers only a signed-in person, wants two letters, and returns a handful.
//
// Pure: the chain reads and the store are passed in (server/connect/name-search.ts).

export interface NameEntry { label: string; agent: string }
export interface NameIndex { root: string; count: number; names: NameEntry[] }
export interface NameReader {
  count(): Promise<number>;
  /** The children from `offset`, at most `limit`, each with its label and its owner. */
  page(offset: number, limit: number): Promise<NameEntry[]>;
}

export const NAME_PAGE = 100;
/** How many new names one request reads before it answers with what it has. */
export const NAME_READ_BUDGET = 600;
export const NAME_SEARCH_LIMIT = 8;

/** Bring the kept list up to the registry's count, within one request's budget. Same object back when nothing is new. */
export async function refreshIndex(kept: NameIndex | null, root: string, reader: NameReader): Promise<NameIndex> {
  const count = await reader.count();
  let index = kept && kept.root === root && kept.names.length <= count ? kept : { root, count: 0, names: [] };
  if (index.names.length === count && index.count === count) return index;
  const names = [...index.names];
  let read = 0;
  while (names.length < count && read < NAME_READ_BUDGET) {
    const page = await reader.page(names.length, Math.min(NAME_PAGE, count - names.length));
    if (page.length === 0) break;
    names.push(...page);
    read += page.length;
  }
  index = { root, count, names };
  return index;
}

/** The text a person typed, as a label would be written: lower case, the suffix and a leading @ dropped. */
export function searchText(raw: unknown, suffix: string): string {
  const text = String(raw ?? '').trim().toLowerCase().replace(/^@/, '');
  const bare = text.endsWith('.' + suffix) ? text.slice(0, -suffix.length - 1) : text.replace(/\.[a-z]*$/, '');
  return /^[a-z0-9-]{1,63}$/.test(bare) ? bare : '';
}

/** Names that start with the text first, then names that contain it; shorter first, then by the alphabet. */
export function searchNames(index: NameIndex, text: string, limit = NAME_SEARCH_LIMIT): NameEntry[] {
  if (text.length < 2) return [];
  const rank = (label: string) => (label === text ? 0 : label.startsWith(text) ? 1 : 2);
  return index.names
    .filter((n) => n.label && n.label.includes(text))
    .sort((a, b) => rank(a.label) - rank(b.label) || a.label.length - b.label.length || a.label.localeCompare(b.label))
    .slice(0, Math.max(1, Math.min(limit, 20)));
}
