// Spec 470. Dedicated private release service. Only MembershipSigningDO has the binding.
// Keep key material and signed receipts in the protected device.
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { operatorChain, verifiedBlockClient, type OperatorChainEnv } from './evidence/operator-chain.js';
import { membershipSql } from './organization-member-sql.js';
import {
  createMembershipCustody, membershipCustodySettings, membershipGrantLedger, type MembershipCustodyPorts,
} from './organization-member-custody.js';
import type { MembershipSigningRequest } from './organization-member-signing.js';

interface Env extends Pick<OperatorChainEnv, 'RPC_URL' | 'TOWN_FINALITY'> {
  ORGANIZATION_MEMBER_PILOT: string;
  ORGANIZATION_MEMBER_GRANT: string;
  CUSTODY_RELEASES: DurableObjectNamespace<MembershipCustodyDO>;
  RESERVATION_CHECK: Pick<MembershipCustodyPorts, 'revalidate'>;
  ISSUER_ALLOCATION: Pick<MembershipCustodyPorts, 'allocation'>;
  SIGNER_READS: Pick<MembershipCustodyPorts, 'claims'>;
  PRIVATE_APPROVER: Pick<MembershipCustodyPorts, 'grant'>;
  KEY_DEVICE: MembershipCustodyPorts['device'];
}

function pins(env: Env) {
  return membershipCustodySettings(env.ORGANIZATION_MEMBER_PILOT, env.ORGANIZATION_MEMBER_GRANT);
}
function station(c: ReturnType<typeof pins>) {
  return 'organization-member-custody:' + c.organization;
}

export class MembershipCustodyDO extends DurableObject<Env> {
  #create() {
    const e = this.env, c = pins(e);
    if (!this.ctx.id.equals(e.CUSTODY_RELEASES.idFromName(station(c))) ||
        !e.PRIVATE_APPROVER || !e.KEY_DEVICE || !e.RESERVATION_CHECK || !e.SIGNER_READS || !e.ISSUER_ALLOCATION ||
        new Set<unknown>([e.PRIVATE_APPROVER, e.KEY_DEVICE, e.RESERVATION_CHECK, e.SIGNER_READS, e.ISSUER_ALLOCATION]).size !== 5)
      throw Error('membership_custody_unconfigured');
    return createMembershipCustody(c, {
      now: () => Math.floor(Date.now() / 1000),
      uses: membershipGrantLedger(membershipSql(this.ctx.storage)),
      async head() {
        const port = operatorChain({ RPC_URL: e.RPC_URL, TOWN_FINALITY: e.TOWN_FINALITY, TOWN_EPOCH: c.townEpoch }, c.s.chainId);
        if ((await port.getBlock({ blockNumber: 0n })).hash !== c.genesisHash) throw Error('membership_chain_refused');
        return verifiedBlockClient(port);
      },
      revalidate: o => e.RESERVATION_CHECK.revalidate(o), allocation: a => e.ISSUER_ALLOCATION.allocation(a),
      claims: o => e.SIGNER_READS.claims(o), grant: (q, s) => e.PRIVATE_APPROVER.grant(q, s), device: e.KEY_DEVICE,
    });
  }
  #service = this.#create();
  epoch(id: string) { return this.#service.epoch(id); }
  lookup(operation: `0x${string}`, q: MembershipSigningRequest) { return this.#service.lookup(operation, q); }
  submit(q: MembershipSigningRequest) { return this.#service.submit(q); }
}

export class MembershipCustody extends WorkerEntrypoint<Env> {
  get #source() { return this.env.CUSTODY_RELEASES.getByName(station(pins(this.env))); }
  epoch(id: string) { return this.#source.epoch(id); }
  lookup(operation: `0x${string}`, q: MembershipSigningRequest) { return this.#source.lookup(operation, q); }
  submit(q: MembershipSigningRequest) { return this.#source.submit(q); }
}
