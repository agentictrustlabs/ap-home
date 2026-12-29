// One short-lived request at a time per private Home session. The only holder
// write is a sealed receipt from the trusted verifier, never a browser upload.
import { accountDigest as digest } from '@agenticprimitives/verifiable-credentials/account';
import { decodeFunctionData, toHex, type Hex } from 'viem';
import { agentAccountFactoryAbi } from '@agenticprimitives/agent-account';
import { z } from 'zod';
import { addr, type enrolled } from '@ap-home/shared/private-agent';
import {
  reservedAuthorization, reservedHolder, reservedOperation, reservedRequest, reservedRequestDigest,
  type PersonCommand, type PersonHome, type PersonReply,
} from '@ap-home/shared/person-access';
import type { PrivateAgentPorts } from './private-agent-gate.js';
import type { privateAgentLedger } from './private-agent-ledger.js';
import { verifiedReservedControl } from './reserved-evidence.js';

type Scope = Pick<PrivateAgentPorts,'reader'|'now'|'vault'|'custodian'> & {
  active: z.infer<typeof enrolled> & {ref: Hex; id: Hex};
  home: PersonHome; id: Hex; ledger: ReturnType<typeof privateAgentLedger>; expires: number;
};
type Enroll = Extract<PersonCommand,{op:'enroll.begin'|'enroll.store'|'enroll.current'}>;
const hash = z.string().regex(/^0x[0-9a-f]{64}$/).transform(s=>s as Hex);

export async function heldMember({ active, ledger, vault }: Pick<Scope,'active'|'ledger'|'vault'>) {
  const ref = ledger.membership(active.id);
  if (ref === undefined) return null;
  const owner = active.plan.address;
  const held = reservedHolder.parse(await vault.read(owner, hash.parse(ref)));
  if (digest(held) !== ref || held.owner !== owner || held.enrollment !== active.ref) throw Error('wrong_holder');
  return held;
}

export async function privateMember(s: Scope, cmd: Enroll): Promise<PersonReply | null> {
  const { active, id, expires, now, ledger, vault, reader, home } = s;
  const { plan, method, ref: enrollment } = active;
  const owner = plan.address, pin = [id, active.id, enrollment] as const;
  const current = () => ledger.session(...pin) && now() < expires;
  const recheck = async () => current() && await reader.state(owner) === 'undeployed' && current();
  if (!current() || plan.chainId !== home.chainId) return null;
  if (cmd.op === 'enroll.current') return { op:cmd.op };
  if (cmd.op === 'enroll.store') {
    const pending = ledger.challenge(id);
    if (!pending?.authorization || pending.operation !== cmd.operation) return null;
    const held = reservedHolder.parse({ profile:'ap1-reserved-estate-holder-v2', owner, enrollment,
      id:crypto.randomUUID(), credential:cmd.credential });
    const ref = digest(held);
    if (!await vault.put(owner,ref,held) || !await recheck()) return null;
    if (!ledger.holdMember(...pin,cmd.operation,ref)) {
      const winner = await heldMember(s);
      if (winner?.credential !== cmd.credential || !await recheck()) return null;
    }
    return { op:cmd.op, credential:cmd.credential };
  }
  const { command } = cmd;
  const stored = await heldMember(s);
  if (stored) return command.op === 'member.check' && await recheck()
    ? { op:cmd.op, result:{state:'stored',credential:stored.credential} } : null;
  const automatic = method === 'email' || method === 'google';
  if (automatic && command.op !== 'member.check') return null;
  const existing = ledger.challenge(id);
  if (existing?.authorization) {
    if (command.op !== 'member.check') return null;
    const authorization = reservedAuthorization.parse(await vault.read(owner, hash.parse(existing.authorization)));
    const {proof} = authorization;
    if (digest(authorization) !== existing.authorization || proof.sessionId !== id || proof.enrollment !== enrollment ||
        proof.owner !== owner || proof.expires <= now() || reservedOperation(proof) !== existing.operation ||
        !await recheck()) return null;
    return { op:cmd.op, result:{state:'proven', authorization} };
  }
  if (!automatic && command.op === 'member.check') return {op:cmd.op,result:{state:'approval'}};
  const init = decodeFunctionData({abi:agentAccountFactoryAbi,data:plan.factoryCalldata});
  if (init.functionName !== 'createAgentAccount') return null;
  const controller = method === 'siwe-eoa' ? addr.parse(init.args[0].custodians[0]?.toLowerCase()) : null;
  const created = command.op === 'member.issue' ? Number(existing?.created) : now();
  if (!Number.isSafeInteger(created) || created + 300 > expires || created > now() || created + 300 <= now()) return null;
  const nonce = command.op === 'member.issue' ? command.nonce : toHex(crypto.getRandomValues(new Uint8Array(32)));
  const proof = reservedRequest.parse({...home, nonce, owner, method, controller, created, expires:created+300,
    enrollment, sessionId:id, initializationDigest:plan.initializationDigest});
  if (command.op !== 'member.issue' && !ledger.prepareMember(...pin,nonce,created)) return null;
  const signed = reservedRequestDigest(proof);
  if (command.op === 'member.prepare') return { op:cmd.op, result:{op:command.op,proof,digest:signed} };
  const operation = reservedOperation(proof);
  // Claim a device challenge only after verification. A failed prompt or
  // malformed signature must not block a valid retry for five minutes.
  if (command.op === 'member.issue' && (existing?.nonce !== nonce || existing.operation)) return null;
  if (automatic && !ledger.claimMember(...pin,nonce,operation)) return null;
  let signature: Hex;
  if (command.op === 'member.issue') signature = command.signature;
  else {
    if (!active.custody || !automatic) return null;
    const { signer, ...identity } = active.custody;
    const key = await s.custodian(identity);
    if (key.cSub.toLowerCase() !== signer || !current()) return null;
    signature = await key.sign(signed, {kind:'member',agent:owner,proof});
  }
  const authorization = reservedAuthorization.parse({proof,plan,signature});
  const sealed = digest(authorization);
  if (!await verifiedReservedControl(reader, authorization) || !current() ||
      (!automatic && !ledger.claimMember(...pin,nonce,operation)) ||
      !await vault.put(owner,sealed,authorization) || !await recheck() ||
      !ledger.proveMember(...pin,operation,sealed)) return null;
  return {op:cmd.op,result:{state:'proven',authorization}};
}
