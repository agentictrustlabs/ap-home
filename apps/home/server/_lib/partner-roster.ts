import type { FnContext } from './server-broker';
import { verifiedStewardship } from './steward-record';
import { verifyOrgGrantToMember } from './verify-stewardship';

export interface PartnerProgram { governor: string; workspace: string; purpose: string }
type Env = FnContext['env'];
const prefix = (program: PartnerProgram) => 'partner-roster:' + program.governor.toLowerCase() + ':';

export async function programSteward(env: Env, program: PartnerProgram, person: string) {
  for (const authority of [program.governor, program.workspace])
    if (await verifiedStewardship(env, person, authority)) return true;
  return false;
}

export async function programMember(env: Env, program: PartnerProgram, person: string) {
  if (await programSteward(env, program, person)) return true;
  for (const authority of [program.governor, program.workspace]) {
    const link = JSON.parse(await env.AUTH_CODES.get('related:' + person + ':' + authority) ?? '{}');
    for (const wire of [link.memberAccessDelegation, link.membershipDelegation, link.siteDelegation]) {
      if (wire && await verifyOrgGrantToMember(env, authority, person, wire)) return true;
    }
  }
  return false;
}

// One private Home index entry per approved person/organization pair. The stewardship grant stays on the person's link.
export async function recordPartner(env: Env, program: PartnerProgram, person: string, org: string, name: string, handle: string, custodianLabel?: string) {
  if (!await verifiedStewardship(env, person, org)) return false;
  const key = prefix(program) + person + ':' + org;
  const prior = JSON.parse(await env.AUTH_CODES.get(key) ?? '{}');
  await env.AUTH_CODES.put(key, JSON.stringify({ address: org, custodian: person, custodianLabel: custodianLabel || null, name, handle: handle && handle.toLowerCase() !== org ? handle : null, createdAt: prior.createdAt ?? Date.now() }));
  return true;
}

export async function partnerPage(env: Env, program: PartnerProgram, person: string, all: boolean, cursor?: string) {
  const kv = env.AUTH_CODES;
  const list = await kv.list({ prefix: prefix(program) + (all ? '' : person + ':'), limit: 40, cursor });
  const rows = await Promise.all(list.keys.map(async key => {
    const raw = await kv.get(key.name);
    if (!raw) return null;
    const row = JSON.parse(raw);
    if (!all) {
      const link = JSON.parse(await kv.get('related:' + person + ':' + row.address) ?? '{}');
      if ((link.status && link.status !== 'active') || String(link.parent).toLowerCase() !== person || !await verifiedStewardship(env, person, row.address)) return null;
    }
    return row;
  }));
  return { governor: program.governor, organizations: rows.filter(Boolean), cursor: list.list_complete ? null : list.cursor };
}
