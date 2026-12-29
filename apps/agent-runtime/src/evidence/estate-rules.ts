// AN ESTATE'S CREDENTIAL RULES: what its signer, authority and approver Workers may sign, as code (decision K138).
//
// These are lists with a row for each credential type. They were Worker variables, and a variable holds 5 KB: an estate
// ran out at three or four types. They are now one reviewed file per Worker, `apps/agent-runtime/estate-rules/
// <estate>.<role>.json`, bundled into it. The generated settings file names it (`[alias]`, "#estate-rules"), so the
// rules and the code that enforces them are one version and one rollback.
//
// ONE PLACE. A variable with one of these names is ignored. A Worker built without its estate's file has no rules and
// refuses every request. Public values only: a token is here as its SHA-256.
import bundled from '#estate-rules';
import { ESTATE_RULES } from './estate-rule-names.js';


/** This Worker's bindings with its bundled rules, each as the JSON text its reader parses. */
export function withEstateRules<E extends object>(env: E, rules: Record<string, unknown> = bundled): E {
  return { ...env, ...Object.fromEntries(ESTATE_RULES.map((name) => [name, rules[name] === undefined ? undefined : JSON.stringify(rules[name])])) };
}
