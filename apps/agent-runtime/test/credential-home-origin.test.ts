import { describe, expect, it } from 'vitest';
import { credentialHomeOrigin } from '../src/origins';

describe('federated holder Home origin', () => {
  const home = 'https://estate.example';
  const named = 'https://mia.estate.example';
  const allowed = home + ',https://*.estate.example';
  it('keeps the holder at the pinned Home across named sessions', () => {
    expect(credentialHomeOrigin(home, named, allowed)).toBe(home);
    expect(credentialHomeOrigin(home, home, allowed)).toBe(home);
    expect(credentialHomeOrigin(undefined, named, allowed)).toBe(named);
  });
  it('refuses an invalid or unapproved pin instead of switching records', () => {
    for (const pin of ['', home + '/', home + '/credentials', home + '#token', home + '?x',
      home + ':8443', 'https://*.estate.example', 'https://user@estate.example', 'http://estate.example',
      'https://other.example']) expect(() => credentialHomeOrigin(pin, named, allowed)).toThrow();
    expect(() => credentialHomeOrigin(home, named)).toThrow();
  });
});
