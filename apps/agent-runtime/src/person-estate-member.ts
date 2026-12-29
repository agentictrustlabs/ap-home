// The authenticated person A2A handler selects the agent, never a caller.
// The member route issues only for that same subject. It has no mailbox,
// public registration, sponsorship or account deployment capability.
import {
  checkedPersonReply, memberReply, reservedOperation, personHomeAt, type MemberCommand, type MemberReply,
  type PersonAccessGate, type PersonCommand, type PersonInteraction,
} from '@ap-home/shared/person-access';
import { membershipExpectation, type MembershipEnv, type MembershipIssuer } from './estate-membership-home.js';
import { issuerDepsOr, type IssuerPublishEnv } from './issuer-publish.js';
import { issuerKeyReadingPorts, requestIssuerKeyReadings, type IssuerKeyReadingEnv } from './issuer-key-reading.js';
import { estateCredentialType } from './estate-credential-types.js';
import { estateServicesFor } from './person-estate-services.js';
import { encodeReserved } from './reserved-evidence.js';
import type { MembershipStanding } from './estate-membership.js';
type Session = Omit<PersonInteraction,'command'>;
type Services = { gate: PersonAccessGate; issuer: MembershipIssuer; verify(jwt:string):Promise<MembershipStanding> };
const unavailable = (cmd:MemberCommand):MemberReply|null =>
  cmd.op === 'member.prepare' ? null : { op:cmd.op,state:'unavailable' };

export async function runEstateMember(ports: Services, session: Session, cmd: MemberCommand): Promise<MemberReply|null> {
  const { agent, chainId, iss } = session;
  const home = personHomeAt(iss, chainId);
  if (!home || agent === home.issuer) return null;
  const call = async (command:PersonCommand) => {
    const found = checkedPersonReply(command, await ports.gate.interact({...session, command}));
    return found && 'op' in found ? found : null;
  };
  const begin = await call({ op:'enroll.begin', command:cmd });
  if (begin?.op !== 'enroll.begin') return null;
  const { result } = begin;
  if ('op' in result) {
    return cmd.op === 'member.prepare' && result.proof.owner === agent &&
      result.proof.expires > Date.now()/1000 ? result : null;
  }
  if (cmd.op === 'member.prepare') return null;
  const { op } = cmd;
  if (result.state === 'approval') return cmd.op === 'member.check' ? { op,state:'approval' } : null;
  let credential: string;
  if (result.state === 'proven') {
    const { authorization } = result;
    const { proof, plan } = authorization;
    if (proof.owner !== agent || plan.address !== agent || proof.initializationDigest !== plan.initializationDigest ||
        proof.expires <= Date.now()/1000 || (op === 'member.issue' && proof.nonce !== cmd.nonce)) return null;
    const issued = await ports.issuer.issue({ type:'reserved', member:agent, chainId,
      operation:reservedOperation(proof), receipt:encodeReserved(authorization) });
    if (!issued) return unavailable(cmd);
    if ('pending' in issued) return { op,state:'pending' };
    credential = issued.credential;
  } else credential = result.credential;
  const status = await ports.verify(credential);
  if ((await call({op:'enroll.current'}))?.op !== 'enroll.current') return null;
  if (status !== 'valid') return {op,state: status === 'unknown' ? 'unavailable' : status};
  if (result.state === 'proven') {
    const saved = await call({op:'enroll.store',credential,operation:reservedOperation(result.authorization.proof)});
    if (saved?.op !== 'enroll.store' || saved.credential !== credential) return null;
  }
  return memberReply.parse({op,state:'ready',credential});
}

export async function handleEstateMember(env: MembershipEnv & {PERSON_ACCESS?:PersonAccessGate; RESERVED_ESTATE_MEMBER?:string},
  session:Session,cmd:MemberCommand) {
  const home = personHomeAt(session.iss, session.chainId);
  if (env.RESERVED_ESTATE_MEMBER !== 'v2' || !env.PERSON_ACCESS || !home) return unavailable(cmd);
  const config = membershipExpectation(env,session.agent);
  const publish = issuerDepsOr(env as IssuerPublishEnv);
  if (!config || env.ESTATE_ID !== home.estate || config.expected.homeOrigin !== home.iss || 'status' in publish ||
      publish.issuer.agent.toLowerCase() !== home.issuer) return unavailable(cmd);
  const facet = requestIssuerKeyReadings(publish.issuer, () =>
    issuerKeyReadingPorts(env as unknown as IssuerKeyReadingEnv,publish.issuer.chainId));
  const services = estateServicesFor(env,config,publish,facet);
  if (!services.issuer) return unavailable(cmd);
  const verify = services.verifyFor(estateCredentialType('reserved'));
  return runEstateMember({ gate:env.PERSON_ACCESS, issuer:services.issuer, verify:jwt=>verify(jwt,config.expected) },session,cmd);
}
