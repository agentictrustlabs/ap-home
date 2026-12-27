// Ring 0 spec 466 L37. WHICH objects are beside the chain. A location hint is a wish for a region the size of half a
// continent: three objects asked for "wnam" answered from San Jose, Denver and Dallas, 80 to 250 ms from the same chain.
// Once made, an object stays where it is. So an estate names the ones it has measured: `wnam:4,7,9` is region `wnam`,
// objects 4, 7 and 9. Without a list the first four are used, wherever they landed.
//
// A wrong or outdated list costs time and nothing else: every object runs the same code with the same bindings.
const HINTS: ReadonlySet<string> = new Set(['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'oc', 'afr', 'me']);
export interface NearObjects { hint: string | null; numbers: readonly number[] }

export function nearObjects(setting: string | undefined, what: string): NearObjects {
  const [hint = '', list, ...rest] = (setting ?? '').trim().split(':');
  const numbers = list === undefined ? [0, 1, 2, 3] : list.split(',').map((n) => (/^\d{1,3}$/.test(n) ? Number(n) : -1));
  if ((hint && !HINTS.has(hint)) || rest.length || (list !== undefined && !hint) || numbers.some((n) => n < 0) || new Set(numbers).size !== numbers.length)
    throw new Error(`${what} is not a location`);
  return { hint: hint || null, numbers };
}

/** Where this object runs, as the data centre's three letters: read when an operator chooses the list, never on a request. */
export async function whereAmI(): Promise<string> {
  const res = await fetch('https://www.cloudflare.com/cdn-cgi/trace');
  return /^colo=([A-Z]{3})$/m.exec(await res.text())?.[1] ?? 'unknown';
}
