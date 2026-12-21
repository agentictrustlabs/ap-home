// What `scripts/estate-services.mts` changes about a built estate's payments — pure, so it is tested without a chain.
import { toAprimUnits } from '../../apps/home/src/lib/estate-services';

export interface Rule { id: string; badge: string; limit: string; kinds: string[] }
export interface ServicesOpts { estate: string; rules: Rule[] | null; limit: string | null; dailyCap: string | null; run: boolean }

const AMOUNT = /^\d+(\.\d{1,6})?$/;
/** `badge:limit` or `badge:limit:kind+kind` — the same words as `ap-studio estate request --rule`. */
export function parseRule(text: string): Rule {
  const [badge, limit, kinds] = text.split(':');
  if (!badge || !/^[a-z0-9][a-z0-9-]*$/.test(badge)) throw new Error(`--rule ${text}: the badge is not a badge id`);
  if (!AMOUNT.test(limit ?? '')) throw new Error(`--rule ${text}: a rule needs what it is worth in APrim (${badge}:100)`);
  const ks = kinds ? kinds.split('+') : [];
  if (kinds !== undefined && (!ks.length || ks.some((k) => !/^[a-z][a-z-]*$/.test(k)))) throw new Error(`--rule ${text}: the services are not service names`);
  return { id: badge, badge, limit: limit!, kinds: ks };
}

export function parseServicesArgs(argv: string[]): ServicesOpts {
  const o: ServicesOpts = { estate: '', rules: null, limit: null, dailyCap: null, run: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!, v = () => { const x = argv[++i]; if (x === undefined) throw new Error(`${a} needs a value`); return x; };
    if (a === '--estate') o.estate = v();
    else if (a === '--rule') (o.rules ??= []).push(parseRule(v()));
    else if (a === '--no-rules') o.rules = [];
    else if (a === '--limit') { o.limit = v(); if (!AMOUNT.test(o.limit)) throw new Error('--limit is whole APrim (e.g. 100)'); }
    else if (a === '--daily-cap') { o.dailyCap = v(); if (!AMOUNT.test(o.dailyCap)) throw new Error('--daily-cap is whole APrim (e.g. 1000)'); }
    else if (a === '--run') o.run = true;
    else if (a === '--check') o.run = false;
    else throw new Error(`unknown option ${a}`);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(o.estate)) throw new Error('--estate <id> is required');
  if (o.rules === null && o.limit === null && o.dailyCap === null) throw new Error('nothing to change: give --rule, --no-rules, --limit or --daily-cap');
  return o;
}

/** The Home's new document and the declaration's new estateServices: unchanged parts are kept as they are. */
export function servicesChange(i: { currentJson: string; declared: Record<string, unknown> | undefined; opts: ServicesOpts }) {
  const doc = JSON.parse(i.currentJson) as { credits?: { rules?: Rule[]; dailyCap?: string } & Record<string, unknown> } & Record<string, unknown>;
  if (!doc.credits) throw new Error('the Home\'s ESTATE_SERVICES_JSON has no credits section');
  const rules = i.opts.rules ?? doc.credits.rules ?? [];
  const dailyCap = i.opts.dailyCap ?? doc.credits.dailyCap ?? null;
  const next = { ...doc, credits: { ...doc.credits, rules, ...(dailyCap !== null ? { dailyCap } : {}) } };
  const declared = { ...(i.declared ?? {}), rules, ...(i.opts.limit !== null ? { limit: i.opts.limit } : {}), ...(i.opts.dailyCap !== null ? { dailyCap: i.opts.dailyCap } : {}) };
  return {
    json: JSON.stringify(next), rules, declared,
    rulesChanged: JSON.stringify(next) !== JSON.stringify(doc),
    declChanged: JSON.stringify(declared) !== JSON.stringify(i.declared ?? {}),
    limit: i.opts.limit !== null ? toAprimUnits(i.opts.limit) : null,
    dailyCap: i.opts.dailyCap !== null ? toAprimUnits(i.opts.dailyCap) : null,
  };
}
