// Spec 470 T24/T25. Only a trusted broker on the configured Home can
// attest a completed email or Google ceremony. No public handler or arbitrary signer.
import { decodeFunctionData, parseErc6492Signature, recoverMessageAddress, hashMessage, keccak256, serializeErc6492Signature, sha256, stringToHex, toHex, type Hex } from 'viem';
import { z } from 'zod';
import { buildMessage, verify as verifySiwe } from '@agenticprimitives/connect-auth/siwe';
import { buildMethodAuthorityCaveats, hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { accountDigest as digest } from '@agenticprimitives/verifiable-credentials/account';
import { HOME_SIWE_STATEMENT, addr, command, descriptor, enrolled, googleCustody, signedGrant, checkedPrivateArchiveReply, checkedPrivateRecordReply, privateRecordRead,
  type PrivateAgentGate, type PrivateMethod, type PrivateGrant, type PrivateRecordCommand, type PrivateRecordReply,
} from '@ap-home/shared/private-agent';
import { agentAccountFactoryAbi } from '@agenticprimitives/agent-account';
import {
  personHomeAt, checkedPersonReply, personInteraction, personProfileAccess, personProfileDigest, personProfileGrant, personProfileTerms,
  type PersonAccessGate, type PersonProfileRequest, type PersonAskAssignmentRequest, type PersonAskAssignmentReply,
} from '@ap-home/shared/person-access';
import type { OwnRecordReply, PersonProfileReply } from '@ap-home/shared/person-profile';
import { custodyDigest, emailCustody, type CustodySubject } from './private-agent-principal.js';
import { privateMember, heldMember } from './private-agent-member.js';
import { askRequestRef, privateAgentAsk } from './private-agent-ask.js';
import type { WorkspaceInvitationPort } from './workspace-invitation.js';
import { reservedAppAccess } from './reserved-apps.js';
import type { AppPermissions } from '@ap-home/shared/app-access';
import { reservedWorkspace } from './reserved-workspace.js';
import { privateAgentLedger } from './private-agent-ledger.js';
import { verifyPrivatePasskey } from './private-agent-passkey.js';
import type { PrivatePurpose } from './private-agent-ap1.js';
import type { MembershipSql } from './organization-member-sql.js';

const hash = z.string().regex(/^0x(?!0{64}$)[a-f0-9]{64}$/).transform(v => v as Hex);
const bytes = z.string().max(16386).regex(/^0x(?:[a-f0-9]{2})+$/).transform(v => v as Hex);
const proof = z.discriminatedUnion('kind', [
  emailCustody.extend({ kind: z.literal('email'), nonce: hash }),
  googleCustody.extend({ kind: z.literal('google'), nonce: hash }),
  z.strictObject({ kind: z.literal('passkey'), credentialIdDigest: hash, x: hash, y: hash, challenge: hash, signature: bytes }),
  z.strictObject({ kind: z.literal('siwe-eoa'), nonce: z.string().regex(/^[a-zA-Z0-9]{8,128}$/),
    eoa: addr, message: z.string().max(4096), signature: bytes }),
]);
type Plan = z.infer<typeof descriptor>;
type Controller = { kind: 'key'; signer: Hex } |
  { kind: 'passkey'; credentialIdDigest: Hex; x: Hex; y: Hex; rpIdHash: Hex };
type Enrollment = z.infer<typeof enrolled>;
type Grant = z.infer<typeof signedGrant>;
const archiveRequest = z.strictObject({ iss: z.string(), chainId: z.int().positive(), agent: addr, command: privateRecordRead });
const random = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const method = 'agent.profile.displayName.read';
const ttl = 900;
const canOpenProfile = (method: PrivateMethod) => method === 'email' || method === 'google';

export interface PrivateAgentReader extends WorkspaceInvitationPort {
  verifyPairAt?(first: Parameters<PrivateAgentReader['verify']>[0], second: Parameters<PrivateAgentReader['verify']>[0]):
    Promise<{ block: number; epoch: string; checkedAt: number } | null>;
  verifyAt?(input: Parameters<PrivateAgentReader['verify']>[0]): Promise<{ block: number; epoch: string; checkedAt: number } | null>;
  state(address: Hex): Promise<'deployed' | 'undeployed' | 'unavailable'>;
  describe(input: { address: Hex; controller: Controller }): Promise<Plan | null>;
  verify(input: { plan: Plan; purpose: 'account-signature' | 'delegation-grant'; digest: Hex; wrapper: Hex }): Promise<boolean>;
}
export interface PrivateAgentPorts {
  workspace?: { town: string; epoch: string; clients: string };
  /** Spec 471: JSON of the apps that may keep a person's records before deployment. */
  apps?: string;
  issuer: string; audience: string; chainId: number; factory: Hex; agreementDigest: Hex; manager: Hex;
  enforcers: Parameters<typeof buildMethodAuthorityCaveats>[0]['enforcers'];
  sql: MembershipSql; now(): number;
  reader: PrivateAgentReader;
  custodian(subject: CustodySubject): Promise<{ cSub: Hex; sign(digest: Hex, intent: PrivatePurpose): Promise<Hex> }>;
  // Private owner-scoped records. A creation is immutable and idempotent for
  // identical content. A missing or replaced record never enables a session.
  vault: {
    put(owner: Hex, id: Hex, data: object): Promise<boolean>;
    read(owner: Hex, id: Hex): Promise<unknown>;
    readWorkspace?(owner: Hex, id: Hex, enrollment: Hex): Promise<{ authorization: unknown; enrollment: unknown } | null>;
    // Separate from the immutable plans and grants. No caller-selected paths.
    assignment?(input: PersonAskAssignmentRequest): Promise<PersonAskAssignmentReply | null>;
    profile?(input: PersonProfileRequest): Promise<PersonProfileReply | OwnRecordReply | null>;
    personal?(owner: Hex, enrollment: Hex, expires: number, cmd: PrivateRecordCommand): Promise<PrivateRecordReply | null>;
  } & Partial<AppPermissions>;
  /** The resource independently enforces its own active consent and entitlement. */
  resource: { displayName(input: { owner: Hex; actor: Hex; grant: Hex; expires: number }): Promise<string | null> };
}
// A personal signature must come from the initial controller of the exact
// enrolled account. No address, public key or factory call is accepted from
// a client at review time. The independent chain reader checks this plan too.
function originalController(plan: Plan) {
  const call = decodeFunctionData({ abi: agentAccountFactoryAbi, data: plan.factoryCalldata });
  if (call.functionName !== 'createAgentAccount') throw Error('private_profile_plan');
  return call.args[0];
}

export function createPrivateAgentGate(p: PrivateAgentPorts): PrivateAgentGate & PersonAccessGate {
  const { issuer: iss, audience: aud, chainId, factory, agreementDigest, manager, reader, vault } = p;
  const enforcers = Object.freeze({ ...p.enforcers });
  const now = () => z.int().positive().parse(p.now());
  if (!Number.isSafeInteger(chainId) || chainId < 1 || new URL(iss).origin !== iss || !iss.startsWith('https://') ||
      !aud || !hash.safeParse(agreementDigest).success || ![factory, manager, enforcers.timestamp,
        enforcers.allowedTargets, enforcers.allowedMethods].every(a => addr.safeParse(a).success) ||
      new Set([factory,manager,enforcers.timestamp,enforcers.allowedTargets,enforcers.allowedMethods]).size !== 5)
    throw Error('private_agent_configuration');
  const scope = { iss, aud, chainId };
  const ledger = privateAgentLedger(p.sql, now, digest({ ...scope, factory, manager, agreementDigest, enforcers }));
  const account = (agent: Hex) => digest({ ...scope, agent });
  const sessionId = (agent: Hex, session: Hex) => digest({ ...scope, agent, session });
  const wrap = (plan: Plan, signature: Hex) => serializeErc6492Signature({
    address: plan.factory, data: plan.factoryCalldata, signature,
  });
  const check = async (plan: Plan, id: Hex, wrapper: Hex, purpose: 'account-signature' | 'delegation-grant' = 'account-signature') =>
    await reader.verify({ plan, purpose, digest: id, wrapper }) === true;
  async function load(agent: Hex, required: 'deployed' | 'undeployed' = 'undeployed', opened?: { enrollment: unknown }) {
    const id = account(agent), pin = ledger.pin(id);
    if (!pin || pin.frozen !== 0) return null;
    const ref = hash.parse(pin.plan);
    // This record is immutable and pinned by the ledger. Read it while the
    // account service checks chain state, then recheck the pin after both.
    const [record, state] = await Promise.all([opened ? opened.enrollment : vault.read(agent, ref), reader.state(agent)]);
    const data = enrolled.parse(record);
    if (digest(data) !== ref || data.subject !== pin.subject || data.plan.address !== agent ||
        data.plan.chainId !== chainId || data.plan.factory !== factory ||
        data.plan.initializationDigest !== keccak256(data.plan.factoryCalldata) ||
        state !== required || !ledger.same(id, ref)) return null;
    if (data.method === 'email' || data.method === 'google') {
      if (!data.custody || ('iss' in data.custody) !== (data.method === 'google') ||
          custodyDigest(scope, data.custody) !== data.subject) return null;
    } else if (data.custody) return null;
    return { ...data, id, ref };
  }
  const wire = (owner: Hex, g: Pick<Grant,'delegate'|'salt'|'created'|'expires'>): Delegation => ({
    delegator: owner, delegate: g.delegate, authority: ROOT_AUTHORITY, salt: BigInt(g.salt), signature: '0x',
    caveats: buildMethodAuthorityCaveats({ target: owner, method, enforcers,
      window: { validAfter: g.created, validUntil: g.expires - 1 } }),
  });
  const permission = (owner: Hex, g: PrivateGrant & { displayName: string }) => digest({
    profile: 'ap-private-profile-field-v2', displayNameDigest: digest({ displayName: g.displayName }), ...scope, agreementDigest, manager, owner, actor: g.delegate,
    grant: g.grant, method, resource: 'agent.profile', field: 'displayName', uses: 1, expires: g.expires,
  });
  const checkGrant = async (plan: Plan, g: Grant) => g.created <= now() && g.expires === g.created + ttl &&
    now() < g.expires && hashDelegation(wire(plan.address, g), chainId, manager) === g.grant &&
    (await Promise.all([check(plan, g.grant, g.signature, 'delegation-grant'),
      check(plan, permission(plan.address, g), g.entitlement)])).every(Boolean) && now() < g.expires;
  const inScope = (q: { iss: string; chainId: number; agent: Hex }) =>
    q.iss === iss && q.chainId === chainId && addr.safeParse(q.agent).success;
  // The signed permission a session enabled, by its digest, while this object stays in memory. A copy of what the vault
  // holds, used only when its digest is the one the ledger names; the vault checks the row itself on every request.
  const opened = new Map<Hex, ReturnType<typeof personProfileAccess.parse>>();
  const gate: PrivateAgentGate & PersonAccessGate = {
    ...reservedAppAccess(p, { ledger, account, sessionId, wrap, load, controller: originalController }),
    workspace: reservedWorkspace(p, { ledger, account, sessionId, wrap,
      load: (owner, opened) => load(owner, 'undeployed', opened) }),
    // This operation is reachable only through the person's scoped
    // InteractionsDO service. It is absent from the sign-in entrypoint.
    async interact(raw) {
      try {
        const q = personInteraction.parse(raw);
        if (!inScope(q)) return null;
        const { agent, session, command: cmd } = q;
        if (cmd.op === 'personal.record' || cmd.op === 'personal.grant') {
          const result = await gate.act({ iss, chainId, agent, session, command: cmd.command });
          return result && checkedPersonReply(cmd, { op: cmd.op, result });
        }
        const id = sessionId(agent, session), me = account(agent), pin = ledger.pin(me);
        if (!pin || !ledger.session(id, me, hash.parse(pin.plan))) return null;
        if (cmd.op === 'profile.disable') {
          // An outage must not prevent protective withdrawal.
          ledger.disableProfile(id);
          return { op: cmd.op, enabled: false, expires: null };
        }
        // Reject replay and excess traffic before any Vault or chain RPC.
        if ((cmd.op === 'ask.begin' || cmd.op === 'ask.consume') &&
            !ledger.askRequest(id, me, hash.parse(pin.plan), askRequestRef(id, cmd.requestId))) return null;
        // Spec 472 (owner decision 2026-12-30): one check for a person's own record, and the vault makes it. This gate
        // answers only what it holds itself: the session is live, this permission is the one it enabled for it, and it
        // names this person, this session and the enrollment this gate pinned. The vault then reads the enrollment,
        // verifies the signature on chain, reads the account's state and the permission's row, on every request.
        if (cmd.op === 'record.get' || cmd.op === 'record.put') {
          const saved = ledger.profile(id), enrollment = hash.parse(pin.plan);
          if (saved === undefined || !vault.profile || pin.frozen !== 0 || !personHomeAt(iss, chainId)) return null;
          const ref = hash.parse(saved);
          const authorized = () => ledger.session(id, me, enrollment) && ledger.profile(id) === ref;
          let authorization = opened.get(ref);
          if (!authorization) {
            authorization = personProfileAccess.parse(await vault.read(agent, ref));
            if (digest(authorization) !== ref) return null;
            if (opened.size > 500) opened.clear();
            opened.set(ref, authorization);
          }
          const { grant } = authorization, expires = ledger.expiry(id);
          if (grant.owner !== agent || grant.sessionId !== id || grant.enrollment !== enrollment || grant.iss !== iss ||
              grant.chainId !== chainId || grant.created > now() || !authorized()) return null;
          const answer = await vault.profile({ owner: agent, enrollment, expires, command: cmd, authorization });
          if (!answer || !authorized()) return null;
          return checkedPersonReply(cmd, answer);
        }
        const active = await load(agent);
        if (!active) return null;
        const current = () => ledger.session(id, me, active.ref);
        if (!current()) return null;
        const expires = ledger.expiry(id);
        if (cmd.op === 'ask.begin' || cmd.op === 'ask.stage' || cmd.op === 'ask.consume' || cmd.op === 'ask.current') {
          return await privateAgentAsk({ owner: agent, iss, chainId, sessionId: id, account: me, enrollment: active.ref,
            ledger, vault, reader, expires, now, current }, cmd);
        }
        if (cmd.op === 'member.check' || cmd.op === 'member.prepare' || cmd.op === 'member.issue') return null;
        if (cmd.op === 'enroll.begin' || cmd.op === 'enroll.store' || cmd.op === 'enroll.current') {
          const home = personHomeAt(iss, chainId);
          if (!home) return null;
          return await privateMember({ home, active, id, expires, ledger, now, vault, reader, custodian:p.custodian },cmd);
        }
        if (!vault.profile) return null;
        const { plan, method } = active, home = personHomeAt(iss, chainId);
        if (!home) return null;
        if (cmd.op === 'profile.open' && !canOpenProfile(method)) return null;
        const controller = method === 'siwe-eoa' ?
          addr.parse(originalController(plan).custodians[0]?.toLowerCase()) : null;
        if (controller && digest({ ...scope, method, eoa: controller }) !== active.subject) return null;
        const terms = (nonce: Hex, created: number) => personProfileGrant.parse({
          ...personProfileTerms, delegate: home.issuer, operations: ['record.get','record.put'], kmsKeyRef: 'akcs:vault-kek:' + agent,
          iss, chainId, owner: agent, enrollment: active.ref, sessionId: id, method, controller, nonce, created, expires,
        });
        if (cmd.op === 'profile.prepare') {
          const grant = terms(random(), now());
          if (!ledger.prepareProfile(id, me, active.ref, grant.nonce, grant.created)) return null;
          return { op: cmd.op, grant, digest: personProfileDigest(grant) };
        }
        // A repeat open must revalidate the same proof below. Neither status
        // nor record access can prepare, sign or replace a profile grant.
        const saved = ledger.profile(id);
        if (cmd.op === 'profile.enable' || (cmd.op === 'profile.open' && saved === undefined)) {
          const nonce = cmd.op === 'profile.open' ? random() : cmd.nonce;
          if (cmd.op === 'profile.open' && !ledger.prepareProfile(id, me, active.ref, nonce, now(), true)) return null;
          const created = ledger.claimProfile(id, me, active.ref, nonce);
          if (created === null) return null;
          const pending = () => current() && ledger.pendingProfile(id, nonce);
          const grant = terms(nonce, created);
          const signed = personProfileDigest(grant);
          let signature: Hex;
          if (canOpenProfile(method)) {
            if ((cmd.op === 'profile.enable' && cmd.signature !== undefined) || !active.custody) return null;
            const { signer, ...identity } = active.custody;
            const key = await p.custodian(identity);
            if (key.cSub.toLowerCase() !== signer || !pending()) return null;
            signature = await key.sign(signed, { kind: 'profile', agent, grant });
          } else {
            if (cmd.op !== 'profile.enable' || !cmd.signature) return null;
            signature = cmd.signature;
            if (method === 'passkey') {
              const init = originalController(plan);
              const credentialIdDigest = init.initialPasskeyCredentialIdDigest;
              if (digest({ ...scope, method, credentialIdDigest }) !== active.subject ||
                  !await verifyPrivatePasskey({ kind: 'passkey', signature, challenge: signed, credentialIdDigest,
                    x: toHex(init.initialPasskeyX, { size: 32 }), y: toHex(init.initialPasskeyY, { size: 32 }) }, iss)) return null;
            } else if (signature.length !== 132 ||
                (await recoverMessageAddress({ message: { raw: signed }, signature })).toLowerCase() !== controller) return null;
          }
          const access = personProfileAccess.parse({ grant, wrapper: wrap(plan, signature) });
          const proof = digest(access);
          if (!pending() || !await check(plan, signed, access.wrapper, 'delegation-grant') || !pending() ||
              !await vault.put(agent, proof, access) || await reader.state(agent) !== 'undeployed' ||
              !ledger.enableProfile(id, me, active.ref, nonce, proof)) return null;
          return { op: cmd.op, enabled: true, expires };
        }
        if (saved === undefined) return cmd.op === 'profile.status' ? {
          op: cmd.op, enabled: false, expires: null,
          ...(canOpenProfile(method) && !ledger.canOpenProfile(id) && { manual: true as const }),
        } : null;
        const ref = hash.parse(saved);
        const authorized = () => current() && ledger.profile(id) === ref;
        const authorization = personProfileAccess.parse(await vault.read(agent, ref));
        const { grant, wrapper } = authorization;
        const signed = personProfileDigest(terms(grant.nonce, grant.created));
        // Reconstruct every approved field and bind the original plan even
        // when the vault returns syntactically valid data for another agent.
        const signature = parseErc6492Signature(wrapper).signature;
        if (grant.created > now() || digest(authorization) !== ref || signed !== personProfileDigest(grant) ||
            wrap(plan, signature) !== wrapper || !authorized() ||
            !await check(plan, signed, wrapper, 'delegation-grant') || !authorized()) return null;
        if (cmd.op === 'profile.status' || cmd.op === 'profile.open') return { op: cmd.op, enabled: true, expires };
        const answer = await vault.profile({ owner: agent, enrollment: active.ref, expires, command: cmd, authorization });
        if (!answer || await reader.state(agent) !== 'undeployed' || !authorized()) return null;
        return checkedPersonReply(cmd, answer);
      } catch { return null; }
    },
    // Only the trusted Home broker may call this after verifying a current
    // same-agent deployed custody session. The private cookie is never accepted.
    async archive(raw) {
      try {
        const q = archiveRequest.parse(raw);
        if (!inScope(q) || !vault.personal) return null;
        const active = await load(q.agent, 'deployed');
        if (!active) return null;
        const deadline = now() + 60;
        const held = q.command.kind === 'credential' ? await heldMember({active,ledger,vault}) : null;
        const file = held && {id:held.id, title:'Estate Member · AP1', revision:1};
        const result = held && file && q.command.action === 'get' && file.id === q.command.id
          ? { action:'get' as const, kind:'credential' as const, record:{ ...file, body:held.credential } }
          : await vault.personal(q.agent, active.ref, deadline, q.command);
        if (result?.action === 'list' && file) result.records.unshift(file);
        if (!result || await reader.state(q.agent) !== 'deployed' || now() >= deadline ||
            !ledger.same(active.id, active.ref)) return null;
        return checkedPrivateArchiveReply(q.command, result);
      } catch { return null; }
    },
    async state(q) {
      try {
        if (!inScope(q)) return 'unavailable';
        const status = await reader.state(q.agent);
        if (status !== 'undeployed') return status === 'deployed' ? 'deployed' : 'unavailable';
        const pin = ledger.pin(account(q.agent));
        return !pin ? 'absent' : pin.frozen ? 'unavailable' : 'reserved';
      } catch { return 'unavailable'; }
    },
    async open(raw) {
      try {
        const q = structuredClone(raw);
        if (!inScope(q) || q.aud !== aud) return null;
        const { agent } = q;
        const identity = proof.parse(q.proof), method: PrivateMethod = identity.kind;
        const nonce = identity.kind === 'passkey' ? identity.challenge : identity.nonce;
        const start = now(), id = account(agent);
        if (!ledger.take(digest({ ...scope, method, nonce }))) return null;
        let controller: Controller, custody: Enrollment['custody'];
        let signature: Hex, signed: Hex, subject: Hex, described: Plan | null | undefined;
        if (identity.kind === 'email' || identity.kind === 'google') {
          const { kind, nonce: challenge, ...principal } = identity;
          const key = await p.custodian(principal);
          const signer = addr.parse(key.cSub.toLowerCase());
          controller = { kind: 'key', signer };
          custody = { ...principal, signer };
          subject = custodyDigest(scope, principal);
          const profile = kind === 'email' ? 'ap-home-email-sign-in-v1' : 'ap-home-google-sign-in-v1';
          signed = digest({ ...scope, profile, agent, agreementDigest, nonce, start, subject });
          // The sign-in attestation and the factory lookup share no result.
          [signature, described] = await Promise.all([
            key.sign(signed, { kind, agent, nonce: challenge, start }),
            reader.describe({ address: agent, controller }),
          ]);
        } else if (identity.kind === 'passkey') {
          if (!await verifyPrivatePasskey(identity, iss)) return null;
          const { x, y, credentialIdDigest } = identity;
          controller = { kind: 'passkey', x, y, credentialIdDigest, rpIdHash: sha256(stringToHex(new URL(iss).hostname)) };
          subject = digest({ ...scope, method, credentialIdDigest });
          signed = identity.challenge;
          signature = identity.signature;
        } else {
          const { eoa, message } = identity;
          const domain = new URL(iss).host;
          const v = verifySiwe(message, identity.signature, { allowedDomains: [domain], allowedUris: [iss, iss + '/private-agent'],
            expectedChainId: chainId, expectedNonce: nonce, maxAgeMs: 300000 });
          if (!v.ok || v.address.toLowerCase() !== eoa) return null;
          const allowed = [{ uri: iss, statement: HOME_SIWE_STATEMENT },
            { uri: iss + '/private-agent', statement: 'Sign in to set up full Home. Deployment requires a separate signature.' },
            { uri: iss + '/private-agent', statement: 'Sign in to your private agent without deployment.' }];
          if (!allowed.some(a => message === buildMessage({ ...a, domain, chainId, address: v.parsed.address,
            nonce, issuedAt: v.parsed.issuedAt }))) return null;
          controller = { kind: 'key', signer: eoa };
          subject = digest({ ...scope, method, eoa });
          signed = hashMessage(message);
          signature = identity.signature;
        }
        const plan = descriptor.parse(described === undefined ? await reader.describe({ address: agent, controller }) : described);
        if (plan.address !== agent || plan.chainId !== chainId || plan.factory !== factory ||
            keccak256(plan.factoryCalldata) !== plan.initializationDigest) return null;
        const record = enrolled.parse({ plan, subject, method, ...(custody && { custody }) });
        const ref = digest(record);
        const previous = ledger.pin(id);
        if ((previous && !ledger.same(id, ref)) || !await check(plan, signed, wrap(plan, signature))) return null;
        if (previous ? digest(enrolled.parse(await vault.read(agent, ref))) !== ref : await vault.put(agent, ref, record) !== true)
          return null;
        const session = random(), expires = start + ttl;
        if (await reader.state(agent) !== 'undeployed' || now() < start || now() >= start + 60 ||
            !ledger.enroll(subject, id, ref, sessionId(agent, session), expires, canOpenProfile(method))) return null;
        return { session, agent, method, expires };
      } catch { return null; }
    },
    async act(q) {
      try {
        if (!inScope(q) || !hash.safeParse(q.session).success) return null;
        const { agent, session } = q;
        const id = sessionId(agent, session), cmd = command.parse(q.command);
        if (cmd.action === 'logout') { ledger.logout(id); return { action: 'logout' }; }
        const me = account(agent);
        const pin = ledger.pin(me);
        if (!pin || !ledger.session(id, me, hash.parse(pin.plan))) return null;
        // Allow protective withdrawal even if chain observations are down.
        if (cmd.action === 'withdraw') return ledger.withdraw(cmd.grant, me) ? { action: 'withdraw' } : null;
        const active = await load(agent);
        if (!active) return null;
        const current = () => ledger.session(id, me, active.ref);
        if (!current()) return null;
        if ('kind' in cmd) {
          if (!vault.personal) return null;
          const expires = ledger.expiry(id);
          const result = await vault.personal(agent, active.ref, expires, cmd);
          if (!result || await reader.state(agent) !== 'undeployed' || !current()) return null;
          return checkedPrivateRecordReply(cmd, result);
        }
        if (cmd.action === 'summary') {
          const grants: PrivateGrant[] = [];
          const rows = ledger.grants(me);
          // Bound concurrent vault calls even for an account at the grant limit.
          for (let i = 0; i < rows.length; i += 4) {
            if (!current()) return null;
            const chunk = await Promise.all(rows.slice(i, i + 4).map(async row => {
              const g = signedGrant.parse(await vault.read(agent, hash.parse(row.id)));
              if (g.grant !== row.id || g.expires !== row.expires || account(g.delegate) !== row.recipient)
                throw Error('private_grant_mismatch');
              return { delegate: g.delegate, grant: g.grant, expires: g.expires };
            }));
            grants.push(...chunk);
          }
          if (!grants.every(g => ledger.active(g.grant, me, account(g.delegate)))) return null;
          return current() ? { action: 'summary', agent, chainId, method: active.method, expires: ledger.expiry(id), grants } : null;
        }
        if (cmd.action === 'delegate') {
          if (active.method !== 'email' || !active.custody || !('hash' in active.custody) || cmd.delegate === agent) return null;
          const recipient = await load(cmd.delegate);
          if (!recipient || !current()) return null;
          const { hash, rotation, signer } = active.custody;
          const key = await p.custodian({ hash, rotation });
          if (key.cSub.toLowerCase() !== signer || !current()) return null;
          const created = now(), expires = created + ttl;
          const input = { delegate: cmd.delegate, salt: random(), created, expires };
          const grant = hashDelegation(wire(agent, input), chainId, manager);
          const record = { grant, delegate: cmd.delegate, expires };
          const signature = wrap(active.plan, await key.sign(grant, { kind: 'grant', agent, ...input }));
          if (!current()) return null;
          const entitlement = wrap(active.plan, await key.sign(permission(agent, { ...record, displayName: cmd.displayName }),
            { kind: 'field', agent, ...input, displayName: cmd.displayName }));
          const g = { ...input, grant, signature, entitlement, displayName: cmd.displayName };
          if (!await checkGrant(active.plan, g) || !current() || !await vault.put(agent, grant, g) ||
              !(await Promise.all([reader.state(agent), reader.state(cmd.delegate)])).every(s => s === 'undeployed') ||
              !ledger.issue(id, me, active.ref, grant, recipient.id, expires)) return null;
          return { action: 'delegate', record };
        }
        if (cmd.action !== 'read' || cmd.owner === agent) return null;
        const owner = account(cmd.owner);
        if (!ledger.active(cmd.grant, owner, me)) return null;
        const [source, record] = await Promise.all([load(cmd.owner), vault.read(cmd.owner, cmd.grant)]);
        if (!source || !current() || !ledger.active(cmd.grant, owner, me)) return null;
        const g = signedGrant.parse(record);
        if (g.delegate !== agent || g.grant !== cmd.grant || !await checkGrant(source.plan, g) || !current() ||
            !ledger.active(cmd.grant, owner, me)) return null;
        const displayName = await p.resource.displayName({ owner: cmd.owner, actor: agent, grant: g.grant, expires: g.expires });
        if (typeof displayName !== 'string' || displayName !== g.displayName || !displayName.trim() || displayName.length > 160) return null;
        const [valid, state] = await Promise.all([checkGrant(source.plan, g), reader.state(agent)]);
        if (!valid || state !== 'undeployed' ||
            !ledger.consume(id, me, active.ref, owner, source.ref, g.grant)) return null;
        return { action: 'read', displayName };
      } catch { return null; }
    },
  };
  return gate;
}
