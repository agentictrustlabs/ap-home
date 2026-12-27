// The browser's side of publishing the person's agent at its own web address (Ring 0 spec 469 §4; the runtime's
// POST /session/agent-web-identity). What she signs is worked out HERE, from her name, this Home's own zone and what the
// chain says of both. A digest from the server is never signed.
import { AGENT_WEB_BINDING_MAX_SECONDS, agentWebBindingDigest, agentWebDid, type AgentWebBindingV1 } from '@agenticprimitives/registry-kit';
import { readCustodyEpoch } from '@agenticprimitives/agent-account';
import { namehash } from '@agenticprimitives/agent-naming';
import type { Address, Hex } from '@agenticprimitives/types';
import { createPublicClient, http, parseAbi } from 'viem';
import { ensureCsrfToken, resetCsrf } from '../csrf';
import { CHAIN, CHAIN_ID, CONTRACTS } from '../lib/chain';
import { namesRoot } from '../lib/rooted-naming';

/** The zone this Home's people may answer under. Null: this Home has no such addresses. */
export const AGENT_WEB_ZONE = process.env.NEXT_PUBLIC_AGENT_WEB_ZONE?.trim() || null;
const REGISTRY = parseAbi(['function owner(bytes32) view returns (address)', 'function recordState(bytes32) view returns (bool, uint64)']);

export interface WebIdentityStatus {
  /** `ended`: she published, and it stopped answering (the name moved, one of her sign-in methods was removed, or a year passed). */
  state: 'off' | 'published' | 'withdrawn' | 'ended';
  name: string | null; host: string | null; nameRegistry: string; sequence: number; publishedHost?: string; until?: number;
}
export type WebIdentityOutcome = 'done' | 'changed' | 'name_required' | 'storage_not_enabled' | 'failed';

async function call(token: string, body: object, at = 'agent-web-identity', retry = true): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch('/a2a/session/' + at, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'X-CSRF-Token': await ensureCsrfToken() }, body: JSON.stringify(body) });
  const out = await r.json().catch(() => ({})) as Record<string, unknown>;
  if (r.status === 403 && out.error === 'csrf invalid' && retry) { resetCsrf(); return call(token, body, at, false); }
  return { status: r.status, body: out };
}
const outcome = (r: { status: number; body: Record<string, unknown> }): WebIdentityOutcome => r.status === 200 ? 'done'
  : (['changed', 'name_required', 'storage_not_enabled'] as const).find((e) => e === r.body.error) ?? 'failed';

/** The name her agent claimed at the issuer, as her credentials say it. Only an offer: the runtime asks the chain who holds it. */
async function claimedName(token: string): Promise<string | null> {
  const r = await call(token, { action: 'status' }, 'federated-credentials');
  const v = r.status === 200 ? r.body as { purchase?: { quote?: { name?: unknown } }; enrolment?: { name?: unknown } } : {};
  const name = v.purchase?.quote?.name ?? v.enrolment?.name;
  return typeof name === 'string' ? name : null;
}
/** `name` is the one this Home already shows for her. A name claimed at a shared root has no account-to-name record there,
 *  so without one the runtime cannot find it by itself. */
export async function readWebIdentity(token: string, name: string | null): Promise<WebIdentityStatus | null> {
  const offered = name ?? await claimedName(token);
  const r = await call(token, { action: 'status', ...(offered ? { name: offered } : {}) });
  return r.status === 200 && typeof r.body.state === 'string' ? r.body as unknown as WebIdentityStatus : null;
}
export const withdrawWebIdentity = async (token: string): Promise<WebIdentityOutcome> => outcome(await call(token, { action: 'withdraw' }));

/** The statement for one address, or null when what was asked for is not hers: another zone, registry or holder. */
export function webIdentityBinding(i: { owner: Address; status: Pick<WebIdentityStatus, 'name' | 'host' | 'nameRegistry' | 'sequence'>; zone: string; nameRegistry: string;
  chain: { holder: Address; live: boolean; nameEpoch: number; custodyEpoch: number }; now: number }): AgentWebBindingV1 | null {
  const { name, host } = i.status, owner = i.owner.toLowerCase();
  if (!name || host !== `${name.split('.')[0]}.${i.zone}` || i.status.nameRegistry !== i.nameRegistry || !i.chain.live || i.chain.holder.toLowerCase() !== owner) return null;
  const notBefore = i.now - 60; // a clock a little behind the server's
  return { did: agentWebDid(host), canonicalAgentId: `eip155:${CHAIN_ID}:${owner}`, agentName: name, nameRegistry: i.nameRegistry, nameEpoch: i.chain.nameEpoch,
    keyRole: 'none', keyThumbprint: null, custodyEpoch: i.chain.custodyEpoch, sequence: i.status.sequence + 1, notBefore, notAfter: notBefore + AGENT_WEB_BINDING_MAX_SECONDS };
}

export async function publishWebIdentity(token: string, owner: Address, status: WebIdentityStatus, sign: (digest: Hex) => Promise<Hex>): Promise<WebIdentityOutcome> {
  if (!AGENT_WEB_ZONE || !status.name) return 'name_required';
  const root = namesRoot(), registry = (root?.registry ?? CONTRACTS.agentNameRegistry).toLowerCase() as Address;
  const client = createPublicClient({ chain: CHAIN, transport: http('/a2a/rpc') }), names = root ? createPublicClient({ transport: http(root.rpcUrl) }) : client;
  const at = { address: registry, abi: REGISTRY, args: [namehash(status.name)], blockTag: 'pending' } as const;
  const [holder, [live, epoch], custodyEpoch] = await Promise.all([names.readContract({ ...at, functionName: 'owner' }),
    names.readContract({ ...at, functionName: 'recordState' }), readCustodyEpoch(client, owner)]);
  const binding = webIdentityBinding({ owner, status, zone: AGENT_WEB_ZONE, nameRegistry: `eip155:${root?.chainId ?? CHAIN_ID}:${registry}`,
    chain: { holder, live, nameEpoch: Number(epoch), custodyEpoch: Number(custodyEpoch) }, now: Math.floor(Date.now() / 1000) });
  if (!binding) return 'name_required';
  return outcome(await call(token, { action: 'publish', statement: { binding, signature: await sign(agentWebBindingDigest(binding)) } }));
}
