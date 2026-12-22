// Local contract checks use only an explicit, reviewed input directory.
// The source release includes no copied contract snapshot.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function skillsCorpusRoot(gate: string): { root: string; note: string } {
  const selected = process.env.SKILLS_ROOT?.trim();
  if (!selected) throw new Error(`${gate}: set SKILLS_ROOT to an authorized contract directory`);
  const root = resolve(selected);
  if (!['skills', 'archetypes'].some((subdir) => existsSync(join(root, subdir)))) {
    throw new Error(`${gate}: expected a skills or archetypes subdirectory in SKILLS_ROOT`);
  }
  return { root, note: 'explicit SKILLS_ROOT' };
}
