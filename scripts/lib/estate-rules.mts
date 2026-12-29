// The generated settings of an estate's credential Workers, in their two files (evidence/estate-rules.ts, K138): the
// wrangler file, and the rules bundled into the Worker. The steps build and read one text; only these functions know
// that it is kept in two parts.
import { existsSync, readFileSync } from 'node:fs';
import { ESTATE_RULES } from '../../apps/agent-runtime/src/evidence/estate-rule-names.ts';

const SETTINGS = /^(.*\/)?wrangler\.([a-z0-9-]+)-issuance-(signer|authority|approver)\.toml$/;
/** `<dir>/wrangler.<estate>-issuance-<role>.toml` → its rules file. */
export function rulesFileOf(settingsFile: string): { path: string; alias: string } {
  const m = SETTINGS.exec(settingsFile);
  if (!m) throw new Error(`${settingsFile} is not an estate credential Worker's settings file`);
  const alias = `./estate-rules/${m[2]}.${m[3]}.json`;
  return { path: `${m[1] ?? ''}${alias.slice(2)}`, alias };
}
const line = (name: string) => new RegExp(`^${name} = '(.*)'\\n`, 'm');

/** The whole settings text → what is written: the wrangler file without the rules, and the rules file. */
export function splitRules(whole: string, settingsFile: string): { settings: string; rules: string } {
  const rules: Record<string, unknown> = {};
  let settings = whole;
  for (const name of ESTATE_RULES) {
    const text = line(name).exec(settings)?.[1];
    if (text === undefined) continue;
    rules[name] = JSON.parse(text);
    if (JSON.stringify(rules[name]) !== text) throw new Error(`${name} does not read back as it was written`);
    settings = settings.replace(line(name), '');
  }
  if (!Object.keys(rules).length || /^\[alias\]$/m.test(settings)) throw new Error(`${settingsFile}: no rules to keep apart`);
  return { settings: `${settings.trimEnd()}\n\n[alias]\n"#estate-rules" = "${rulesFileOf(settingsFile).alias}"\n`, rules: `${JSON.stringify(rules, null, 2)}\n` };
}
/** The two files → the whole settings text. */
export function joinRules(settings: string, rules: string): string {
  if (ESTATE_RULES.some((name) => line(name).test(settings))) throw new Error('a rule is stated as a Worker variable');
  const values = JSON.parse(rules) as Record<string, unknown>;
  if (Object.keys(values).some((name) => !(ESTATE_RULES as readonly string[]).includes(name))) throw new Error('an unknown rule');
  const text = ESTATE_RULES.filter((name) => values[name] !== undefined).map((name) => `${name} = '${JSON.stringify(values[name])}'\n`).join('');
  const out = settings.replace(/\n\[alias\]\n"#estate-rules" = "[^"\n]+"\n/, '');
  if (out === settings || !/^\[vars\]\n/m.test(out)) throw new Error('the settings file does not name a rules file');
  return out.replace(/^\[vars\]\n/m, () => `[vars]\n${text}`);
}
export function readWorkerSettings(settingsFile: string): string {
  const { path } = rulesFileOf(settingsFile);
  if (!existsSync(path)) throw new Error(`${path} is missing`);
  return joinRules(readFileSync(settingsFile, 'utf8'), readFileSync(path, 'utf8'));
}
