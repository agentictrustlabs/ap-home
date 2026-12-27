import { describe, it, expect, beforeEach } from 'vitest';
import { peekSnapshot, keepSnapshot, mergeSnapshot, dropSnapshots } from './snapshot';

describe('the last-answer snapshot', () => {
  beforeEach(() => dropSnapshots());

  it('answers nothing for a key never kept, and for no key at all', () => {
    expect(peekSnapshot('today|t|0xa')).toBeUndefined();
    expect(peekSnapshot(null)).toBeUndefined();
    keepSnapshot(null, 1); // no key ⇒ nothing kept
    expect(peekSnapshot(null)).toBeUndefined();
  });

  it('one key never answers for another (another person, another workspace)', () => {
    keepSnapshot('today|token-a|0xorg', ['a']);
    expect(peekSnapshot('today|token-b|0xorg')).toBeUndefined();
    expect(peekSnapshot('today|token-a|0xother')).toBeUndefined();
    expect(peekSnapshot('today|token-a|0xorg')).toEqual(['a']);
  });

  it('merges each read on its own, leaving a read that never answered absent', () => {
    mergeSnapshot<{ runs?: number[]; triggers?: number[] }>('k', { runs: [1] });
    expect(peekSnapshot('k')).toEqual({ runs: [1] });
    mergeSnapshot<{ runs?: number[]; triggers?: number[] }>('k', { triggers: [] });
    expect(peekSnapshot('k')).toEqual({ runs: [1], triggers: [] });
  });

  it('is bounded: the oldest key goes first', () => {
    for (let i = 0; i < 201; i++) keepSnapshot(`k${i}`, i);
    expect(peekSnapshot('k0')).toBeUndefined();
    expect(peekSnapshot('k200')).toBe(200);
  });
});
