/**
 * `stewardWireFor` — the steward's wire, from a link that may carry one.
 *
 * Until 2026-11-24 this pinned "the wire decides, not the word": a member link holding a stewardship-shaped wire
 * returned it. That was the hole in gcid #37: a workspace member's invitation hands them a `workspace → member` site
 * grant with exactly the stewardship caveat shape, so a member who put it on their link was the workspace's steward at
 * the DO. Now a member link never yields a wire, nor does any link of a person the server saw join as a member
 * (`member-mark:`). Stewardship comes back through the co-manager ceremony, which clears the mark.
 */
import { describe, it, expect } from 'vitest';

import { stewardWireFor } from './channels';

const PERSON = '0xeef5ed02e052ee221afcbbd2708919473c4e2b28';
const ORG = '0xe26157068af46629691e2ab19726bf61476e6b6c';
const WIRE = { delegator: ORG, delegate: PERSON, caveats: [] };

/** Only `AUTH_CODES.get` is reached on the KV path; `bearer` is omitted so no reconcile is attempted. */
const envWith = (link: unknown, marked = false) =>
  ({
    AUTH_CODES: {
      async get(k: string) {
        if (k === `member-mark:${PERSON}:${ORG}`) return marked ? '{"via":"test"}' : null;
        return k === `related:${PERSON}:${ORG}` && link ? JSON.stringify(link) : null;
      },
      async put() {},
    },
  }) as never;

describe('stewardWireFor', () => {
  it('returns the wire for a steward link', async () => {
    const env = envWith({ relationship: 'steward', stewardshipDelegation: WIRE });
    expect(await stewardWireFor(env, PERSON, ORG)).toEqual(WIRE);
  });

  it('returns the wire for a legacy creator link (no relationship word)', async () => {
    expect(await stewardWireFor(envWith({ stewardshipDelegation: WIRE }), PERSON, ORG)).toEqual(WIRE);
  });

  it('never returns a wire from a member link (gcid #37)', async () => {
    const env = envWith({ relationship: 'member', stewardshipDelegation: WIRE });
    expect(await stewardWireFor(env, PERSON, ORG)).toBeNull();
  });

  it('never returns a wire for a person the server saw join as a member, whatever their link says (gcid #37)', async () => {
    const env = envWith({ relationship: 'steward', stewardshipDelegation: WIRE }, true);
    expect(await stewardWireFor(env, PERSON, ORG)).toBeNull();
  });

  it('returns null when the wire is gone', async () => {
    const env = envWith({ relationship: 'steward', stewardshipDelegation: null });
    expect(await stewardWireFor(env, PERSON, ORG)).toBeNull();
  });

  it('returns null when there is no link at all', async () => {
    expect(await stewardWireFor(envWith(null), PERSON, ORG)).toBeNull();
  });

  it('does not reconcile without a bearer — a KV miss stays a miss', async () => {
    const env = envWith({ relationship: 'steward' });
    expect(await stewardWireFor(env, PERSON, ORG)).toBeNull();
  });
});
