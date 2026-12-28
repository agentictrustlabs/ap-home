/**
 * THE CHURCH'S ROLE: the organization steward's playbook with the church faith skill added, pinned for this deployment.
 *
 * An agent runs only a playbook whose digest is in `agentic.lock.json#definitions`. A church composed by hand is refused,
 * and its agent answers "This agent has not accepted the church faith role". This composes the two parts with the shared
 * compiler, commits the snapshot and pins its digest. Run it again after `agentic-trust/org-steward` or the faith skill moves.
 *
 *   SKILLS_REPO=~/skills npx tsx scripts/pin-church-role.mts
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { definitionDigest, validateAgentHarnessDefinition, type AgentHarnessDefinitionV1 } from '@agenticprimitives/capability-claims';
import faith from '../apps/shared/src/faith-skills.json';

const { composeDefinitions } = await import(pathToFileURL(resolve(process.env.SKILLS_REPO ?? '../skills', 'packages/archetype-compiler/src/index.ts')).href);
const BASE = 'agentic-trust/org-steward', KEY = 'faith/church-steward';
const lockPath = new URL('../agentic.lock.json', import.meta.url), at = (key: string) => new URL(`../.agentic/definitions/${key}.json`, import.meta.url);
const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
const base = JSON.parse(readFileSync(at(BASE), 'utf8')) as AgentHarnessDefinitionV1;
if (definitionDigest(base) !== lock.definitions[BASE].digest) throw new Error(`${BASE}: the committed snapshot is not the pinned one`);
const pack = faith.church as unknown as AgentHarnessDefinitionV1;
const { definition, digest } = composeDefinitions({ ref: base.archetypeId, definition: base, digest: definitionDigest(base) }, [{ ref: pack.archetypeId, definition: pack, digest: definitionDigest(pack) }]);
const check = validateAgentHarnessDefinition(definition);
if (!check.ok) throw new Error(`the composed role is not valid: ${check.errors.slice(0, 5).join('; ')}`);
mkdirSync(new URL('.', at(KEY)), { recursive: true });
writeFileSync(at(KEY), `${JSON.stringify(definition, null, 2)}\n`);
if (lock.definitions[KEY]?.digest !== digest) lock.definitions[KEY] = { composedFrom: [BASE, pack.archetypeId], context: 'faith', archetype: 'church-steward', digest, version: definition.archetypeVersion, pinnedAt: new Date().toISOString() };
writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
console.log(`${KEY} ${digest} · ${definition.tools.length} tools`);
