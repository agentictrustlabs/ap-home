// Ephemeral authorization inside the person's serialized owner object. Each
// consent comes from one authenticated Home command. Store commitments only.
import { credentialDigestOf as digest } from '@agenticprimitives/verifiable-credentials';
import type { HomeScope } from './federated-credentials.js';
import { issuerIntent, type HolderAuthorization, type HolderIntent, type HolderMailbox,
  type HolderPrincipal, type HolderProofRequest } from './federated-holder.js';

export type Limits = {destination:string; holder:string; source:string};
export type ReleaseAction = 'sign' | 'inspect' | 'deliver';
const refs = ({request,holder,mailboxVersion}: HolderMailbox) => ({request,holder,mailboxVersion});

function check(ok:unknown): asserts ok {
  if (!ok) throw Error('holder_policy_refused');
}

export function emailIssuer(profile?:string) {
  const {account} = JSON.parse(profile ?? '{}').profiles.EmailVerified;
  check(typeof account === 'string' && /^eip155:[1-9]\d*:0x[a-f0-9]{40}$/.test(account) && !/:0x0{40}$/.test(account));
  return account.split(':')[2]!;
}

// Separate domains prevent correlation of the three bucket types. No credential
// signer or private key is involved. This secret is dedicated to rate limits.
export async function privateLimits(key: string | undefined, current:HolderMailbox):Promise<Limits> {
  check(key && /^[A-Za-z0-9_-]{43}$/.test(key));
  const raw = Uint8Array.from(atob(key.replace(/-/g,'+').replace(/_/g,'/')+'='),c=>c.charCodeAt(0));
  check(raw.length === 32 && raw.some(x=>x!==0));
  const hmac = await crypto.subtle.importKey('raw',raw,{name:'HMAC',hash:'SHA-256'},false,['sign']);
  async function bucket(kind:string, ...values:string[]) {
    const data = new TextEncoder().encode(JSON.stringify(['ap.email.rate.v1',kind,...values]));
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC',hmac,data));
    return btoa(String.fromCharCode(...mac)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
  }
  const {subject,estate,origin} = current.scope;
  const [destination,holder,source] = await Promise.all([
    bucket('destination',current.email.normalize('NFC').toLowerCase()),
    bucket('holder',subject), bucket('source',estate,origin),
  ]);
  return {destination,holder,source};
}

export class EmailConsent {
  private readonly intentDigest: string;
  private readonly delegationDigest: string;
  private readonly releaseId = crypto.randomUUID();
  private approved?: {authorization:HolderAuthorization; operation:HolderIntent['operation']};
  private mailboxDigest?: string;
  private approvedAddress?: string;
  private expectedProof?: string;
  private writeConsumed = false;
  private state: 'issued'|'redeemed'|'authorized'|'signed'|'delivered' = 'issued';

  constructor(intent:HolderIntent, delegationDigest:string) {
    check(!Object.hasOwn(intent,'proof'));
    check(intent.operation==='open' || intent.operation==='mailbox-status' ||
      (intent.operation==='proof' && 'connection' in intent && intent.action.purpose==='email.connect'));
    this.intentDigest = digest(intent);
    this.delegationDigest = delegationDigest;
  }

  redeem() {
    check(this.state==='issued');
    this.state='redeemed';
  }
  checkGrant(grant:string) {
    check(grant===this.delegationDigest);
  }
  get consentDigest() { return this.approved?.authorization.consentDigest; }

  authorize(owner:HolderPrincipal, scope:HomeScope, intent:HolderIntent, issuer:string, grantExpires:number,
            current:HolderMailbox|null, nonce?:string) {
    check(!Object.hasOwn(intent,'proof') && this.state==='redeemed' && digest(intent)===this.intentDigest && digest(intent.scope)===digest(scope));
    const validUntil = Math.min(owner.validUntil,grantExpires,intent.operation==='proof' ? current?.validUntil ?? 0 : Infinity);
    const {delegationDigest,intentDigest} = this;
    const consentDigest = digest({scope,intentDigest,delegationDigest,validUntil,nonce:nonce??null,
      session:owner.credential,request:this.releaseId});
    const authorization: HolderAuthorization = {decision:'match',intentDigest,delegationDigest,consentDigest,validUntil};
    if (intent.operation==='proof') {
      check(current && 'connection' in intent && nonce && /^[a-zA-Z0-9_-]{22,128}$/.test(nonce));
      const action = intent.action;
      const {issuer:target, ...command} = action;
      check(target === issuer);
      const canonical = issuerIntent(scope,{...scope,...command,connection:refs(current)}, {EmailVerified:issuer});
      check(intentDigest===digest(canonical));
      const binding = {...scope,...refs(current),validUntil:current.validUntil};
      this.expectedProof = digest({action,binding,authorization,expiresAt:validUntil,nonce});
      this.mailboxDigest = digest(current);
    } else {
      check(!nonce && (intent.operation==='open' || intent.operation==='mailbox-status'));
      if (intent.operation==='open') this.approvedAddress = digest({email:intent.email,salt:this.releaseId});
    }
    this.approved = {authorization,operation:intent.operation};
    this.state='authorized';
    return structuredClone(authorization);
  }

  checkMailbox(next?:HolderMailbox) {
    check(this.state==='authorized' && this.approved);
    if (next) {
      check(!this.writeConsumed && this.approved.operation==='open' &&
        this.approvedAddress === digest({email:next.email,salt:this.releaseId}));
      this.writeConsumed = true;
    }
  }

  view(current:HolderMailbox|null) {
    if (!current) return null;
    const {email,...metadata} = current;
    return {...metadata,matchesAddress:this.approvedAddress===digest({email,salt:this.releaseId})};
  }

  release(action:ReleaseAction, proof:HolderProofRequest, current:HolderMailbox, at:number) {
    // credentialDigestOf intentionally omits an envelope's top-level proof.
    // Accept only the five signed request fields before comparing its digest.
    check(Object.keys(proof).sort().join(' ')==='action authorization binding expiresAt nonce');
    check(action==='sign' || action==='inspect' || action==='deliver');
    const proofDigest = digest(proof);
    check(this.expectedProof===proofDigest && this.mailboxDigest===digest(current) && at<proof.expiresAt);
    if (action==='sign') {
      check(this.state==='authorized');
      this.state='signed';
    } else {
      check(this.state==='signed' || this.state==='delivered');
      if (action==='deliver') {
        check(this.state==='signed' && proof.action.operation==='send');
        this.state='delivered';
      }
    }
    return {proofDigest,validUntil:proof.expiresAt};
  }
}
