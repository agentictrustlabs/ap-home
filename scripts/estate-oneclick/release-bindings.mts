// THE ESTATE'S RELEASE BINDINGS, staged from its declaration (scripts/estate-shape.mts `ReleaseBindings`).
//
// A credential release binds private Workers and public pins on an estate's runtime. They are never copied from a
// sibling (env-blocks.mts), so they were once added to the live Worker by the release's own upload and existed nowhere
// in this tree: a plain `wrangler deploy --env <id>` then removed them. The declaration now names them, and this
// writes them into the estate's own `[env.<id>]` block of the runtime's wrangler.toml, so the block is what is live.
//
// Pure: text in, text out. Idempotent. A declared variable replaces a different value (the declaration decides it); a
// service binding that names another Worker stops the build, as every other staged binding does.
import { bareBlock } from './estate-membership.mts';
import { releaseBindingFindings, type EstateDeclaration, type ReleaseBindings } from '../estate-shape.mts';

const ID = /^[a-z][a-z0-9-]{1,30}$/;
function need(ok: unknown, why: string): asserts ok { if (!ok) throw Error(why); }
const sectionsOf = (source: string) => source.split(/(?=^\s*\[)/m);
const tomlLine = (key: string, value: string) => `${key} = ${value.includes('"') ? `'${value}'` : `"${value}"`}`;

/** The declaration's release bindings, checked. Throws on the first thing wrong: nothing is staged from a bad one. */
export function declaredReleaseBindings(d: Pick<EstateDeclaration, 'id' | 'town' | 'homeHost' | 'homeProvider' | 'releaseBindings' | 'extras'>): Required<NonNullable<ReleaseBindings['runtime']>> & { home: Record<string, string>; homeServices: { binding: string; service: string }[] } {
  const wrong = releaseBindingFindings(d);
  need(!wrong.length, `estates/${d.id}.estate.json: ${wrong.map((f) => `${f.what} ${f.detail}`).join('; ')}`);
  const { runtime, home } = d.releaseBindings ?? {};
  return {
    vars: { ...runtime?.vars }, services: { ...runtime?.services },
    home: { ...home?.vars },
    homeServices: Object.entries(home?.services ?? {}).map(([binding, service]) => ({ binding, service })),
  };
}

/** What the runtime's block of `source` lacks of the declared bindings, by name. Empty: the block carries them all. */
export function releaseBindingsMissing(source: string, estate: string, want: { vars: Record<string, string>; services: Record<string, string> }): string[] {
  need(ID.test(estate), 'invalid estate id');
  const sections = sectionsOf(source);
  const vars = sections.find((s) => s.trimStart().startsWith(`[env.${estate}.vars]`)) ?? '';
  const missing: string[] = [];
  for (const [k, v] of Object.entries(want.vars)) if (!vars.split('\n').some((l) => l.trim() === tomlLine(k, v))) missing.push(k);
  for (const [k, v] of Object.entries(want.services)) {
    const exact = `[[env.${estate}.services]]\nbinding = "${k}"\nservice = "${v}"`;
    if (!sections.some((s) => bareBlock(s) === exact)) missing.push(k);
  }
  return missing;
}

/** Write the declared variables and service bindings into this estate's block of the runtime's wrangler.toml. */
export function stageReleaseBindings(source: string, estate: string, want: { vars: Record<string, string>; services: Record<string, string> }): string {
  need(ID.test(estate), 'invalid estate id');
  let toml = source;
  const table = () => {
    const found = sectionsOf(toml).filter((s) => s.trimStart().startsWith(`[env.${estate}.vars]`));
    need(found.length === 1, `the runtime has no single [env.${estate}.vars]: stamp the estate first`);
    return found[0]!;
  };
  for (const [key, value] of Object.entries(want.vars)) {
    const before = table(), line = tomlLine(key, value);
    const at = new RegExp(`^${key}\\s*=.*$`, 'm');
    const after = at.test(before) ? before.replace(at, () => line) : before.replace(/\s*$/, '') + '\n' + line + (/\s*$/.exec(before)![0] || '\n');
    if (after !== before) toml = toml.replace(before, () => after);
  }
  for (const [binding, service] of Object.entries(want.services)) {
    const exact = `[[env.${estate}.services]]\nbinding = "${binding}"\nservice = "${service}"`;
    const bound = sectionsOf(toml).filter((s) => s.trimStart().startsWith(`[[env.${estate}.`) && new RegExp(`^\\s*binding\\s*=\\s*['"]${binding}['"]`, 'm').test(s));
    need(bound.length === 0 || (bound.length === 1 && bareBlock(bound[0]!) === exact), `the estate already binds ${binding} to something else: remove it, the builder never rewrites a binding`);
    if (!bound.length) toml = toml.trimEnd() + '\n\n' + exact + '\n';
  }
  return toml;
}
