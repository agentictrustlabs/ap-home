// AN ESTATE THE BUILDER DID NOT MAKE. faithnet was built before the one-click builder: its Workers have names of
// their own (`demo-a2a-faithnet`), its key-service tenant is a plain word, its contracts are a named record, and its id
// is reserved so nobody can request it. `--existing` lets the operator run the CREDENTIAL steps for such an estate:
// every name is read from the estate's own files, and no step that creates an estate can run. Pure.
import { workerNames } from './declaration.mts';

/** The steps an existing estate may take. None makes a tenant, a store, a Home, an agent account or a town row. */
export const EXISTING_ESTATE_STEPS = new Set([
  'release-bindings', 'issuer', 'issuer-vault-key', 'issuer-types', 'issuer-host', 'issuer-pins', 'issuer-enrol', 'issuer-founded', 'issuer-operator',
  'issuance-approver', 'issuance-standing', 'reserved-standing', 'issuance-workers', 'mailbox-challenge', 'publication-keys', 'release-signer', 'issuance-signer', 'signing-route',
]);

export interface ExistingEstate { names: ReturnType<typeof workerNames>; tenant: string; deployment: string; hosts: { runtime: string; vault: string; edge: string; homeMcp: string } }
type Record_ = { id?: string; town?: string; kmsTenant?: string; deployment?: string; homeProject?: string; hosts?: ExistingEstate['hosts'] };

/** The Worker's own name in `[env.<id>]`, where wrangler reads it. */
export function blockWorkerName(toml: string, id: string): string {
  const lines = toml.split('\n');
  const at = lines.findIndex((l) => l.trim() === `[env.${id}]`);
  for (const line of at < 0 ? [] : lines.slice(at + 1)) {
    if (/^\s*\[/.test(line)) break;
    const m = /^name\s*=\s*"([a-z0-9-]{1,63})"/.exec(line);
    if (m) return m[1]!;
  }
  throw new Error(`no Worker name in [env.${id}]: this checkout does not hold the estate's settings`);
}

export function existingEstate(input: { id: string; town: string; step: string | undefined; record: Record_; tomls: { runtime: string; vault: string; edge: string; homeMcp: string }; workersSubdomain: string }): ExistingEstate {
  const { id, record } = input;
  if (!input.step || !EXISTING_ESTATE_STEPS.has(input.step)) throw new Error(`--existing runs one credential step at a time (--only ${[...EXISTING_ESTATE_STEPS].join(' | ')})`);
  if (record.id !== id || record.town !== input.town) throw new Error(`estates/${id}.estate.json is not ${id} on ${input.town}`);
  if (!/^[a-z][a-z0-9-]{1,40}(\/[a-z][a-z0-9-]{1,30})?$/.test(record.kmsTenant ?? '')) throw new Error(`estates/${id}.estate.json declares no kmsTenant`);
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(record.deployment ?? '')) throw new Error(`estates/${id}.estate.json declares no deployment record`);
  const of = (app: keyof typeof input.tomls) => blockWorkerName(input.tomls[app], id);
  const names = { ...workerNames(id), runtime: of('runtime'), vault: of('vault'), edge: of('edge'), homeMcp: of('homeMcp'), ...(record.homeProject ? { home: record.homeProject } : {}) };
  const at = (worker: string) => `https://${worker}.${input.workersSubdomain}.workers.dev`;
  return { names, tenant: record.kmsTenant!, deployment: record.deployment!, hosts: record.hosts ?? { runtime: at(names.runtime), vault: at(names.vault), edge: at(names.edge), homeMcp: at(names.homeMcp) } };
}
