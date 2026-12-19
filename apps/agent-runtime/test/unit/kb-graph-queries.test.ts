// ap-town spec 459 — a graph store is a domain's choice. `kb.question` compiles a question into a graph query, so it
// is offered only where the estate DECLARES its town's knowledge base serves one.
import { describe, expect, it } from 'vitest';
import { kbGraphQueriesServed } from '../../src/context-wiring.js';

describe('whether the town serves generated graph queries is declared, and defaults to no', () => {
  it('unset, empty or anything but "on" is no — a base estate is never assumed to have a graph store', () => {
    for (const v of [undefined, '', 'off', 'true', '1', 'graphdb']) expect(kbGraphQueriesServed({ KB_GRAPH_QUERIES: v }), String(v)).toBe(false);
  });
  it('"on" (any case, padded) is yes', () => {
    for (const v of ['on', 'ON', ' on ']) expect(kbGraphQueriesServed({ KB_GRAPH_QUERIES: v })).toBe(true);
  });
});
