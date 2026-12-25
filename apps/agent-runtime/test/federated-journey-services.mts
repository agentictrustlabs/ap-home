// Private transports and policy checks run unmodified. The external custodian,
// transaction journal, consent decision and chain readers are offline fixtures.
import assert from 'node:assert/strict';
import { createFederatedHolderBinding, HOLDER_MAILBOX, type HolderProofRequest } from '../src/federated-holder.js';
import { createFederatedSponsor, sponsorTermsDigest, quoteDigest } from '../src/federated-sponsor.js';
import type { Quote } from '../src/federated-credentials.js';
import { fixtureTrust } from './federated-trust-fixture.mts';

export async function disposableCustodian() {
  const algorithm = { name: 'ECDSA', hash: 'SHA-256' };
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign','verify']);
  const requests = new Map<string,HolderProofRequest>();
  const bytes = (request: HolderProofRequest) => new TextEncoder().encode(JSON.stringify(request));
  async function verify(proof: string, input: HolderProofRequest) {
    return crypto.subtle.verify(algorithm,keys.publicKey,new Uint8Array(Buffer.from(proof, 'base64url')),bytes(input));
  }
  return {
    verify,
    async sign(input: HolderProofRequest) {
      const proof = Buffer.from(await crypto.subtle.sign(algorithm,keys.privateKey,bytes(input))).toString('base64url');
      requests.set(proof, structuredClone(input));
      return proof;
    },
    async consume(proof: string, action: unknown, now: number) {
      const input = requests.get(proof);
      assert.ok(input && requests.delete(proof) && now < input.expiresAt && await verify(proof,input));
      assert.deepEqual(input.action, action);
      return input.binding;
    },
  };
}

export async function journeyServices(f: any, coreRoot: string, quote: Quote, session: string, email: string, hooks: {
  allowed():boolean; held():string; send():void; present():void; debit():void; reconcile():number;
}) {
  const { subject, estate, origin, audience, request, holder, mailboxVersion, validUntil, limits } = f.request;
  const scope = { subject, estate, origin, audience };
  const home = { estate, origin, audience };
  const { operationId, name } = quote;
  const { profiles, now } = f.config;
  const hash = (x:string) => '0x' + x.repeat(64);
  const registration = f.purchase.registration;
  const policy = { payer:quote.payer, audience:quote.audience, rule:quote.rule, asset:'eip155:1:0x'+'2'.repeat(40),
    recipient:'eip155:1:0x'+'4'.repeat(40), registry:'eip155:'+registration.chainId+':'+registration.registry,
    maxPrice:'10000000', dailyLimit:'20000000', subjectLimit:'10000000', maxTtlMs:60000 };
  const expected = { quoteDigest:quoteDigest(quote), termsDigest:sponsorTermsDigest(quote,home,policy), revision:hash('b') };
  f.name.quoteDigest = f.purchase.quoteDigest = expected.quoteDigest;
  const signer = await disposableCustodian();
  let debited = false, settled = false, presentation: string | undefined;
  f.config.authorize = async (proof:string, action:{purpose:string}) => {
    const binding = await signer.consume(proof, action, now());
    // Abuse limits are supplied only by the issuing service.
    const resolved = action.purpose === 'email.connect' ? { ...binding, limits } : binding;
    assert.deepEqual(resolved, action.purpose === 'email.connect' ? f.request : f.name);
    return resolved;
  };
  f.config.settled = async () => settled ? f.purchase : null;
  return {
    FEDERATED_TRUST: await fixtureTrust(f,coreRoot),
    FEDERATED_HOLDER: createFederatedHolderBinding({
      scope:home, now, issuers:{ EmailVerified:profiles.EmailVerified.account.split(':')[2],
        NameRegistered:profiles.NameRegistered.account.split(':')[2] },
      verifySession:async token => token===session ?
        {subject,estate,origin,credential:'disposable-passkey',role:'custody-grade',validUntil} : null,
      hasCustody:async p => p.subject===subject && p.credential==='disposable-passkey',
      authorize:async (_,intent) => ({decision:'match',intentDigest:f.vc.credentialDigestOf(intent),
        delegationDigest:hash('d'),consentDigest:f.vc.credentialDigestOf({scope,intent}),validUntil}),
      vault:{
        async read(s,key) {
          assert.deepEqual(s,scope);
          assert.equal(key,HOLDER_MAILBOX);
          return { type:'ap.federated-mailbox.v1',scope,revision:1,email,request,holder,mailboxVersion,validUntil };
        },
        async compareAndSet() { throw Error('existing mailbox should be reused'); },
      },
      sign:async input => {
        if (input.action.operation==='send') hooks.send();
        return signer.sign(input);
      },
      verify:signer.verify,
      naming:{
        readQuote:async (_,id) => id===operationId ? {quote,state:settled?'settled':'quoted',holder,validUntil} : null,
        verifyGrant:async (_,candidate,request) => {
          assert.deepEqual(candidate,quote);
          assert.deepEqual(request,{purpose:'name.register',audience:quote.audience,claim:'mailboxVerified',retention:'none'});
          return hooks.allowed();
        },
        verifyHeld:async (_,offer)=>offer.credential===hooks.held() && f.mail.state.status==='valid',
        present:async () => {
          assert.ok(hooks.allowed() && !presentation);
          hooks.present();
          presentation = crypto.randomUUID();
          return presentation;
        },
      },
    }),
    FEDERATED_SPONSOR: createFederatedSponsor({
      home, policy, now,
      quote:async (requested,s) => {
        assert.deepEqual(s,scope);
        assert.equal(requested,name);
        return quote;
      },
      read:async id => {
        assert.equal(id,operationId);
        if (!debited) return { ...expected,state:'quoted' };
        if (hooks.reconcile()===1) return { ...expected,state:'pending' };
        settled = true;
        return { ...expected,state:'settled',debit:hash('c'),registration:{
          name,registry:policy.registry,owner:quote.beneficiary,receipt:registration.transactionHash,
        } };
      },
      authorize:async input => {
        assert.ok(presentation && input.proof===presentation && hooks.allowed());
        assert.deepEqual(input.quote, quote);
        return { ...expected,subject,beneficiary:quote.beneficiary,request:input.request,price:quote.price,balance:'20000000',
          allowance:'20000000',dailySpent:'0',subjectSpent:'0',available:true,grant:hash('a'),
          presentation:f.vc.credentialDigestOf({presentation}),expiresAt:quote.expiresAt };
      },
      settle:async input => {
        assert.ok(!debited && presentation && input.proof===presentation && input.revision===expected.revision);
        debited = true;
        presentation = undefined;
        hooks.debit();
        throw Error('settlement_response_lost');
      },
      refund:async () => { throw Error('unexpected reversal'); },
    }),
  };
}
