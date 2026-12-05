import { CHURCH_DESCRIBE, CHURCH_DESCRIBE_SKILL } from './church-describe.js';
import { skillsFromLabels, withMountedSkills, withRecordMountedSkills } from './host-context.js';
import { studioSkillsFor } from './studio-operations.js';

type Playbook = Parameters<typeof withRecordMountedSkills>[1];

export async function readLiveCardSkills(
  studioAvailable: boolean,
  sources: {
    labels: () => Promise<string>;
    kind: () => Promise<string | null | undefined>;
    playbook: () => Promise<Playbook>;
  },
) {
  const mounted = sources.labels().then((labels) => withMountedSkills(skillsFromLabels(labels)));
  const kind = studioAvailable
    ? sources.kind()
    : mounted.then((skills) => (skills.some((skill) => skill.id === CHURCH_DESCRIBE) ? null : sources.kind()));
  const [skills, type, playbook] = await Promise.all([mounted, kind, sources.playbook()]);

  // These layers determine the published bytes. In particular, an agent's own description
  // wins on a duplicate id regardless of which source finished first.
  const ids = new Set(skills.map((skill) => skill.id));
  if (type?.toLowerCase() === 'church' && !ids.has(CHURCH_DESCRIBE)) skills.push(CHURCH_DESCRIBE_SKILL);
  skills.push(...studioSkillsFor(type, studioAvailable).filter((skill) => !ids.has(skill.id)));
  return withRecordMountedSkills(skills, playbook);
}
