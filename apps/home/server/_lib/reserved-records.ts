// Ring 0 spec 472 step 2. The person's own ordinary records for a session whose account is not deployed.
//
// The same route a deployed session's records take (this server, then the person's agent, then their vault), under the
// session permission the vault checks with every request. This file holds no record and no key: it forwards the one
// session cookie to the person's agent and reads back what the vault said.
import { addr, sessionParts } from '@ap-home/shared/private-agent';
import { checkedPersonReply, type PersonCommand } from '@ap-home/shared/person-access';
import { isAllowedIssuerHost, resolveOrigin } from './origin';
import type { FnContext } from './server-broker';

const cookie = '__Host-ap-private=';
export interface OwnRecords {
  agent: string;
  /** `revision` is what the next write must name. A record that is absent or removed reads as revision 0, record null. */
  get(recordType: string): Promise<{ revision: number; record: unknown }>;
  /** `false` when the record changed since it was read. Throws when the vault gave no answer. */
  put(recordType: string, revision: number, record: unknown): Promise<number | false>;
}
export class OwnRecordsRefused extends Error {}

const checked = new WeakMap<Request, Promise<OwnRecords | null>>();
/** One check of the session for one request, however many parts of a handler ask. Nothing is kept between requests. */
export function ownRecordsOf(request: Request, env: FnContext['env'], first: string): Promise<OwnRecords | null> {
  let known = checked.get(request);
  if (!known) checked.set(request, known = check(request, env, first));
  return known;
}
/** The caller, when the request carries one undeployed session of this Home and that session's permission is on. */
async function check(request: Request, env: FnContext['env'], first: string): Promise<OwnRecords | null> {
  const h = request.headers, url = new URL(request.url);
  const base = env.A2A_CUSTODY_URL?.trim().replace(/\/$/, '');
  const agent = addr.safeParse(h.get('x-home-agent'));
  if (!base || !agent.success || h.has('authorization') || h.get('x-home-private') !== 'reserved-v1' ||
      url.protocol !== 'https:' || !isAllowedIssuerHost(url.host, env) || resolveOrigin(request, env) !== url.origin ||
      (request.method !== 'GET' && h.get('origin') !== url.origin) || (h.has('origin') && h.get('origin') !== url.origin) ||
      (h.has('sec-fetch-site') && h.get('sec-fetch-site') !== 'same-origin')) return null;
  const mine = (h.get('cookie') ?? '').split(';').map(c => c.trim()).filter(c => c.startsWith(cookie));
  if (mine.length !== 1) return null;
  const parts = sessionParts.safeParse(mine[0]!.slice(cookie.length).split('.'));
  if (!parts.success || parts.data[0] !== agent.data) return null;
  const ask = async (cmd: PersonCommand) => {
    const { op, ...body } = cmd as PersonCommand & { op: string };
    const r = await fetch(`${base}/interactions/${agent.data}/${op}`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json', origin: url.origin, 'x-home-private': 'reserved-v1',
        'x-home-agent': agent.data, cookie: mine[0]! },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (r?.status !== 200) return null;
    return checkedPersonReply(cmd, await r.json().catch(() => null));
  };
  // The proof of the session and its permission is the first record the handler needs anyway: one call, not two.
  // The vault answers a read only for the session's own person, under a live permission.
  const read = async (recordType: string) => {
    const r = await ask({ op: 'record.get', recordType } as PersonCommand);
    return r && 'ok' in r && r.ok && 'record' in r ? { revision: r.revision, record: r.record as unknown } : null;
  };
  let opening: { recordType: string; value: { revision: number; record: unknown } } | null = null;
  { const value = await read(first); if (!value) return null; opening = { recordType: first, value }; }
  return {
    agent: agent.data,
    async get(recordType) {
      // Handed over once: a later read of the same record asks the vault again.
      if (opening?.recordType === recordType) { const { value } = opening; opening = null; return value; }
      const r = await ask({ op: 'record.get', recordType } as PersonCommand);
      if (!r || !('ok' in r) || !r.ok || !('record' in r)) throw new OwnRecordsRefused(recordType);
      return { revision: r.revision, record: r.record };
    },
    async put(recordType, revision, record) {
      const r = await ask({ op: 'record.put', recordType, revision, record } as PersonCommand);
      if (!r || !('ok' in r)) throw new OwnRecordsRefused(recordType);
      return r.ok ? r.revision : false;
    },
  };
}
