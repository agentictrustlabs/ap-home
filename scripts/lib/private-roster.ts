import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Require the operator to select a signing roster. The public display roster must never become a signing input. */
export function privateRosterPath(path: string | undefined, variable = 'ROSTER'): string {
  if (!path?.trim()) throw new Error(`Set ${variable} to a private demo roster outside source control.`);
  const file = realpathSync(path);
  if (file === fileURLToPath(new URL('../../demo/personas.json', import.meta.url))) {
    throw new Error('The public demo roster cannot be used for signing.');
  }
  return file;
}
