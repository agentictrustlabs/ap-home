import { expect, it } from 'vitest';
import { readsOnlyLibrary } from '../src/screen-reads.js';
const plan = (...toolIds: unknown[]) => ({ steps: toolIds.map((toolId) => ({ toolId })) });
it('is true only when every step reads a Library', () => {
  expect(readsOnlyLibrary(plan('library.file.read', 'library.files.list'))).toBe(true);
  for (const p of [plan('library.file.read', 'library.file.save'), plan('payment.send'), plan(), null, undefined, {}, { steps: 'x' }, { steps: [null] }]) expect(readsOnlyLibrary(p)).toBe(false);
});
