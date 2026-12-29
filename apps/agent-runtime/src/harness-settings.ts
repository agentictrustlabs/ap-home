/**
 * HARNESS SETTINGS — one setting that carries the harness's tuning values.
 *
 * Cloudflare allows a Worker 128 vars and secrets together (`TEXT_BINDING_LIMIT` in scripts/estate-shape.mts). An estate
 * near the limit writes its tuning values as one JSON object, `HARNESS_SETTINGS`; the Worker's entry (worker.ts) gives
 * every handler and object the same names it always read. Only the names below may be carried: an address, a key, an
 * origin or anything a gate reads stays its own setting. A malformed value, an unknown name, or a name also set on its
 * own stops the Worker rather than choosing one.
 */
export const HARNESS_SETTING_NAMES: ReadonlySet<string> = new Set([
  'ANSWER_STREAM_DEFAULT', 'ASSISTANT_RATE_MAX', 'COMPOSER_MAX_TOKENS', 'EVAL_CAPTURE', 'GATHER_DIGEST_MAX', 'GATHER_RECORD_CLIP',
  'KB_RETRIEVAL', 'OPS_RECORDS_DEFAULT', 'ORCHESTRATION_GATEWAY', 'ORCHESTRATION_GEMINI_STRONG_MODEL', 'ORCHESTRATION_LLM',
  'ORCHESTRATION_MODEL', 'ORCHESTRATION_ROUTE', 'PLAN_CONTINUATION_DEFAULT', 'PLAN_REGRESSION_DEFAULT', 'RESOLVE_CONTEXT_DEFAULT',
  'SA_BUDGET_LIMIT_UNITS', 'SKILL_ANSWER_MODEL_DEFAULT', 'SKILL_SELECTION_ASKER_CONTEXT', 'SKILL_SELECTION_DEFAULT',
  'SKILL_SELECTION_PLAN', 'WARM_AGENTS',
]);

export function parseHarnessSettings(text: string, alsoSet: (name: string) => boolean): Record<string, string> {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('HARNESS_SETTINGS must be a JSON object');
  for (const [name, v] of Object.entries(value)) {
    if (!HARNESS_SETTING_NAMES.has(name)) throw new Error(`HARNESS_SETTINGS may not carry ${name}`);
    if (typeof v !== 'string') throw new Error(`HARNESS_SETTINGS.${name} must be a string`);
    if (alsoSet(name)) throw new Error(`${name} is set twice: on its own and in HARNESS_SETTINGS`);
  }
  return value as Record<string, string>;
}

const expanded = new WeakMap<object, object>();
/** The env with its harness settings under their own names. The same env gives the same object, so memos keyed by it hold. */
export function withHarnessSettings<E extends object>(env: E): E {
  const text = (env as { HARNESS_SETTINGS?: string }).HARNESS_SETTINGS;
  if (!text) return env;
  let full = expanded.get(env) as E | undefined;
  if (!full) { full = { ...env, ...parseHarnessSettings(text, (name) => name in env) }; expanded.set(env, full); }
  return full;
}

/** A Durable Object or Workflow class whose env carries the harness settings. */
export function settled<C extends new (...args: any[]) => object>(Base: C): C {
  return class extends Base {
    constructor(...args: any[]) { super(args[0], withHarnessSettings(args[1]), ...args.slice(2)); }
  };
}
