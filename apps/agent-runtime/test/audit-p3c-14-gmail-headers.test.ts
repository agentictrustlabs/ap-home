// Negative twin for audit 2026-12-02 P3c-14: To, Cc and Subject were joined into the raw message with CRLF unchecked, so
// a value carrying a line break added headers (a Bcc) the structured fields never showed.
import { describe, it, expect } from 'vitest';
import { mimeHeaderLines } from '../src/connectors/google-gmail.js';

describe('a mail header field is one line (audit P3c-14)', () => {
  it('a CR or LF in to, cc or subject is refused; plain values pass', () => {
    expect(() => mimeHeaderLines({ to: 'alice@x.org\r\nBcc: eve@evil.example', subject: 's' })).toThrow(/line break/);
    expect(() => mimeHeaderLines({ to: 'alice@x.org', subject: 'hi\nBcc: eve@evil.example' })).toThrow(/line break/);
    expect(() => mimeHeaderLines({ to: 'alice@x.org', subject: 's', cc: 'b@x.org\rX: y' })).toThrow(/line break/);
    expect(mimeHeaderLines({ to: 'alice@x.org', subject: 'hello', cc: 'b@x.org' })[0]).toBe('To: alice@x.org');
  });
});
