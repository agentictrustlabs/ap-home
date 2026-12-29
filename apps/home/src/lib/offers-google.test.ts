import { expect, it } from 'vitest';
import { offersGoogle } from './private-sign-in';

const at = (over: object = {}) => offersGoogle({ listed: true, accountFirst: true, direct: false, review: false, ready: true, ...over });
it('offers Google once, and only where it works', () => {
  expect(at()).toBe(true);                    // an app's window, client set
  expect(at({ ready: false })).toBe(false);   // an app's window, no client yet
  expect(at({ direct: true })).toBe(false);   // the Home's own page has its own button
  expect(at({ review: true, ready: false })).toBe(true);
  expect(at({ accountFirst: false, direct: true, ready: false })).toBe(true); // other Homes: as listed
  expect(at({ listed: false })).toBe(false);
});
