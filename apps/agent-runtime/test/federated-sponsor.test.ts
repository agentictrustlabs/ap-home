import { describe, expect, it, vi } from 'vitest';
import type { Quote } from '../src/federated-credentials.js';
import {
  createFederatedSponsor, quoteDigest, sponsorTermsDigest, type SponsorAuthorization,
  type SponsorPolicy, type SponsorPorts, type SponsorReadback,
} from '../src/federated-sponsor.js';

const h = (s: string) => '0x'+s.repeat(64);
const caip = (s: string, chain = 2) => 'eip155:'+chain+':0x'+s.repeat(40);
const proof = 'opaque-presentation-reference';
const at = 1_800_000_000_000;
const home = { estate:'demo', origin:'https://estate.example.invalid', audience:'0x'+'a'.repeat(40) };
const scope = { ...home,subject:caip('8',11) };
const policy: SponsorPolicy = {
  payer:caip('1'),recipient:caip('2'),asset:caip('3'),audience:caip('4'),registry:caip('5',9),
  rule:'mailbox-control',maxPrice:'9007199254740993',dailyLimit:'18014398509481986',
  subjectLimit:'9007199254740993',maxTtlMs:60000,
};
const quote: Quote = {
  operationId:h('1'),name:'sample.me',subject:scope.subject,price:policy.maxPrice,payer:policy.payer,
  beneficiary:caip('6',9),audience:policy.audience,rule:policy.rule,expiresAt:at+30000,
};
const predicate = { purpose:'name.register',claim:'mailboxVerified',retention:'none',audience:quote.audience } as const;
const binding = { quoteDigest:quoteDigest(quote),termsDigest:sponsorTermsDigest(quote,home,policy),revision:h('e') };
const authority: SponsorAuthorization = {
  ...binding,subject:scope.subject,beneficiary:quote.beneficiary,request:predicate,price:quote.price,balance:policy.dailyLimit,
  allowance:policy.maxPrice,dailySpent:'0',subjectSpent:'0',available:true,grant:h('a'),presentation:h('8'),expiresAt:at+5000,
};
const registered = {
  name:quote.name,owner:quote.beneficiary,registry:policy.registry,receipt:h('7'),
};

function scenario() {
  const record: SponsorReadback = { ...binding,state:'quoted' };
  const effects = { debits:0,refunds:0 };
  let now = at;
  const allocate = vi.fn(async () => quote);
  const authorize = vi.fn(async (input: Parameters<SponsorPorts['authorize']>[0]) => {
    if (input.proof !== proof || input.termsDigest !== binding.termsDigest) return null;
    expect(input.scope).toEqual(scope);
    expect(input.request).toEqual(predicate);
    return structuredClone(authority);
  });
  const settle = vi.fn(async (action: Parameters<SponsorPorts['settle']>[0]) => {
    // Simulated treasury compare-and-set, including one presentation and its caps.
    if (record.state !== 'quoted') return;
    if (action.revision !== record.revision || action.proof !== proof || action.authorization.expiresAt <= now)
      throw Error('authorization_changed');
    Object.assign(record,{ state:'pending',revision:h('2'),debit:h('3') });
    effects.debits++;
  });
  const refund = vi.fn(async (action: Parameters<SponsorPorts['refund']>[0]) => {
    if (record.state !== 'refundable' || record.debit !== action.debit || action.revision !== record.revision) return;
    Object.assign(record,{ state:'refunded',revision:h('6'),refund:h('4') });
    effects.refunds++;
  });
  const ports: SponsorPorts = {
    home,policy,now:() => now,quote:allocate,read:async id => id === quote.operationId ? { ...record } : null,
    authorize,settle,refund,
    authorizeRefund:async ({ quoteDigest,termsDigest,revision }) => ({ quoteDigest,termsDigest,revision,grant:h('c'),expiresAt:now+1000 }),
  };
  const post = async (path: string,body: object,headers: Record<string,string> = {}) => {
    // Reconstruct the binding each request to exercise recovery without an in-memory checkpoint.
    const service = createFederatedSponsor(ports);
    const response = await service.fetch(new Request('https://sponsor.internal/'+path,{
      method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body),
    }));
    expect(response.headers.get('cache-control')).toBe('no-store');
    return { status:response.status,body:await response.json() };
  };
  return { ports,record,effects,allocate,authorize,settle,refund,post,advance:(ms: number) => { now += ms; } };
}

describe('private protected naming sponsor', () => {
  it('checks exact scope before reserving a quote and never accepts session or extra private input',async () => {
    const s = scenario();
    const body = { name:quote.name,scope };
    for (const input of [{ ...body,name:'SAMPLE.me' },{ ...body,email:'private' },
      { ...body,scope:{ ...scope,estate:'other' } },{ ...body,scope:{ ...scope,audience:caip('3') } }])
      expect((await s.post('quote',input)).status).toBe(403);
    expect((await s.post('quote',body,{ authorization:'Bearer sample' })).status).toBe(403);
    expect(s.allocate).not.toHaveBeenCalled();
    expect((await s.post('quote',body)).body).toEqual(quote);
    s.record.termsDigest = sponsorTermsDigest(quote,home,{ ...policy,recipient:caip('f') });
    expect((await s.post('quote',body)).status).toBe(403);
  });

  it('binds every quote term to the vault and refuses changed names, price, actor, target or policy',async () => {
    const s = scenario();
    for (const edit of [{ operationId:h('2') },{ name:'other.me' },{ price:'9007199254740992' },{ payer:caip('9') },
      { subject:caip('9') },{ beneficiary:caip('9',9) },{ rule:'other' },{ audience:caip('a') },
      { expiresAt:quote.expiresAt+1 },{ private:true }]) {
      expect((await s.post('settle',{ quote:{ ...quote,...edit },proof })).status).toBe(403);
    }
    expect((await s.post('settle',{ quote,proof:'private.credential.jwt' })).status).toBe(403);
    expect(s.authorize).not.toHaveBeenCalled();
    expect(s.effects.debits).toBe(0);
  });

  it('refuses withdrawn entitlements, overbroad disclosures, stale grants and exhausted exact integer limits', async () => {
    const s = scenario();
    const changes = [
      { expiresAt:at },{ price:'1' },{ grant:'missing' },{ presentation:h('0') },{ available:false },
      { subject:caip('9') },{ beneficiary:caip('a') },{ termsDigest:h('e') },{ revision:h('b') },
      { quoteDigest:h('7') },{ request:{...predicate,retention:'forever'} },{ request:{...predicate,claim:'email'} },
      { request:{...predicate,audience:caip('9')} },{ request:{...predicate,purpose:'verify'} },
      { balance:'9007199254740992' },{ allowance:'9007199254740992' },{ dailySpent:'9007199254740994' },
      { subjectSpent:'1' },{ dailySpent:'-1' },{ price:'01' },
    ];
    for (const edit of changes) {
      s.authorize.mockResolvedValueOnce({ ...authority,...edit } as SponsorAuthorization);
      expect((await s.post('settle',{ quote,proof })).status).toBe(403);
    }
    s.authorize.mockResolvedValueOnce(null);
    expect((await s.post('settle',{ quote,proof })).status).toBe(403);
    s.advance(30001);
    expect((await s.post('settle',{ quote,proof })).status).toBe(403);
    expect(s.settle).not.toHaveBeenCalled();
  });

  it('reconciles a lost debit reply repeatedly after expiry and requires final ownership', async () => {
    const s = scenario();
    s.ports.settle = async ctx => { await s.settle(ctx); throw Error('lost private details'); };
    const lost = await s.post('settle',{ quote,proof });
    expect(lost).toEqual({ status:403,body:{ state:'refused' } });
    expect(s.effects.debits).toBe(1);
    s.advance(60000);
    expect((await s.post('reconcile',{ quote })).body).toEqual({ operationId:quote.operationId,state:'pending' });
    s.record.state = 'settled';
    s.record.registration = { ...registered,owner:caip('a',9) };
    expect((await s.post('reconcile',{ quote })).status).toBe(403);
    s.record.registration = registered;
    for (let i=0;i<2;i++) expect((await s.post('reconcile',{ quote })).body).toEqual({ operationId:quote.operationId,state:'settled' });
    expect(s.settle).toHaveBeenCalledOnce();
    expect(s.refund).not.toHaveBeenCalled();
  });

  it('concurrent retries cannot consume a second debit or authorize a second name',async () => {
    const s = scenario();
    const attempts = await Promise.all([1,2].map(() => s.post('settle',{ quote,proof })));
    for (const a of attempts) expect(a.body).toEqual({ operationId:quote.operationId,state:'pending' });
    expect((await s.post('settle',{ quote,proof })).status).toBe(200);
    expect(s.effects.debits).toBe(1);
    expect(s.effects.refunds).toBe(0);
  });

  it('refunds exactly once only on a final failure and a separate current grant',async () => {
    const s = scenario();
    await s.post('settle',{ quote,proof });
    expect((await s.post('reconcile',{ quote })).body).toMatchObject({ state:'pending' });
    expect(s.refund).not.toHaveBeenCalled();
    s.record.state = 'refundable';
    expect((await s.post('reconcile',{ quote })).status).toBe(403);
    s.record.failure = h('5');
    const authorize = s.ports.authorizeRefund;
    s.ports.authorizeRefund = async () => null;
    expect((await s.post('reconcile',{ quote })).status).toBe(403);
    expect(s.effects.refunds).toBe(0);
    s.ports.authorizeRefund = authorize;
    s.ports.refund = async ctx => { await s.refund(ctx); throw Error('lost'); };
    expect((await s.post('reconcile',{ quote })).status).toBe(403);
    expect((await s.post('reconcile',{ quote })).body).toEqual({ operationId:quote.operationId,state:'disputed' });
    expect(s.effects).toEqual({ debits:1,refunds:1 });
  });
});
