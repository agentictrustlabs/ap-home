// Spec 471 step 2. The one place that accepts a `reserved-app-access` permission, inside the private gate.
//
// Approval: the person's current Home session, a one-use review, their initial credential's signature over the exact
// terms, checked through the undeployed account (ERC-6492), sealed in their vault.
// Use: the app's registered key signs every request. The gate reads the permission's row and the chain's answer
// ("no code at this address") on EVERY request. A withdrawn, expired, unregistered or deployed one gets nothing.
import { accountDigest as digest } from '@agenticprimitives/verifiable-credentials/account';
import {
  APP_ACCESS_SECONDS, APP_CONTINUE_SECONDS, APP_REQUESTS_PER_MINUTE, APP_REQUEST_SECONDS, appAccess, appAccessDigest, appAccessGrant,
  appAccessQuery, appCarryRequest, appRecordRequest, appRequestDigest, checkedAppRecordReply, reservedApps,
  type AppAccessReply, type AppCarryRequest, type AppRecordReply, type AppRecordRequest, type ReservedAppRecords,
} from '@ap-home/shared/app-access';
import type { PrivateAgentGate, descriptor, enrolled } from '@ap-home/shared/private-agent';
import { recoverAddress, recoverMessageAddress, toHex, type Hex } from 'viem';
import type { z } from 'zod';
import type { PrivateAgentPorts } from './private-agent-gate.js';
import type { privateAgentLedger } from './private-agent-ledger.js';
import { verifyPrivatePasskey } from './private-agent-passkey.js';

type Plan = z.infer<typeof descriptor>;
type Controller = { custodians: readonly string[]; initialPasskeyCredentialIdDigest: Hex; initialPasskeyX: bigint; initialPasskeyY: bigint };
interface Gate {
  ledger: ReturnType<typeof privateAgentLedger>;
  account(owner: Hex): Hex;
  sessionId(owner: Hex, credential: Hex): Hex;
  load(owner: Hex, required?: 'deployed' | 'undeployed'): Promise<(z.infer<typeof enrolled> & { ref: Hex }) | null>;
  wrap(plan: Plan, signature: Hex): Hex;
  controller(plan: Plan): Controller;
}
const random = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const refused = (why: Extract<AppRecordReply, { refused: string }>['refused']): AppRecordReply => ({ refused: why });

/** Is this the registered app, asking now? Needs no storage, so the runtime's binding asks it before the one shared gate
 *  is woken. The gate asks it again. */
export async function appRequestIsSigned(q: AppRecordRequest, installed: string | undefined, now: number): Promise<boolean> {
  const app = installed ? reservedApps.parse(JSON.parse(installed)).find(a => a.client_id === q.client_id) : undefined;
  if (!app || Math.abs(now - q.at) > APP_REQUEST_SECONDS) return false;
  const { signature, ...request } = q;
  return (await recoverAddress({ hash: appRequestDigest(request), signature })).toLowerCase() === app.key;
}

export function reservedAppAccess(p: PrivateAgentPorts, gate: Gate): ReservedAppRecords & { apps: NonNullable<PrivateAgentGate['apps']> } {
  const { issuer: iss, chainId, now, vault, reader } = p;
  const { ledger, account, sessionId, load, wrap } = gate;
  const installed = p.apps ? reservedApps.parse(JSON.parse(p.apps)) : [];
  const policy = (id: string) => installed.find(a => a.client_id === id) ?? null;
  const scopeOf = (owner: Hex, client: string) => digest({ account: account(owner), app: client });

  async function apps(raw: unknown): Promise<AppAccessReply | null> {
    try {
      const { command: q, ...at } = appAccessQuery.parse(raw);
      if (at.iss !== iss || at.chainId !== chainId) return null;
      const { agent } = q, me = account(agent), id = sessionId(agent, q.session), pin = ledger.pin(me);
      if (!pin || !ledger.session(id, me, pin.plan as Hex)) return null;
      // Withdrawing and listing need no chain, no vault and no registration: an outage must not keep an app in.
      if (q.op === 'withdraw') { ledger.withdrawApp(scopeOf(agent, q.client_id)); return { op: q.op }; }
      if (q.op === 'list') return { op: q.op, owner: agent, apps: ledger.apps(me).map(r => ({
        client_id: String(r.client), name: policy(String(r.client))?.name ?? null, expires: Number(r.expires) })) };

      const app = policy(q.client_id), scope = scopeOf(agent, q.client_id);
      if (!app || !vault.app || app.key === agent) return null;
      if (q.op === 'continue') {
        const given = () => ledger.givenApp(scope, me, app.key), access = given();
        if (!access || access.expires < now() + APP_CONTINUE_SECONDS || await reader.state(agent) !== 'undeployed' ||
            !ledger.session(id, me, pin.plan as Hex) || given()?.ref !== access.ref) return null;
        return { op: q.op, ref: access.ref, client_id: app.client_id, app: app.key, owner: agent, expires: access.expires };
      }
      const active = await load(agent);
      const current = () => !!active && ledger.session(id, me, active.ref);
      if (!active || !current()) return null;
      const { plan, method } = active;
      // The first controller, read from the exact creation call this person enrolled with. Never from the request.
      const init = method === 'passkey' || method === 'siwe-eoa' ? gate.controller(plan) : null;
      const terms = (nonce: Hex, created: number) => appAccessGrant.parse({
        profile: 'ap-reserved-app-access-v1', iss, chainId, owner: agent, enrollment: active.ref,
        initializationDigest: plan.initializationDigest, method,
        controller: method === 'siwe-eoa' ? init?.custodians[0]?.toLowerCase() : null,
        client_id: app.client_id, app: app.key, folder: app.folder, operations: ['record.read', 'record.save'],
        nonce, created, expires: created + APP_ACCESS_SECONDS,
      });
      if (q.op === 'prepare') {
        const grant = terms(random(), now());
        return ledger.prepareApp(id, me, active.ref, scope, grant.nonce, grant.created)
          ? { op: q.op, name: app.name, grant, digest: appAccessDigest(grant) } : null;
      }
      const created = ledger.claimApp(id, me, active.ref, scope, q.nonce);
      if (created === null) return null;
      const grant = terms(q.nonce, created), signed = appAccessDigest(grant);
      let signature: Hex;
      if (method === 'email' || method === 'google') {
        if (q.signature !== undefined || !active.custody) return null;
        const { signer, ...subject } = active.custody;
        const key = await p.custodian(subject);
        if (key.cSub.toLowerCase() !== signer || !current()) return null;
        signature = await key.sign(signed, { kind: 'app', agent, grant });
      } else {
        if (!q.signature) return null;
        signature = q.signature;
        if (method === 'passkey') {
          if (!init || !await verifyPrivatePasskey({ kind: 'passkey', signature, challenge: signed,
            credentialIdDigest: init.initialPasskeyCredentialIdDigest, x: toHex(init.initialPasskeyX, { size: 32 }),
            y: toHex(init.initialPasskeyY, { size: 32 }) }, iss)) return null;
        } else if (signature.length !== 132 ||
            (await recoverMessageAddress({ message: { raw: signed }, signature })).toLowerCase() !== grant.controller) return null;
      }
      const record = appAccess.parse({ grant, wrapper: wrap(plan, signature) }), ref = digest(record);
      if (await reader.verify({ plan, purpose: 'delegation-grant', digest: signed, wrapper: record.wrapper }) !== true ||
          !current() || !await vault.put(agent, ref, record) || await reader.state(agent) !== 'undeployed' ||
          !ledger.enableApp(id, me, active.ref, scope, grant.nonce, app.client_id, ref, app.key, grant.expires)) return null;
      return { op: q.op, ref, client_id: app.client_id, app: app.key, owner: agent, expires: grant.expires };
    } catch { return null; }
  }

  async function appRecord(raw: unknown): Promise<AppRecordReply | null> {
    try {
      const q = appRecordRequest.parse(raw);
      const app = policy(q.client_id);
      // One answer for every way of not being allowed. An app that cannot sign learns nothing about the person.
      if (q.iss !== iss || q.chainId !== chainId || !app || !vault.app ||
          !await appRequestIsSigned(q, p.apps, now())) return refused('not_allowed');
      const { owner, command } = q, me = account(owner), scope = scopeOf(owner, app.client_id);
      const live = () => ledger.app(scope, me, q.ref, app.key);
      const access = live();
      if (!access) return refused('not_allowed');
      if (!ledger.useApp(scope, APP_REQUESTS_PER_MINUTE)) return refused('busy');
      const ask = () => vault.app!({ owner, enrollment: access.plan, client_id: app.client_id, folder: app.folder,
        expires: Math.min(access.expires, now() + 60), command });
      // A read is asked for beside the chain and released only if the chain agrees. A save waits for the chain.
      const reading = command.op === 'save' ? null : ask().catch(() => null);
      const state = await reader.state(owner);
      if (state !== 'undeployed') return refused(state === 'deployed' ? 'deployed' : 'unavailable');
      if (!live()) return refused('not_allowed');
      const answer = checkedAppRecordReply(command, await (reading ?? ask()));
      if (!live()) return refused('not_allowed');
      return answer ?? refused('unavailable');
    } catch { return refused('unavailable'); }
  }

  // The runtime verified the deployed account's own revocable delegation to `app` before calling this. Reads only.
  async function appCarry(raw: AppCarryRequest): Promise<AppRecordReply | null> {
    try {
      const q = appCarryRequest.parse(raw), app = policy(q.client_id);
      if (q.iss !== iss || q.chainId !== chainId || !app || app.key !== q.app || !vault.app) return refused('not_allowed');
      // Someone who never had a private account here has nothing to carry. That is an answer, not a failure.
      if (!ledger.pin(account(q.owner))) return q.command.op === 'list' ? { op: 'list', records: [] } : { op: 'read', record: null };
      const active = await load(q.owner, 'deployed');
      if (!active) return refused('unavailable');
      return checkedAppRecordReply(q.command, await vault.app({ owner: q.owner, enrollment: active.ref,
        client_id: app.client_id, folder: app.folder, expires: now() + 60, command: q.command })) ?? refused('unavailable');
    } catch { return refused('unavailable'); }
  }
  return { apps, appRecord, appCarry };
}
