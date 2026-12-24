import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { again, federatedHome, firstRenewalAfter } from '../src/federated-home-bindings';
import type { HolderIntent } from '../src/federated-holder';

const account = (d:string) => '0x' + d.repeat(40);
const scope = { subject:'eip155:321:' + account('1'), estate:'first', origin:'https://home.example.invalid', audience:account('2') };
const issuer = account('3');
const connection = { request:crypto.randomUUID(), holder:crypto.randomUUID(), mailboxVersion:crypto.randomUUID() };
const challenge = crypto.randomUUID();
const code = '12345678';
const session = 'private-home-session';
const pause = (ms:number) => new Promise<void>(resolve => setTimeout(resolve,ms));
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup() {
  const controller = new AbortController();
  const consent = vi.fn(async (_intent:HolderIntent) => crypto.randomUUID() as string);
  const issue = vi.fn(async () => crypto.randomUUID() as string);
  const requests: { request:Request; body:unknown; at:number }[] = [];
  const holder: { session:string; scope:object }[] = [];
  const renew = vi.fn(async () => new Response(null,{status:204}));
  let resolve!: (response:Response) => void;
  let reject!: (reason:Error) => void;
  const pending = new Promise<Response>((yes,no) => { resolve=yes; reject=no; });
  const unused = async ():Promise<Response> => { throw Error('unexpected request'); };
  const service = federatedHome({
    FEDERATED_CREDENTIALS_PROFILE:JSON.stringify({audience:scope.audience,profiles:{EmailVerified:{account:'eip155:42:'+issuer}}}),
    FEDERATED_RECEIPTS:{fetch:unused}, FEDERATED_TRUST:{fetch:unused},
    FEDERATED_HOLDER:{async fetch(request) {
      if (request.url.endsWith('/mailbox-status')) return Response.json({restartable:false});
      holder.push(await request.json() as typeof holder[number]);
      return Response.json({proof:await issue()});
    }},
    FEDERATED_ISSUERS:{async fetch(request) {
      requests.push({request,body:request.body ? await request.json() : null,at:Date.now()});
      if (request.url.endsWith('/prepare-email')) return new Response(null,{status:204});
      if (request.url.endsWith('/continue-email')) return renew();
      request.signal.addEventListener('abort',()=>reject(Error('aborted')), {once:true});
      return pending;
    }},
  },scope,session,{
    read:async()=>({...scope,type:'ap.home-federated-credentials.v1',revision:1,connection:{...connection,challenge}}),
    write:async()=>{},
  },Date.now,consent,controller.signal);
  const complete = () => resolve(Response.json({state:'recorded',offerRef:crypto.randomUUID(),receiptRef:crypto.randomUUID()}));
  return { consent, issue, requests, holder, renew, controller, complete, service };
}

it.each(['confirm','resume'] as const)('renews only the original %s proof during a long issuance', async operation => {
  const f = setup();
  f.issue.mockResolvedValueOnce('original').mockImplementation(async () => { await pause(11_000); return crypto.randomUUID(); });
  const result = f.service.act(operation === 'confirm' ? {action:'confirm',code} : {action:'resume'});
  await vi.advanceTimersByTimeAsync(1);
  // No second proof is asked for while the issuance is young.
  expect(f.issue).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(firstRenewalAfter - 2);
  expect(f.issue).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.issue).toHaveBeenCalledTimes(2);
  expect(f.requests.map(x=>x.request.url)).toEqual(['https://issuers.internal/prepare-email','https://issuers.internal/'+operation]);
  const first = f.requests[1]!;
  const id = first.request.headers.get('x-ap-continuation');
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(first.body).toEqual({proof:'original',challenge,...(operation==='confirm'?{code}:{})});
  await vi.advanceTimersByTimeAsync(22_000);
  expect(f.renew).toHaveBeenCalledTimes(2);
  expect(f.issue).toHaveBeenCalledTimes(4);
  expect(f.consent).toHaveBeenCalledTimes(4);
  for (const [intent] of f.consent.mock.calls)
    expect(intent).toEqual({scope,operation:'proof',action:{issuer,operation,purpose:'email.connect',challenge},connection});
  expect(new Set(f.holder.map(x=>x.session)).size).toBe(4);
  for (const call of f.holder) {
    expect(call.session).not.toBe(session);
    expect(call.scope).toEqual({...scope,operation,purpose:'email.connect',connection,challenge});
  }
  const updates = f.requests.slice(2);
  for (const {request,body} of updates) {
    expect(request.url).toBe('https://issuers.internal/continue-email');
    expect(request.method).toBe('POST');
    expect(request.redirect).toBe('manual');
    expect(Object.fromEntries(request.headers)).toEqual({'content-type':'application/json','x-ap-continuation':id});
    expect(body).toEqual({proof:expect.any(String)});
    expect(JSON.stringify(body)).not.toContain(code);
  }
  expect(new Set(updates.map(r=>JSON.stringify(r.body))).size).toBe(2);
  f.complete();
  await expect(result).resolves.toMatchObject({connection:'verified',email:'offered'});
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.renew).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('limits fast renewals and stops on the first refusal without submitting another code',async()=>{
  const f=setup();
  f.renew.mockResolvedValueOnce(new Response(null,{status:204})).mockResolvedValueOnce(new Response(null,{status:403}));
  const result=f.service.act({action:'confirm',code});
  await vi.advanceTimersByTimeAsync(firstRenewalAfter + 6_999);
  expect(f.renew).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(35_000);
  expect(f.renew).toHaveBeenCalledTimes(2);
  expect(f.requests[3]!.at-f.requests[2]!.at).toBe(7000);
  expect(f.requests.filter(x=>x.request.url.endsWith('/confirm'))).toHaveLength(1);
  f.complete();
  await result;
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['expired','replay','cancel'] as const)('stops renewal when the live approval fails (%s)',async mode=>{
  const f=setup();
  if(mode==='expired') f.consent.mockResolvedValueOnce('one').mockRejectedValueOnce(Error('session revoked'));
  if(mode==='replay') f.issue.mockResolvedValue('reused');
  if(mode==='cancel') f.consent.mockResolvedValueOnce('one').mockImplementation(async()=>{await pause(2_000);return 'late';});
  const result=f.service.act({action:'resume'});
  await vi.advanceTimersByTimeAsync(mode==='cancel' ? 10 : firstRenewalAfter + 10);
  if(mode==='cancel'){
    f.controller.abort();
    await expect(result).rejects.toThrow('aborted');
  } else {
    f.complete();
    await result;
  }
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.renew).not.toHaveBeenCalled();
  expect(f.issue).toHaveBeenCalledTimes(mode==='replay'?2:1);
  expect(vi.getTimerCount()).toBe(0);
});

it('finishes renewal before the deadline even if the original response is still pending',async()=>{
  const f=setup();
  const result=f.service.act({action:'resume'});
  await vi.advanceTimersByTimeAsync(115_000);
  const count=f.renew.mock.calls.length;
  expect(count).toBeGreaterThan(1);
  expect(count).toBeLessThan(18);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.renew).toHaveBeenCalledTimes(count);
  f.complete();
  await result;
  expect(vi.getTimerCount()).toBe(0);
});

it('repeats a refused read once, in full, and no more',async()=>{
  const read=vi.fn(async()=>'set');
  expect(await again(read)).toBe('set');
  expect(read).toHaveBeenCalledTimes(1);
  read.mockRejectedValueOnce(Error('moved'));
  expect(await again(read)).toBe('set');
  expect(read).toHaveBeenCalledTimes(3);
  read.mockRejectedValue(Error('moved'));
  await expect(again(read)).rejects.toThrow('moved');
  expect(read).toHaveBeenCalledTimes(5);
});
