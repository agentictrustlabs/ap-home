// A PERSON'S AGENT AT ITS OWN WEB ADDRESS (Ring 0 spec 469 §4.1–4.2): `did:web:<label>.<zone>`, its A2A card, and the
// name its requests go to. OFF for everyone until the person herself publishes, by her agent's signature over the
// exact address, account, name and epochs. A sign-in, a Home, a claimed name or a setting never publishes anything.
//
// Her choice is a record in her vault. Her agent's object keeps a copy to serve from, because a stranger's read has no
// grant on her vault; wiped, it is rebuilt from the record when she next opens the control. Withdrawing reaches the
// copy first, so the address stops answering even while her vault is unreachable.
//
// Every read judges the signed binding against the chain NOW: who holds the name, under which registration epoch, the
// account's custody epoch, and the account's own answer about its signature. An unknown address, an unpublished one
// and one whose name moved get the same answer.
//
// The document lists NO `authentication` key. The estate's presentation key (spec 467) is appointed for five minutes
// and one showing at a time, is shared by the estate's residents, and is published nowhere by that spec; naming it
// here would claim a standing control nobody gave it.
import { agentWebBindingOf, agentWebDid, buildAgentWebDidDocument, verifyAgentWebDidDocument, type AgentWebChainView, type AgentWebDidDocumentV1,
  type SignedAgentWebBindingV1 } from '@agenticprimitives/registry-kit';
import { namehash } from '@agenticprimitives/agent-naming';
import { readCustodyEpoch } from '@agenticprimitives/agent-account';
import { classifyAccountCode } from '@agenticprimitives/types';
import { classifiedSignatureVerifier, type ClassifiedSignatureClient } from '@ap-home/shared/classified-signature';
import type { Address, Hex } from 'viem';

/** In the family the person's own interactions grant already carries (`vault:agent-cards:*`). */
export const WEB_IDENTITY_RECORD = 'agent-cards:web-identity';
export const WEB_IDENTITY_TYPE = 'ap.agent-web-identity.v1';
const COPY_KEY = 'web-identity.serving';

export interface WebIdentityRecord {
  type: typeof WEB_IDENTITY_TYPE;
  /** `eip155:<chain>:<address>` of the person's agent. */
  subject: string;
  /** Rises with every change; the binding inside carries the same number. */
  sequence: number;
  status: 'published' | 'withdrawn';
  statement: SignedAgentWebBindingV1 | null;
  /** Unix seconds. */
  changedAt: number;
}

// ── where the choice is kept: the record in her vault, the copy in her agent's object ──
interface Kv { get<T>(k: string): Promise<T | undefined>; put(k: string, v: unknown): Promise<void> }
export interface RecordStore { read(): Promise<WebIdentityRecord | null>; write(r: WebIdentityRecord): Promise<void> }
export type WebIdentityWrite = { status: 'published'; record: WebIdentityRecord } | { status: 'withdrawn'; subject: string; at: number };
export type WebIdentityWritten = { record: WebIdentityRecord; recorded: boolean } | { refused: 'changed' | 'storage_not_enabled' };

const newer = (a: WebIdentityRecord | null, b: WebIdentityRecord | null) => ((a?.sequence ?? 0) >= (b?.sequence ?? 0) ? a : b);
/** The serving copy, as a stranger's read finds it. */
export const servedWebIdentity = async (store: Kv): Promise<WebIdentityRecord | null> => await store.get<WebIdentityRecord>(COPY_KEY) ?? null;

/** The person's own view. The later of record and copy is the truth, and the other is brought up to it. */
export async function currentWebIdentity(store: Kv, vault: RecordStore | null): Promise<WebIdentityRecord | null> {
  const copy = await servedWebIdentity(store);
  if (!vault) return copy;
  const record = await vault.read(), now = newer(copy, record);
  if (now && now.sequence !== record?.sequence) await vault.write(now);
  if (now && now.sequence !== copy?.sequence) await store.put(COPY_KEY, now);
  return now;
}

export async function writeWebIdentity(store: Kv, vault: RecordStore | null, w: WebIdentityWrite): Promise<WebIdentityWritten> {
  if (w.status === 'published') {
    if (!vault) return { refused: 'storage_not_enabled' };
    const now = await currentWebIdentity(store, vault);
    if (w.record.sequence !== (now?.sequence ?? 0) + 1) return { refused: 'changed' };
    await vault.write(w.record); // the record first: nothing is served that her vault does not hold
    await store.put(COPY_KEY, w.record);
    return { record: w.record, recorded: true };
  }
  // The copy first. A vault that cannot be read or written must not keep a withdrawn address answering.
  const copy = await servedWebIdentity(store);
  const record = vault ? await vault.read().catch((e) => { if (!copy) throw e; return null; }) : null;
  const next: WebIdentityRecord = { type: WEB_IDENTITY_TYPE, subject: w.subject, status: 'withdrawn', statement: null, changedAt: w.at,
    sequence: (newer(copy, record)?.sequence ?? 0) + 1 };
  await store.put(COPY_KEY, next);
  const recorded = !!vault && await vault.write(next).then(() => true, () => false); // else her next visit writes it
  return { record: next, recorded };
}

// ── which address is whose ──
/** The zone people's agents answer under. Absent: this estate has no such addresses, and nothing here answers. */
export function webZone(env: { AGENT_WEB_ZONE?: string }): string | null {
  const zone = env.AGENT_WEB_ZONE?.trim();
  if (!zone) return null;
  agentWebDid(zone); // a malformed setting is an error, never a quiet "off"
  return zone;
}
/** The one label before the zone, or null. `www` is never a person's: at a zone that is also the Home's own domain it is
 *  the Home, and whoever held the name `www` could speak as it. */
export function webLabel(host: string, zone: string): string | null {
  if (!host.endsWith('.' + zone)) return null;
  const label = host.slice(0, -zone.length - 1);
  return label !== 'www' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) ? label : null;
}

export interface WebIdentityPorts {
  zone: string;
  /** The agent that the label's own bare name resolves to today; null for none, for two, or for a typed name. */
  holderOf(label: string): Promise<{ agent: Address; name: string } | null>;
  served(agent: Address): Promise<WebIdentityRecord | null>;
  chain(account: Address, name: string): Promise<AgentWebChainView>;
  /** The accounts' chain, for asking an account about its own signature. */
  accounts: ClassifiedSignatureClient;
  now(): number;
}
export interface PublishedAgent { host: string; agent: Address; name: string; document: AgentWebDidDocumentV1 }

const judge = async (statement: SignedAgentWebBindingV1, host: string, holder: { agent: Address; name: string }, sequence: number, p: WebIdentityPorts) => {
  const document = buildAgentWebDidDocument(statement);
  const r = await verifyAgentWebDidDocument(document, { expectedDid: agentWebDid(host), expectedAccount: holder.agent, expectedAgentName: holder.name,
    view: await p.chain(holder.agent, holder.name), erc1271Verifier: classifiedSignatureVerifier(p.accounts), now: p.now(), withdrawnThrough: sequence - 1 });
  return r.ok ? { document } : { refused: r.reason };
};

/** The agent published at this host, judged now; null for every reason there is none. A chain that does not answer throws. */
export async function publishedAgentAt(host: string, p: WebIdentityPorts): Promise<PublishedAgent | null> {
  const label = webLabel(host, p.zone), holder = label ? await p.holderOf(label) : null;
  if (!holder) return null;
  const kept = await p.served(holder.agent);
  if (kept?.status !== 'published' || !kept.statement || kept.statement.binding.sequence !== kept.sequence) return null;
  const judged = await judge(kept.statement, host, holder, kept.sequence, p);
  return 'document' in judged ? { host, agent: holder.agent, name: holder.name, document: judged.document! } : null;
}

const REGISTRY_ABI = [
  { type: 'function', name: 'owner', stateMutability: 'view', inputs: [{ type: 'bytes32' }], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'recordState', stateMutability: 'view', inputs: [{ type: 'bytes32' }], outputs: [{ type: 'bool' }, { type: 'uint64' }] },
] as const;
interface ChainReader { getCode(i: { address: Address }): Promise<Hex | undefined>; readContract(i: never): Promise<unknown> }
/** The facts a binding is judged by: the account on this estate's chain, its name where this estate's names are kept
 *  (that chain, or the root it names — spec 459). `pending`: a gateway may keep a `latest` read for a while. */
export async function webChainView(client: ChainReader, names: ChainReader, i: { chainId: number; nameRegistry: string }, account: Address, name: string): Promise<AgentWebChainView> {
  const read = (functionName: string) => names.readContract({ address: i.nameRegistry.split(':')[2], abi: REGISTRY_ABI, functionName, args: [namehash(name)], blockTag: 'pending' } as never);
  const [owner, state, code] = await Promise.all([read('owner'), read('recordState'), client.getCode({ address: account })]);
  const [live, epoch] = state as [boolean, bigint];
  // Only a contract account has a custody epoch. A key's own address, with or without attached code, has none.
  const custodyEpoch = classifyAccountCode(code) === 'contract' ? Number(await readCustodyEpoch(client as never, account)) : null;
  return { ...i, nameHolder: live ? owner as Address : null, nameEpoch: Number(epoch), custodyEpoch };
}

// ── the person's own control ──
export type WebIdentityAnswer = { status: 200 | 400 | 409; body: Record<string, unknown> };
/** `status` (with the name her Home has for her, or none) · `publish` with her agent's signed statement · `withdraw`. The caller has proved her session and custody. */
export async function webIdentityAction(input: unknown, p: WebIdentityPorts & {
  person: Address; chainId: number; nameRegistry: string;
  /** The name the chain lists for her account, if it lists one. */
  nameOf(agent: Address): Promise<string | null>;
  current(): Promise<WebIdentityRecord | null>;
  write(w: WebIdentityWrite): Promise<WebIdentityWritten>;
}): Promise<WebIdentityAnswer> {
  const c = input as { action?: unknown; statement?: unknown; name?: unknown } | null, keys = Object.keys(c ?? {}).sort().join();
  const subject = `eip155:${p.chainId}:${p.person}`;
  const no = (status: 400 | 409, error: string): WebIdentityAnswer => ({ status, body: { error } });
  if (c?.action === 'withdraw' && keys === 'action') {
    const w = await p.write({ status: 'withdrawn', subject, at: p.now() });
    return 'refused' in w ? no(409, w.refused) : { status: 200, body: { state: 'withdrawn', recorded: w.recorded } };
  }
  const publishing = c?.action === 'publish' && keys === 'action,statement';
  const offered = c?.action === 'status' && keys === 'action,name' && typeof c.name === 'string' && c.name.length <= 253 ? c.name : null;
  if (!publishing && !offered && !(c?.action === 'status' && keys === 'action')) return no(400, 'invalid_action');
  // The same reading of the statement a stranger's resolver makes: closed shape, then judged.
  let statement: SignedAgentWebBindingV1 | null = null;
  if (publishing) {
    try { statement = agentWebBindingOf(buildAgentWebDidDocument(c!.statement as SignedAgentWebBindingV1)); } catch { /* said below */ }
    if (!statement) return no(400, 'statement_invalid');
  }
  // Which name: the one she signed, else the one her Home offers, else the one the chain lists for her account. A name
  // claimed at a shared root has no such listing. None of the three is believed: it is hers when the chain says her
  // account holds it.
  const name = statement?.binding.agentName ?? offered ?? await p.nameOf(p.person), label = name?.split('.')[0] ?? '';
  const holder = name && webLabel(`${label}.${p.zone}`, p.zone) ? await p.holderOf(label) : null;
  const mine = holder && holder.name === name && holder.agent.toLowerCase() === p.person ? holder : null, host = `${label}.${p.zone}`;
  if (statement) {
    if (!mine) return no(409, 'name_required');
    const { sequence } = statement.binding;
    const judged = await judge(statement, host, mine, sequence, p);
    if ('refused' in judged) return no(409, judged.refused!);
    const w = await p.write({ status: 'published', record: { type: WEB_IDENTITY_TYPE, subject, sequence, status: 'published', statement, changedAt: p.now() } });
    return 'refused' in w ? no(409, w.refused) : { status: 200, body: { state: 'published', host } };
  }
  const now = await p.current(), kept = now?.status === 'published' ? now.statement : null;
  // What was published may have stopped answering: another name, a new custody epoch, or its end date.
  const at = kept ? kept.binding.did.slice('did:web:'.length) : null;
  const serving = at ? await publishedAgentAt(at, p) : null;
  return { status: 200, body: {
    state: serving ? 'published' : kept ? 'ended' : now ? 'withdrawn' : 'off',
    name: mine ? name : null, host: mine ? host : null, nameRegistry: p.nameRegistry, sequence: now?.sequence ?? 0,
    ...(serving ? { publishedHost: at, until: kept!.binding.notAfter } : {}),
  } };
}
