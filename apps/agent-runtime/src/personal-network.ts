// Personal-agent boundary. Authenticated browser sessions are input only here.
// Peers get signed envelopes, never a browser token, vault key or address book.
import { hashTypedData, hexToBytes, type Address, type Hex } from 'viem';
import { active, attempt, createAgent, NetworkError, type Vault } from 'ap-network';
import { boundedExisting, existingFriendships, includesExisting, type ExistingPort } from './network-existing.js';
import { type Signer, importPublicKey, keyResolver, validId, validInstant } from 'ap-network/proof';
import { ethereumNetwork, type EthereumPorts } from 'ap-network/ethereum';
import { findPublicNames, publicProfile, searchTerms, type PublicDirectory } from './network-directory.js';
import { NetworkConflict, NetworkApprovalRequired } from './network-state.js';

import { context, origin, networkSite, ap3Network, faithnetNetwork, type NetworkSite, mandateData, type NetworkMandate } from '@ap-home/shared/network-mandate';
import { selfService, type Enrollment } from './network-enrollment.js';
import { AuthorityUnavailable, GovernorWitnessUnavailable, type MembershipWitness } from './network-membership.js';
export { mandateData, type NetworkMandate, existingFriendships };
const peerPath = '/network/peer';
export interface NetworkEnv {
  ESTATE_ID?: string;
  CHAIN_ID: string;
  /** Operator-approved accounts, endpoints and owner-signed mandates. No relationships. */
  NETWORK_DIRECTORY?: string;
  /** Origin of this runtime. Do not derive this from an incoming host header. */
  NETWORK_HOST?: string;
  /** Secret binding. Locally hosted, per-person network delegate keys only. */
  NETWORK_PRIVATE_KEYS?: string;
  /** Optional [{issuer,schemaId,label}] list of reviewed public claim types. */
  NETWORK_PUBLIC_CLAIMS?: string;
}
export interface NetworkPorts extends Pick<EthereumPorts, 'naming' | 'registry'> {
  caller(): Promise<{ ok: true; sa: Address; app: string } | { ok: false; status: number }>;
  check(owner: Address, digest: Hex, signature: Hex): Promise<boolean>;
  vault(owner: string, keyId?: string): Vault;
  existing?: () => ExistingPort;
  directory?: () => PublicDirectory;
  personal?: {
    membership(owner: Address, token: string): Promise<MembershipWitness | null>;
    verify(owner: Address, witness: MembershipWitness): Promise<boolean>;
    op(owner: Address, cmd: Record<string, unknown>): Promise<Enrollment>;
  };
  transport?: typeof fetch;
  now?: () => number;
}

export function networkCorsMethod(estate: string | undefined, url: URL, from: string | undefined) {
  if ((estate !== faithnetNetwork.estate && estate !== ap3Network.estate) || from !== origin) return;
  if (url.pathname === '/network' && !url.search) return 'POST';
}

function account(s: unknown): s is Address {
  return typeof s === 'string' && /^0x[0-9a-f]{40}$/.test(s) && !/^0x0+$/.test(s);
}
function check(ok: unknown, status = 403): asserts ok {
  if (!ok) throw new NetworkError(status);
}

// Fixed owner-facing stages only. Never expose authorization details about a
// target, underlying exception, token, account, profile, route or peer.
class NetworkProblem extends NetworkError {
  constructor(
    readonly code: string,
    status: 401 | 403 | 503 = 403,
  ) {
    super(status);
  }
}
function storageError(error: unknown): never {
  if (error instanceof NetworkApprovalRequired || error instanceof NetworkConflict || error instanceof NetworkError)
    throw error;
  throw new NetworkProblem('network_storage_unavailable', 503);
}

// The Ethereum adapter deliberately returns null on lookup failures. Keep
// operational failures distinct from an owner who needs to register a name.
async function requireOwnerName(owner: Address, ports: NetworkPorts) {
  let unavailable = false;
  const failed = () => {
    unavailable = true;
    return null;
  };
  const { name } = ethereumNetwork({
    naming: {
      reverseResolve: (id) =>
        Promise.resolve()
          .then(() => ports.naming.reverseResolve(id))
          .catch(failed),
      resolveName: (handle) =>
        Promise.resolve()
          .then(() => ports.naming.resolveName(handle))
          .catch(failed),
    },
  });
  const verified = await name(owner);
  if (verified) return verified;
  if (unavailable) throw new NetworkProblem('network_name_unavailable', 503);
  throw new NetworkProblem('network_name_required');
}

async function jsonBody(message: Request | Response, max: number) {
  check(message.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json', 415);
  const reader = message.body?.getReader();
  check(reader, 400);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let raw = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    max -= value.byteLength;
    if (max < 0) {
      void reader.cancel();
      throw new NetworkError(413);
    }
    raw += decoder.decode(value, { stream: true });
  }
  try {
    const parsed = JSON.parse(raw + decoder.decode());
    check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 400);
    return parsed as Record<string, unknown>;
  } catch {
    throw new NetworkError(400);
  }
}

function host(env: NetworkEnv, ports: NetworkPorts, fresh?: Enrollment) {
  const personal = selfService(env) ? ports.personal : undefined;
  const now = ports.now ?? Date.now;
  const chainId = Number(env.CHAIN_ID);
  check(
    (personal || (env.NETWORK_HOST && env.NETWORK_DIRECTORY && env.NETWORK_PRIVATE_KEYS)) &&
      Number.isSafeInteger(chainId) &&
      chainId > 0,
    503,
  );
  const endpoint = (personal ? networkSite(env)?.runtime : env.NETWORK_HOST) + peerPath;
  const directory = new Map<string, NetworkMandate>();
  const delegates = new Set<string>();
  const entries: NetworkMandate[] = JSON.parse(env.NETWORK_DIRECTORY ?? '[]');
  check(Array.isArray(entries), 503);
  for (const m of entries) {
    // Only the configured directory may supply endpoints. Never follow redirects.
    check(
      account(m.owner) &&
        !directory.has(m.owner) &&
        validId(m.keyId) &&
        typeof m.publicKey === 'string' &&
        !delegates.has(m.publicKey) &&
        validInstant(m.validFrom) &&
        validInstant(m.expiresAt) &&
        m.validFrom < m.expiresAt &&
        /^0x(?:[0-9a-fA-F]{2})+$/.test(m.signature) &&
        typeof m.endpoint === 'string' &&
        m.endpoint.startsWith('https://') &&
        m.endpoint === new URL(m.endpoint).origin + peerPath,
      503,
    );
    check(
      !m.publicClaims ||
        (Array.isArray(m.publicClaims) &&
          m.publicClaims.length <= 8 &&
          m.publicClaims.every((uid) => typeof uid === 'string' && /^0x[0-9a-f]{64}$/.test(uid))),
      503,
    );
    delegates.add(m.publicKey);
    directory.set(m.owner, m);
  }
  // Request-scoped only. Do not cache authorizations or observations across requests.
  const proofs = new Map<string, Promise<boolean>>();
  function once<K, V>(fn: (k: K) => Promise<V>) {
    const requests = new Map<K, Promise<V>>();
    return (k: K) => {
      if (!requests.has(k)) requests.set(k, fn(k));
      return requests.get(k)!;
    };
  }
  const retired = new Map<string, NetworkMandate[]>();
  const entry = once(async (id: string) => {
    if (!personal) return directory.get(id);
    if (!account(id)) return;
    const local = fresh?.active?.owner === id;
    const status = local ? fresh : await personal.op(id, { kind: 'read' });
    const m = status?.active,
      witness = status?.witness;
    if (
      !status?.enabled ||
      !m ||
      m.owner !== id ||
      m.endpoint !== endpoint ||
      m.publicClaims?.length ||
      !witness ||
      witness.owner !== id ||
      !(now() < witness.expiresAt) ||
      (!local && !(await personal.verify(id, witness)))
    )
      return;
    // An enrollment renewal preserves old signatures through their original
    // lifetime. An explicit removal destroys these bindings along with the key.
    if (status.retired) retired.set(id, status.retired);
    return m;
  });
  const ethereum = ethereumNetwork({
    naming: {
      resolveName: once((name: string) => ports.naming.resolveName(name)),
      reverseResolve: once((id: Address) => ports.naming.reverseResolve(id)),
    },
    ...(ports.registry ? { registry: ports.registry } : {}),
    policies: chainId === 34348 && env.NETWORK_PUBLIC_CLAIMS ? JSON.parse(env.NETWORK_PUBLIC_CLAIMS) : [],
    // No graph discovery. The issuer's mandate must sign each released public UID.
    claims: async (id) => ((await member(id, context)) ? ((await entry(id))?.publicClaims ?? []) : []),
  });

  async function primaryName(person: string) {
    if (!account(person) || !(await entry(person))) return null;
    return ethereum.name(person);
  }
  async function lookup(name: string) {
    const id = await ethereum.lookup(name);
    return id && (await member(id, context)) && (await primaryName(id)) === name ? id : null;
  }
  async function member(id: string, app: string) {
    const m = await entry(id);
    if (!m || app !== context || now() < m.validFrom || now() >= m.expiresAt) return false;
    if (!proofs.has(id)) proofs.set(id, ports.check(m.owner, hashTypedData(mandateData(chainId, m)), m.signature));
    return (await proofs.get(id)!) && !!(await primaryName(id)) && now() < m.expiresAt;
  }
  const publicKey = once(importPublicKey);
  const resolve = keyResolver(async (issuer, keyId) => {
    if (!(await member(issuer, context))) return null;
    let m = await entry(issuer);
    if (!m) return null;
    if (m.keyId !== keyId) {
      m = retired
        .get(issuer)
        ?.find((old) => old.keyId === keyId && old.owner === issuer && old.endpoint === endpoint && old.expiresAt <= now());
      if (!m || !(await ports.check(m.owner, hashTypedData(mandateData(chainId, m)), m.signature))) return null;
    }
    return { issuer, keyId, publicKey: await publicKey(m.publicKey), validFrom: m.validFrom, retiredAt: m.expiresAt };
  });
  async function agent(owner: string, targets?: ReadonlySet<string> | 'requestCount') {
    const m = await entry(owner);
    check(m && m.endpoint === endpoint && (await member(owner, context)));
    let signer: Signer;
    if (personal) {
      signer = {
        issuer: m.owner,
        keyId: m.keyId,
        async signBytes(bytes) {
          const { signature } = await personal.op(m.owner, {
            kind: 'sign',
            message: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
          });
          check(signature && /^0x[0-9a-f]{128}$/.test(signature), 503);
          return Uint8Array.from(hexToBytes(signature)).buffer;
        },
      };
    } else {
      const secret = JSON.parse(env.NETWORK_PRIVATE_KEYS!)[owner];
      check(typeof secret === 'string' && /^[A-Za-z0-9_-]+$/.test(secret), 503);
      const key = Uint8Array.from(atob(secret.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      const privateKey = await crypto.subtle.importKey('pkcs8', key, 'Ed25519', false, ['sign']);
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      const signature = await crypto.subtle.sign('Ed25519', privateKey, challenge);
      check(await crypto.subtle.verify('Ed25519', await publicKey(m.publicKey), signature, challenge), 503);
      signer = { issuer: owner, keyId: m.keyId, privateKey };
    }
    const vault = ports.vault(owner, personal ? m.keyId : undefined);
    const runtime = createAgent({
      context,
      member,
      resolve,
      now,
      name: primaryName,
      lookup,
      attestations: targets ? undefined : ethereum.attestations,
      signer,
      vault: {
        async read() {
          check(await member(owner, context));
          const state = await vault.read().catch(storageError);
          if (!targets) return state;
          // Keep both background reads free of outbox retries. For the bell,
          // narrow the same first 100 links as Requests before resolving names.
          // Leave the actual incoming decision to the ordinary agent view.
          const at = now();
          const links = targets === 'requestCount'
            ? state.links.slice(0, 100).filter((link) => {
                const peer = link.peer;
                return peer?.body.state === 'standing' && peer.body.respondsTo === null && peer.expiresAt > at &&
                  !link.blocked && !link.closed.includes(peer.body.attempt) && !active(link, at);
              })
            : state.links.filter((link) => targets.has(link.person));
          check(new Set(links.map((link) => link.person)).size === links.length, 503);
          return { ...state, links, outbox: [] };
        },
        async update(fn) {
          check(!targets && (await member(owner, context)));
          return vault
            .update((state) => {
              check(now() < m.expiresAt);
              return fn(state);
            })
            .catch(storageError);
        },
      },
      async send(to, envelope): Promise<unknown> {
        check(targets !== 'requestCount');
        const peer = await entry(to);
        check(peer && (await member(to, context)));
        // Same operator, separate authority. The recipient still verifies the envelope.
        if (peer.endpoint === endpoint) return (await agent(to)).receive(envelope);
        const response = await (ports.transport ?? fetch)(peer.endpoint, {
          method: 'POST',
          // Use manual mode in Workers so an envelope never reaches a redirect target.
          redirect: 'manual',
          cache: 'no-store',
          credentials: 'omit',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ recipient: to, envelope }),
        });
        check(response.ok && !response.redirected, 503);
        return jsonBody(response, 512 * 1024);
      },
    });
    // Only the authenticated owner's view can render this optional facet.
    // Existing AP relationships never become links, routes or share authority.
    return {
      ...runtime,
      // Read-only preflight. A public handle permits neither a network
      // offer nor a message. The chosen action still needs its own authority.
      async inviteTarget(name: unknown, expected: unknown) {
        check(personal && !targets, 404);
        check(typeof name === 'string', 404);
        const person = await ethereum.lookup(name);
        check(person && person !== owner, 404);
        check(expected === undefined || expected === person, 409);
        const senderName = await primaryName(owner);
        check(senderName, 503);
        const target = { owner, person, name, senderName };
        // Check the exact pair privately, even if the link fell beyond the
        // first page of the caller's view. No peer data leaves this agent.
        async function available(id: string, keyId: string, peer: string) {
          const state = await ports.vault(id, keyId).read().catch(storageError);
          check(state.owner === id && (!state.context || state.context === context), 503);
          for (const link of state.links) {
            if (link.person !== peer) continue;
            check(!link.blocked, 404);
            check(link.closed.includes(attempt(link)), id === owner ? 409 : 404);
          }
        }
        await available(owner, m.keyId, person);
        const status = await personal.op(person, { kind: 'invite' });
        if (status.mayInvite === true && status.enabled === false && !status.storageApproved)
          return { ...target, mode: 'message' };
        check(status.enabled, 404);
        // Require the ordinary signed membership and name checks on a
        // direct request. A refusal or outage never selects another channel.
        const resolved = await runtime.execute({ action: 'resolve', name });
        check(resolved.person === person && resolved.name === name, 404);
        const peer = await entry(person);
        check(peer, 404);
        await available(person, peer.keyId, owner);
        return { ...target, mode: 'connect' };
      },
      async execute(input: unknown) {
        const view = await runtime.execute(input);
        if (
          targets ||
          !personal ||
          !ports.existing ||
          view.profile?.includeExisting !== true ||
          (input as { action?: unknown })?.action !== 'view'
        )
          return view;
        const existing = ports.existing;
        return boundedExisting<typeof view>(
          async (signal) => {
            const existingConnections: { person: string; name: string }[] = [];
            const partial = { ...view, existingCoverage: 'partial', existingConnections };
            const start = await vault.read().catch(() => null);
            if (signal.aborted || !start || !includesExisting(start, m.owner)) return view;
            const source = existing();
            const peers = await source.candidates(m.owner).catch(() => []);
            const excluded = new Set(start.links.map((l) => l.person));
            // Any lifecycle at either end takes precedence, including a suppressed,
            // pending, withdrawn or blocked link. Never revive it through this view.
            for (let index = 0; !signal.aborted && index < peers.length; index += 4) {
              const rows = await Promise.all(
                peers.slice(index, index + 4).map(async (person) => {
                  try {
                    if (signal.aborted || person === m.owner || excluded.has(person)) return;
                    const allowed = async () => {
                      if (signal.aborted) return false;
                      const binding = await entry(person);
                      if (
                        signal.aborted ||
                        !binding ||
                        binding.endpoint !== endpoint ||
                        !(await member(person, context)) ||
                        signal.aborted
                      )
                        return false;
                      const state = await ports.vault(person, binding.keyId).read();
                      return (
                        !signal.aborted &&
                        includesExisting(state, person) &&
                        !state.links.some((link) => link.person === m.owner)
                      );
                    };
                    if (!(await source.reciprocal(m.owner, person, allowed, signal)) || !(await allowed())) return;
                    const name = await primaryName(person);
                    if (name) return { person, name };
                  } catch {
                    /* Omit records with incomplete or unavailable evidence. */
                  }
                }),
              );
              for (const row of rows)
                if (row && !excluded.has(row.person)) {
                  excluded.add(row.person);
                  existingConnections.push(row);
                }
            }
            if (signal.aborted) return view;
            const end = await vault.read().catch(() => null);
            return end && includesExisting(end, m.owner) && end.revision === start.revision && now() < m.expiresAt
              ? partial
              : view;
          },
          { ...view, existingConnections: [], existingCoverage: 'partial' } as typeof view,
        );
      },
    };
  }
  return agent;
}

/** Enrollment is limited to local, named members with a live owner-signed mandate.
 * This check neither opens their record nor issues a grant. */
export async function networkEligible(owner: string, env: NetworkEnv, ports: NetworkPorts): Promise<boolean> {
  if (!networkSite(env) || !account(owner)) return false;
  try {
    await host(env, ports)(owner);
    return true;
  } catch {
    return false;
  }
}

export async function handleNetwork(req: Request, env: NetworkEnv, ports: NetworkPorts): Promise<Response> {
  const url = new URL(req.url);
  const peer = url.pathname === peerPath;
  const reply = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
  try {
    const site = networkSite(env);
    check(site && (site === faithnetNetwork || selfService(env)) && req.method === 'POST' && !url.search && !req.headers.has('cookie'));
    const personal = selfService(env) ? ports.personal : undefined;
    check((personal ? networkSite(env)?.runtime : env.NETWORK_HOST) === url.origin, 503);
    if (peer) {
      // Self-service agents communicate only in-process through signed packets.
      check(!personal);
      check(!req.headers.has('origin') && !req.headers.has('authorization'));
      const { recipient, envelope } = await jsonBody(req, 512 * 1024);
      check(account(recipient) && envelope && typeof envelope === 'object' && !Array.isArray(envelope));
      const packet = envelope as Record<string, unknown>;
      check(
        packet.audience === recipient &&
          account(packet.issuer) &&
          packet.issuer !== recipient &&
          validId(packet.keyId) &&
          validId(packet.signature),
      );
      return reply(await (await host(env, ports)(recipient)).receive(envelope));
    }
    if (url.pathname !== '/network' || req.headers.get('origin') !== origin)
      throw new NetworkProblem('network_origin_denied');
    if (!/^Bearer \S+$/.test(req.headers.get('authorization') ?? ''))
      throw new NetworkProblem('network_session_required', 401);
    const who = await ports.caller();
    if (!who.ok) {
      if (who.status === 401) throw new NetworkProblem('network_session_required', 401);
      if (who.status >= 500) throw new NetworkProblem('network_unavailable', 503);
      throw new NetworkProblem('network_account_mismatch');
    }
    const owner = who.sa.toLowerCase();
    if (who.app !== context || !account(owner)) throw new NetworkProblem('network_account_mismatch');
    const body = await jsonBody(req, 64 * 1024);
    if (body.owner !== owner) throw new NetworkProblem('network_account_mismatch');
    const countOnly = body.action === 'requestCount';
    let targets: Set<string> | undefined;
    if (body.action === 'shareAccess') {
      const list = body.targets;
      check(
        Array.isArray(list) &&
          list.length > 0 &&
          list.length <= 100 &&
          list.every((person) => account(person) && person !== owner) &&
          new Set(list).size === list.length,
        400,
      );
      targets = new Set(list);
    }
    try {
      let fresh: Enrollment | undefined;
      if (personal) {
        const witness = await personal.membership(owner, req.headers.get('authorization')!.slice(7)).catch((error) => {
          // Only the authenticated member can see which check needs attention.
          // Never forward upstream messages, grant material or agent identifiers.
          if (error instanceof GovernorWitnessUnavailable) {
            if (error.reason === 'grantRequired') throw new NetworkProblem('network_workspace_access_required', 503);
            if (error.reason === 'authorityUnavailable') throw new NetworkProblem('network_authority_unavailable', 503);
            throw new NetworkProblem('network_workspace_unavailable', 503);
          }
          if (error instanceof AuthorityUnavailable) {
            if (error.source === 'links') throw new NetworkProblem('network_account_links_unavailable', 503);
            if (error.source === 'chain') throw new NetworkProblem('network_authority_unavailable', 503);
          }
          throw new NetworkProblem('network_membership_unavailable', 503);
        });
        if (!witness || witness.owner !== owner) throw new NetworkProblem('network_membership_required');
        const name = await requireOwnerName(owner, ports);
        // Public profile setup is available before the optional vault opt-in.
        // Read only the signed-in person's primary name, never a supplied target.
        if (body.action === 'publicProfile') {
          check(ports.directory, 503);
          return reply(await publicProfile(ports.directory(), owner, name));
        }
        // The bell checks current membership and existing vault access without
        // creating an enrollment or persisting a membership refresh.
        if (countOnly) {
          check(witness.app === context && validInstant(witness.expiresAt) && (ports.now ?? Date.now)() < witness.expiresAt);
          const enrollment = await personal.op(owner, { kind: 'read' }).catch(storageError);
          fresh = { ...enrollment, witness };
        } else {
          fresh = await personal.op(owner, { kind: 'present', witness }).catch(storageError);
        }
        if (!fresh.enabled || !fresh.active) throw new NetworkApprovalRequired(owner);
      }
      const agent = await host(env, ports, fresh)(owner, countOnly ? 'requestCount' : targets);
      if (body.action === 'inviteTarget') return reply(await agent.inviteTarget(body.name, body.person));
      if (body.action === 'directory') {
        const terms = searchTerms(body.query);
        check(terms.length, 400);
        check(ports.directory && fresh?.active, 503);
        const state = await ports.vault(owner, fresh.active.keyId).read().catch(storageError);
        check(state.owner === owner, 403);
        const excluded = new Set([owner, ...state.links.filter(link => link.blocked).map(link => link.person)]);
        const found = await findPublicNames(ports.directory(), ports.naming, terms, excluded);
        // Only public facts leave this read. Selecting a result goes through
        // the ordinary membership and signed connection checks independently.
        return reply({ owner, ...found });
      }
      if (countOnly || targets) {
        const view = await agent.execute({ owner, action: 'view' });
        check(view.owner === owner && Array.isArray(view.relationships), 503);
        if (!targets) {
          const count = view.relationships.filter((r) => r.status === 'incoming').length;
          return reply({ owner, action: 'requestCount', count });
        }
        const verified = new Map(view.relationships.filter((r) => r.status === 'active').map((r) => [r.person, r.name]));
        // Return only currently verified results in caller-supplied order. A
        // missing or unchecked target must never authorize a share.
        const connections = [...targets].flatMap((agent) => {
          const name = verified.get(agent);
          return name ? [{ agent, name }] : [];
        });
        return reply({
          owner,
          action: 'shareAccess',
          connections,
          coverage: view.coverage === 'complete' ? 'complete' : 'partial',
        });
      }
      return reply(await agent.execute(body));
    } catch (e) {
      if (e instanceof NetworkApprovalRequired && e.owner === owner)
        return reply({ error: 'network_storage_approval_required' }, 428);
      throw e;
    }
  } catch (e) {
    // Do not leak identities, queries, grants or network paths in logs/errors.
    const status = peer ? 403 : e instanceof NetworkConflict ? 409 : e instanceof NetworkError ? e.status : 503;
    const code = peer
      ? undefined
      : e instanceof NetworkProblem
        ? e.code
        : status === 403
          ? 'network_authorization_failed'
          : status === 503
            ? 'network_unavailable'
            : status === 401
              ? 'network_session_required'
              : undefined;
    return reply({ error: 'Network unavailable', code }, status);
  }
}

// Home's Next.js host matcher can append its capture to the forwarded query.
// This is routing metadata only. The verified owner, endpoint and POST Origin
// remain independently required, regardless of which allowed host was matched.
function consentQuery(query: URLSearchParams, site: NetworkSite) {
  const apps = query.getAll('app');
  const hosts = query.getAll('host');
  return apps.length === 1 && apps[0] === context &&
    (hosts.length === 0 || (hosts.length === 1 && (hosts[0] === new URL(site.home).host || (site === faithnetNetwork && hosts[0] === 'faithnet.me')))) &&
    [...query.keys()].every(key => key === 'app' || key === 'host');
}

// Called only after verifying the Home owner session. The challenge is issued
// by that owner's DO, never assembled from the app's or browser's request.
export async function handleNetworkConsent(
  req: Request,
  env: NetworkEnv,
  ports: NetworkPorts,
  owner: string,
): Promise<Response> {
  const reply = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
  try {
    const url = new URL(req.url);
    const site = networkSite(env);
    check(
      site && (site === faithnetNetwork || selfService(env)) &&
        account(owner) &&
        consentQuery(url.searchParams, site) &&
        url.pathname === '/presence/network-consent' &&
        (req.method === 'GET' || req.method === 'POST'),
    );
    check(ports.personal, 503);
    const { op, verify } = ports.personal;
    const base = { ok: true, owner, app: context };
    if (!selfService(env)) {
      check(req.method === 'GET');
      const eligible = await networkEligible(owner, env, ports);
      const { enabled } = await op(owner, { kind: 'scope' });
      return reply({ ...base, mode: 'managed', eligible, enabled, mandateActive: eligible });
    }
    check(url.origin === site.runtime);
    const result = { ...base, mode: 'personal' };
    let body: Record<string, unknown> | undefined;
    if (req.method === 'POST') {
      check(req.headers.get('origin') === site.home || (site === faithnetNetwork && req.headers.get('origin') === 'https://faithnet.me'));
      body = await jsonBody(req, 20 * 1024);
      check(body.owner === owner);
      // Owners can revoke even after losing membership or changing their name.
      if (body.action === 'remove') {
        const { enabled } = await op(owner, { kind: 'remove' });
        return reply({ ...result, enabled, eligible: false, mandateActive: false });
      }
      check(body.action === 'approve');
    }
    const { witness, active, enabled, storageApproved } = await op(owner, { kind: 'read' });
    const eligible = !!(
      witness &&
      witness.owner === owner &&
      (await verify(owner, witness)) &&
      (await ethereumNetwork({ naming: ports.naming }).name(owner))
    );
    if (body) {
      check(eligible && !active);
      const { digest, signature } = body;
      check(
        typeof digest === 'string' &&
          /^0x[0-9a-f]{64}$/.test(digest) &&
          typeof signature === 'string' &&
          /^0x(?:[0-9a-fA-F]{2}){1,8192}$/.test(signature),
      );
      const saved = await op(owner, { kind: 'approve', digest, signature }).catch(() => null);
      check(saved?.active?.owner === owner && saved.active.endpoint === site.runtime + peerPath);
      return reply({ ...result, enabled: saved.enabled, eligible, mandateActive: true });
    }
    const mandateActive = !!active;
    const challenge = eligible && !active ? (await op(owner, { kind: 'challenge' })).challenge : undefined;
    // Only this owner-facing status may preserve an existing consent across
    // session renewal. Agent operations must still check enabled.
    return reply({ ...result, enabled, eligible, mandateActive, challenge,
      ...(storageApproved && !enabled ? { storageApproved: true } : {}) });
  } catch (e) {
    return reply({ ok: false }, e instanceof NetworkError ? e.status : 503);
  }
}
