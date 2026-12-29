// Spec 455. A single writer owns reviews, code exchange and withdrawal. The signed
// consent stays in the owner's encrypted Vault. The session index contains commitments
// and an encrypted routing address. Neither a Home cookie nor an app secret is stored.
import { accountDigest as digest } from '@agenticprimitives/verifiable-credentials/account';
import { addr, type descriptor, type enrolled, type PrivateAgentGate } from '@ap-home/shared/private-agent';
import {
  workspaceAuthorization, workspaceClients, workspaceDigest, workspaceMember, workspaceProof, workspaceQuery,
  workspaceStatus, type WorkspaceApprovals, type WorkspaceClient, type WorkspaceProof,
} from '@ap-home/shared/workspace-session';
import { hexToBytes, sha256, stringToHex, toHex, type Hex } from 'viem';
import type { z } from 'zod';
import type { PrivateAgentPorts } from './private-agent-gate.js';
import { membershipDigest, membershipWire } from './workspace-consent.js';
import type { privateAgentLedger } from './private-agent-ledger.js';

type Plan = z.infer<typeof descriptor>;
interface Gate {
  ledger: ReturnType<typeof privateAgentLedger>;
  account(owner: Hex): Hex;
  sessionId(owner: Hex, credential: Hex): Hex;
  load(owner: Hex, opened?: { enrollment: unknown }): Promise<(z.infer<typeof enrolled> & { ref: Hex }) | null>;
  wrap(plan: Plan, signature: Hex): Hex;
}
const random = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const challenge = (s: string) => btoa(String.fromCharCode(...sha256(stringToHex(s), 'bytes')))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Every code and every session token is an independent, random 256-bit secret.
// Only the holder can recover the address needed to look up the sealed proof.
async function routingKey(secret: Hex) {
  return crypto.subtle.importKey('raw', new Uint8Array(hexToBytes(secret)), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function sealOwner(secret: Hex, owner: Hex, proof: Hex) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new Uint8Array(hexToBytes(proof)) },
    await routingKey(secret), new Uint8Array(hexToBytes(owner)));
  return toHex(new Uint8Array([...iv, ...new Uint8Array(sealed)]));
}
async function openOwner(secret: Hex, route: Hex, proof: Hex) {
  const data = new Uint8Array(hexToBytes(route));
  const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12), additionalData: new Uint8Array(hexToBytes(proof)) },
    await routingKey(secret), data.slice(12));
  return addr.parse(toHex(new Uint8Array(raw)));
}

export function reservedWorkspace(p: PrivateAgentPorts, gate: Gate): NonNullable<PrivateAgentGate['workspace']> {
  const { sql, now, vault, reader } = p;
  const { ledger, account, sessionId, load, wrap } = gate;
  const run = (query: string, ...values: (string | number)[]) => sql.exec(query, ...values);
  const installed = p.workspace;
  function ensureTables() {
    run(`CREATE TABLE IF NOT EXISTS workspace_reviews (
    scope TEXT PRIMARY KEY, approval TEXT NOT NULL, expires INTEGER NOT NULL, claimed INTEGER NOT NULL)`);
    run(`CREATE TABLE IF NOT EXISTS workspace_sessions (
    scope TEXT PRIMARY KEY, credential TEXT UNIQUE NOT NULL, route TEXT NOT NULL, proof TEXT NOT NULL,
    kind TEXT NOT NULL, expires INTEGER NOT NULL)`);
  }
  if (installed) ensureTables();
  const scopeOf = (owner: Hex, client: string) => digest({ account: account(owner), client });
  const policy = (id: string) => {
    if (!installed) throw Error('workspace_disabled');
    const c = workspaceClients.parse(JSON.parse(installed.clients)).find(x => x.client_id === id);
    if (!c || c.issuer !== p.issuer || c.chainId !== p.chainId || c.town !== installed.town ||
        c.epoch !== installed.epoch || c.factory !== p.factory) throw Error('workspace_not_registered');
    return c;
  };
  const live = (g: WorkspaceProof) => ledger.session(g.homeSession, account(g.owner), g.enrollment) &&
    g.created <= now() && now() < g.expires && ledger.expiry(g.homeSession) >= g.expires &&
    digest(policy(g.client.client_id)) === digest(g.client);
  const invitationQuery = (owner: Hex, { workspace, governor, client_id }: WorkspaceClient) =>
    ({ owner, governor, client_id, workspace });
  async function invitation(owner: Hex, client: WorkspaceClient) {
    if (!reader.workspaceAccept || !reader.workspaceInvitation) throw Error('membership_unavailable');
    const offer = await reader.workspaceInvitation(invitationQuery(owner, client));
    if (!offer || offer.memberAccessDelegation.delegate !== owner || offer.memberAccessDelegation.delegator !== client.governor ||
        !Number.isSafeInteger(offer.expiresAt) || offer.expiresAt <= now()) throw Error('membership_unavailable');
    return offer;
  }
  async function currentMember(g: WorkspaceProof, signature: Hex) {
    const offer = await invitation(g.owner, g.client);
    if (!offer.active || offer.digest !== g.membership?.invitation || offer.expiresAt < g.expires)
      throw Error('membership_unavailable');
    return workspaceMember.parse({ orgAgent: g.client.governor, relationship: 'member', status: 'active',
      memberAccessDelegation: offer.memberAccessDelegation, membershipDelegation: membershipWire(g, signature) });
  }
  async function verify(g: WorkspaceProof, plan: Plan, wrapper: Hex, memberSignature?: Hex) {
    if (!live(g) || !reader.verifyAt || !!g.membership !== !!memberSignature) return null;
    const first = { plan, wrapper, digest: workspaceDigest(g), purpose: 'delegation-grant' as const };
    const second = memberSignature && { ...first, wrapper: memberSignature, digest: membershipDigest(g) };
    // A paired reader checks both signatures and revocation flags at one
    // checkpoint. An unsuccessful joint check never falls back to singles.
    const checks = !second ? [await reader.verifyAt(first)] :
      reader.verifyPairAt ? [await reader.verifyPairAt(first, second)] :
        await Promise.all([reader.verifyAt(first), reader.verifyAt(second)]);
    const evidence = checks[0];
    return evidence && checks.every(e => e && e.epoch === g.client.epoch && e.block === evidence.block &&
      Number.isSafeInteger(e.checkedAt) && e.checkedAt >= g.created && e.checkedAt <= now() && e.checkedAt > now() - 60 &&
      Number.isSafeInteger(e.block) && e.block > 0) && live(g) ? evidence : null;
  }
  return async raw => {
    try {
      const { iss, chainId, command: q } = workspaceQuery.parse(raw);
      if (iss !== p.issuer || chainId !== p.chainId || (!installed && q.op !== 'withdraw' && q.op !== 'list')) return null;
      if ('session' in q) {
        const { agent } = q, me = account(agent), homeSession = sessionId(agent, q.session);
        const pin = ledger.pin(me);
        if (!pin || !ledger.session(homeSession, me, pin.plan as Hex)) return null;
        // Outages or changes in policy cannot prevent a current owner from withdrawing.
        if (q.op === 'withdraw') {
          if (!installed) ensureTables();
          const scope = scopeOf(agent, q.client_id);
          sql.transaction(() => {
            run('DELETE FROM workspace_reviews WHERE scope=?', scope);
            run('DELETE FROM workspace_sessions WHERE scope=?', scope);
          });
          return { withdrawn: true };
        }
        if (q.op === 'list') {
          if (!installed) return { owner: agent, grants: [] };
          const grants: WorkspaceApprovals['grants'] = [];
          // Look up only this owner's scopes. Do not enumerate other accounts or
          // require a live chain to find and withdraw an unexpired approval.
          for (const { client_id } of workspaceClients.parse(JSON.parse(installed.clients))) {
            const scope = scopeOf(agent, client_id);
            const row = run('SELECT proof, expires FROM workspace_sessions WHERE scope=? AND expires>?', scope, now())[0];
            if (!row) continue;
            let details: WorkspaceApprovals['grants'][number]['details'] = null;
            try {
              const ref = row.proof as Hex;
              const grant = workspaceAuthorization.parse(await vault.read(agent, ref));
              const { owner, client } = grant.proof;
              if (digest(grant) === ref && owner === agent && client.client_id === client_id &&
                  client.issuer === iss && client.chainId === chainId) {
                details = { clientName: client.clientName, workspace: client.workspace,
                  origin: new URL(client.redirect_uri).origin, actions: client.operations,
                  ...(grant.proof.membership && { membership: grant.proof.membership.action, governor: client.governor }) };
              }
            } catch { /* Withdrawal stays available without vault metadata. */ }
            if (run('SELECT scope FROM workspace_sessions WHERE scope=? AND proof=? AND expires>?',
              scope, row.proof as Hex, now()).length)
              grants.push({ client_id, expires: Number(row.expires), details });
          }
          return ledger.session(homeSession, me, pin.plan as Hex) ? { owner: agent, grants } : null;
        }
        const request = q.request, client = policy(request.client_id), scope = scopeOf(agent, client.client_id);
        if (client.redirect_uri !== request.redirect_uri || !reader.verifyAt) return null;
        const active = await load(agent);
        if (!active?.custody || (active.method !== 'email' && active.method !== 'google') ||
            !ledger.session(homeSession, me, active.ref)) return null;
        const offer = client.membership ? await invitation(agent, client) : null;
        const expires = Math.min(ledger.expiry(homeSession), offer?.expiresAt ?? Infinity), requestDigest = digest(request);
        if (expires <= now() || !ledger.session(homeSession, me, active.ref)) return null;
        const membership = offer && { invitation: offer.digest, action: offer.active ? 'renew' as const : 'join' as const, expires };
        const commitment = (review: Hex) => digest({ homeSession, enrollment: active.ref, client, review, requestDigest, expires,
          ...(membership && { membership }) });
        if (q.op === 'review') {
          const review = random();
          run('DELETE FROM workspace_reviews WHERE expires<=?', now());
          run('DELETE FROM workspace_sessions WHERE expires<=?', now());
          run('INSERT OR REPLACE INTO workspace_reviews VALUES (?,?,?,0)', scope, commitment(review), Math.min(now() + 120, expires));
          return { review, expires, clientName: client.clientName, workspace: client.workspace, governor: client.governor,
            origin: new URL(client.redirect_uri).origin, owner: agent, actions: client.operations,
            ...(membership && { membership: membership.action }) };
        }
        if (q.membership !== membership?.action) return null;
        const approval = commitment(q.review);
        if (!run('UPDATE workspace_reviews SET claimed=1 WHERE scope=? AND approval=? AND expires>? AND claimed=0 RETURNING scope',
          scope, approval, now()).length) return null;
        const proof = workspaceProof.parse({ profile: 'ap-home-workspace-consent-v1', client, owner: agent,
          enrollment: active.ref, homeSession, session: random(), sessionKey: request.session_key,
          method: active.method, initializationDigest: active.plan.initializationDigest, chainId,
          requestDigest, codeChallenge: request.code_challenge, created: now(), expires,
          ...(membership && { membership: { ...membership, salt: random() } }) });
        const authorized = () => live(proof) && run(
          'SELECT scope FROM workspace_reviews WHERE scope=? AND approval=? AND claimed=1 AND expires>?',
          scope, approval, now()).length > 0;
        const { signer, ...subject } = active.custody;
        const key = await p.custodian(subject);
        if (key.cSub.toLowerCase() !== signer || !authorized()) return null;
        const [signature, member] = await Promise.all([
          key.sign(workspaceDigest(proof), { kind: 'workspace', agent, proof }),
          membership && key.sign(membershipDigest(proof), { kind: 'workspace-member', agent, proof }),
        ]);
        const wrapper = wrap(active.plan, signature);
        const memberSignature = member ? wrap(active.plan, member) : undefined;
        if (!authorized() || !await verify(proof, active.plan, wrapper, memberSignature) || !authorized()) return null;
        const grant = workspaceAuthorization.parse({ proof, plan: active.plan, wrapper, ...(memberSignature && { memberSignature }) });
        const ref = digest(grant), code = random();
        if (!await vault.put(agent, ref, grant)) return null;
        const route = await sealOwner(code, agent, ref);
        // Joining is a distinct, durable decision. Never send it on review or
        // after local withdrawal. A lost response cannot issue an unchecked code.
        if (membership && memberSignature) {
          if (!authorized() || !await reader.workspaceAccept?.({ ...invitationQuery(agent, client),
            digest: membership.invitation, authorization: grant, membershipDelegation: membershipWire(proof, memberSignature) }) ||
            !authorized()) return null;
          await currentMember(proof, memberSignature);
        }
        const url = new URL(client.redirect_uri);
        url.searchParams.set('code', code);
        url.searchParams.set('state', request.state);
        return sql.transaction(() => {
          if (!live(proof) || !run('DELETE FROM workspace_reviews WHERE scope=? AND approval=? AND claimed=1 AND expires>? RETURNING scope',
            scope, approval, now()).length) return null;
          run("INSERT OR REPLACE INTO workspace_sessions VALUES (?,?,?,?,'code',?)",
            scope, digest({ code }), route, ref, Math.min(now() + 60, expires));
          return { redirect: url.href };
        });
      }

      const exchange = q.op === 'token';
      const secret = exchange ? q.code : q.sessionToken;
      const key = exchange ? digest({ code: secret }) : digest({ token: secret });
      const row = run('SELECT * FROM workspace_sessions WHERE credential=? AND kind=? AND expires>?',
        key, exchange ? 'code' : 'token', now())[0];
      if (!row) return null;
      const ref = row.proof as Hex, owner = await openOwner(secret, row.route as Hex, ref);
      // Real Vault can authenticate both immutable rows in one call. Pin the
      // request to this ledger's enrollment, then independently recheck it in load.
      const pin = ledger.pin(account(owner));
      if (!pin || pin.frozen !== 0) return null;
      const opened = vault.readWorkspace ? await vault.readWorkspace(owner, ref, pin.plan as Hex) :
        { authorization: await vault.read(owner, ref), enrollment: undefined };
      if (!opened) return null;
      const grant = workspaceAuthorization.parse(opened.authorization);
      const { proof: g, plan, wrapper } = grant, c = g.client;
      if (digest(grant) !== ref || g.owner !== owner || row.scope !== scopeOf(owner, c.client_id) || !live(g)) return null;
      if (exchange && (q.client_id !== c.client_id || q.redirect_uri !== c.redirect_uri ||
          g.codeChallenge !== challenge(q.code_verifier))) return null;
      // Only a sealed proof for this live session reaches the verifier.
      // Recheck the governor after both private reads and before any release.
      const [active, evidence] = await Promise.all([
        load(owner, vault.readWorkspace ? opened : undefined), verify(g, plan, wrapper, grant.memberSignature),
      ]);
      if (!active || !evidence || active.ref !== g.enrollment || active.method !== g.method || digest(active.plan) !== digest(plan))
        return null;
      const member = grant.memberSignature && await currentMember(g, grant.memberSignature);
      if (evidence.checkedAt <= now() - 60) return null;
      const status = workspaceStatus.parse({ active: true, issuer: iss, origin: new URL(c.redirect_uri).origin,
        audience: c.client_id, town: c.town, chainId, epoch: c.epoch, workspace: c.workspace, owner,
        enrollment: digest({ scope: row.scope, enrollment: g.enrollment }), session: g.session, sessionKey: g.sessionKey,
        operations: c.operations, issuedAt: g.created, expiresAt: g.expires, factory: c.factory,
        configuration: plan.initializationDigest, block: evidence.block, checkedAt: evidence.checkedAt });
      if (exchange) {
        const sessionToken = random(), route = await sealOwner(sessionToken, owner, ref);
        // Atomically replace exactly one unspent code. A racing withdrawal always wins.
        if (!live(g) || !run(`UPDATE workspace_sessions SET credential=?,route=?,kind='token',expires=?
          WHERE credential=? AND proof=? AND kind='code' AND expires>? RETURNING scope`,
          digest({ token: sessionToken }), route, g.expires, key, ref, now()).length) return null;
        return { sessionToken, ...status };
      }
      if (!live(g) || !run("SELECT scope FROM workspace_sessions WHERE credential=? AND proof=? AND kind='token' AND expires>?",
        key, ref, now()).length) return null;
      return q.op === 'related-orgs' ? { owner, governor: c.governor, session: g.session, ...(member && { member }) } : status;
    } catch { return null; }
  };
}
