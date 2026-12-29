// Spec 471 step 2, Ring 0 spec 472. Where a person allows an app, and stops it: part of their Home's sign-in, not of the
// app's path. The person's current Home session, a one-use review and their initial credential's signature over the exact
// terms, checked through the undeployed account (ERC-6492). The permission is then a record in their vault. The app never
// comes here: it asks their agent (`app-library.ts`), and the vault reads the permission with every record.
import { accountDigest as digest } from '@agenticprimitives/verifiable-credentials/account';
import { APP_ACCESS_SECONDS, APP_CONTINUE_SECONDS, appAccess, appAccessDigest, appAccessGrant, appAccessQuery, reservedApps,
  type AppAccessReply } from '@ap-home/shared/app-access';
import type { PrivateAgentGate, descriptor, enrolled } from '@ap-home/shared/private-agent';
import { recoverMessageAddress, toHex, type Hex } from 'viem';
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

export function reservedAppAccess(p: PrivateAgentPorts, gate: Gate): { apps: NonNullable<PrivateAgentGate['apps']> } {
  const { issuer: iss, chainId, now, vault, reader } = p;
  const { ledger, account, sessionId, load, wrap } = gate;
  // Called on the binding itself: a service binding's methods have no life apart from it.
  const store = { permitApp: (o: Hex, r: Hex) => vault.permitApp!(o, r), permittedApps: (o: Hex) => vault.permittedApps!(o), stopApp: (o: Hex, c: string) => vault.stopApp!(o, c) };
  const installed = p.apps ? reservedApps.parse(JSON.parse(p.apps)) : [];
  const policy = (id: string) => installed.find(a => a.client_id === id) ?? null;
  const scopeOf = (owner: Hex, client: string) => digest({ account: account(owner), app: client });

  async function apps(raw: unknown): Promise<AppAccessReply | null> {
    try {
      const { command: q, ...at } = appAccessQuery.parse(raw);
      if (at.iss !== iss || at.chainId !== chainId) return null;
      const { agent } = q, me = account(agent), id = sessionId(agent, q.session), pin = ledger.pin(me);
      if (!pin || !ledger.session(id, me, pin.plan as Hex)) return null;
      // Withdrawing and listing need no chain and no registration. The review goes first, so an approval on its way
      // cannot outlive this. If the vault cannot be reached the person is told, and nothing of theirs is open either.
      if (q.op === 'withdraw') {
        ledger.dropReview(scopeOf(agent, q.client_id));
        await store.stopApp(agent, q.client_id);
        // Said only once the vault itself shows it stopped.
        return (await store.permittedApps(agent)).some(r => r.client_id === q.client_id) ? null : { op: q.op };
      }
      if (q.op === 'list') return { op: q.op, owner: agent, apps: (await store.permittedApps(agent)).filter(r => r.enrollment === pin.plan)
        .map(r => ({ client_id: r.client_id, name: policy(r.client_id)?.name ?? null, expires: r.expires })) };

      const app = policy(q.client_id), scope = scopeOf(agent, q.client_id);
      if (!app || app.key === agent) return null;
      if (q.op === 'continue') {
        const given = async () => (await store.permittedApps(agent)).find(r => r.client_id === app.client_id && r.app === app.key && r.enrollment === pin.plan);
        const [access, state] = await Promise.all([given(), reader.state(agent)]);
        if (!access || access.expires < now() + APP_CONTINUE_SECONDS || state !== 'undeployed' || !ledger.session(id, me, pin.plan as Hex)) return null;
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
          !await store.permitApp(agent, ref)) return null;
      // Stopped or signed out while this was being signed: the person's stop wins.
      if (!ledger.finishApp(id, me, active.ref, scope, grant.nonce)) { await store.stopApp(agent, app.client_id); return null; }
      return { op: q.op, ref, client_id: app.client_id, app: app.key, owner: agent, expires: grant.expires };
    } catch { return null; }
  }

  return { apps };
}
