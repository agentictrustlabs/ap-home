import {describe,expect,it,vi} from 'vitest';
import {standardServerFor} from '../src/standard-a2a';
import {businessOperation} from '../src/studio-operations';
import {assignedTeamOperation,shiftCapability,visitCapability,attendanceCapability} from '../src/studio-team';
const org='0x2222222222222222222222222222222222222222',person='0x1111111111111111111111111111111111111111',provider='atelier.org';
const shift={id:'a',title:'Market',day:'2027-02-10',start:'09:00',end:'11:00',venue:'Main Hall',appointments:2,guests:3};
const roster={name:'Atelier',professional:'Morgan',zone:'America/Denver',shifts:[shift]};
const input={provider,skill:shiftCapability,args:{provider}};
const kind=async(who:string)=>who===org?'org':'person';

describe('Studio staff shift read at the addressed organization',()=>{
  it('binds the org name, both account kinds and latest team decision, then returns only the staff projection',async()=>{
    const internal=vi.fn(async()=>({owner:org,record:'private register',result:{...roster,customers:['private contact'],shifts:[{...shift,contacts:'personal mail'}]}}));
    expect(await assignedTeamOperation(org,person,input,provider,kind,internal)).toEqual({owner:org,result:roster});
    expect(await assignedTeamOperation(org,person,input,'another.org',kind,internal)).toMatchObject({error:{status:403}});
    expect(await assignedTeamOperation(org,org,input,provider,kind,internal)).toMatchObject({error:{status:403}});
    expect(await assignedTeamOperation(org,person,input,provider,async()=>'org',internal)).toMatchObject({error:{status:403}});
    expect(internal).toHaveBeenCalledTimes(1);
    expect(await assignedTeamOperation(org,person,input,provider,kind,async()=>({owner:org,error:{code:'team_access_required',message:'private unrelated names'}}))).toEqual({owner:org,error:{status:403,code:'team_access_required',message:'This business has no active assignment for this person.'}});
  });
  it('requires the Studio bearer; a successful or revoked shift read never becomes retrievable task history',async()=>{
    let revoked=false;
    const read=vi.fn(async()=>revoked?{owner:org,error:{code:'team_access_required'}}:{owner:org,result:roster});
    const relay=vi.fn((a:typeof org,p:typeof person,n:typeof input)=>assignedTeamOperation(a,p,n,provider,kind,read));
    const ask=vi.fn(async()=>{throw Error('unexpected harness call');});
    const server=standardServerFor(org,{name:provider,capabilities:{},skills:[]} as never,'test-staff.example',{
      env:{A2A_INTERNAL_MARKER:'test-only-staff'},appFetch:ask,
      verifySession:async token=>token==='unknown'?{ok:false,status:401,error:'invalid'}:{ok:true,sa:person,clientId:token==='test-staff'?'wanderwell-studio':'unrelated'},
      studioTeam:relay as never,
    });
    const rpc=async(method:string,params:object,bearer?:string)=>await (await server.handle(new Request('https://test-staff.example/api/a2a',{method:'POST',headers:{'content-type':'application/json',...(bearer?{authorization:'Bearer '+bearer}:{})},body:JSON.stringify({jsonrpc:'2.0',id:'1',method,params})}))).json() as any;
    const send=(bearer?:string,extra={})=>rpc('SendMessage',{message:{messageId:crypto.randomUUID(),role:'ROLE_USER',parts:[{data:{skill:shiftCapability,provider,...extra}}]}},bearer);
    for(const bearer of [undefined,'unknown','other-client']) expect(JSON.stringify(await send(bearer))).not.toContain('Morgan');
    expect(relay).not.toHaveBeenCalled();
    expect((await send('test-staff',{person:org})).result.task.artifacts[0].parts[0].data.error.code).toBe('invalid_provider');
    expect(relay).not.toHaveBeenCalled();
    const first=await send('test-staff');
    expect(first.result.task.artifacts[0].parts[0].data).toEqual({skill:shiftCapability,owner:org,result:roster});
    expect(relay).toHaveBeenCalledWith(org,person,input);
    expect(JSON.stringify(await rpc('GetTask',{id:first.result.task.id},'test-staff'))).not.toContain('Morgan');
    expect(JSON.stringify(await rpc('ListTasks',{},'other-client'))).not.toContain('Morgan');
    revoked=true;
    expect((await send('test-staff')).result.task.artifacts[0].parts[0].data).toMatchObject({owner:org,error:{code:'team_access_required',status:403}});
    expect(read).toHaveBeenCalledTimes(2);
    expect(ask).not.toHaveBeenCalled();
  });
  it('admits only the shift capability for the team role and does not write from a shift lookup',async()=>{
    const write=vi.fn(async()=>{});
    const read=vi.fn(async()=>({bytesB64:btoa('{}')}));
    const execute=vi.fn(async()=>({ok:true,record:{},result:roster}));
    const op={org,person,role:'team' as const,capability:shiftCapability,args:{provider}};
    const answer=await businessOperation(op,{execute},read,write);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({role:'team',org,person,capability:shiftCapability,args:{provider}}));
    expect(answer).toMatchObject({error:{code:'unexpected_write'}});
    expect(await businessOperation({...op,capability:'wanderwell.get.studio.desk'},{execute},read,write)).toMatchObject({error:{code:'forbidden'}});
    expect(write).not.toHaveBeenCalled();expect(execute).toHaveBeenCalledTimes(1);
  });
});

it('relays an assigned attendance change privately and refuses a different booking or changes to the wider register',async()=>{
  const {scopedAttendanceWrite,staffRequest}=await import('../src/studio-team');
  const id='00000000-0000-4000-8000-000000000004';
  const original={version:8,signIns:[{person,active:true,professional:'artist'}],bookings:[
    {id,staff:['artist'],status:'confirmed',totalCents:2500,quantities:[2]},
    {id:'other',staff:['other-artist'],status:'confirmed',totalCents:4000},
  ]};
  const next={...original,version:9,bookings:[{...original.bookings[0],status:'completed',actualQuantities:[1],actualTotalCents:1250},original.bookings[1]]};
  const args={id,provider,version:8,action:'complete',quantities:[1]};
  expect(scopedAttendanceWrite(original,next,person,args)).toBe(true);
  expect(scopedAttendanceWrite(original,{...next,bookings:[{...next.bookings[0],quantities:[1]},next.bookings[1]]},person,args)).toBe(false);
  expect(scopedAttendanceWrite(original,{...next,signIns:[]},person,args)).toBe(false);
  expect(scopedAttendanceWrite({...original,signIns:[]},next,person,args)).toBe(false);
  expect(scopedAttendanceWrite(original,next,person,{...args,version:7})).toBe(false);
  const message=(skill:string,args:object)=>({messageId:'1',role:'ROLE_USER' as const,parts:[{data:{skill,...args}}]});
  const op=staffRequest(message(attendanceCapability,args))!;
  expect(op).toMatchObject({skill:attendanceCapability,args});
  expect(staffRequest(message(attendanceCapability,{...args,person:org}))).toBeNull();
  expect(staffRequest(message(visitCapability,{provider,id,version:9}))).toBeNull();
  const result={id,start:'09:00',minutes:30,guests:1,status:'completed',name:'Guest',day:'2026-12-04',zone:'UTC',venue:'Studio',service:'Repair',version:9,canMark:false,priorCompletedVisits:2,markedAt:'2026-12-04T12:00:00Z',markedBy:'Assigned staff',totalCents:2500,actualTotalCents:1250};
  const out=await assignedTeamOperation(org,person,op,provider,kind,async()=>({owner:org,result:{...result,phone:'private phone',allBookings:original.bookings}}));
  expect(out).toEqual({owner:org,result});
  expect(await assignedTeamOperation(org,person,op,provider,kind,async()=>({owner:org,result:{...result,id:'other'}}))).toMatchObject({error:{status:503}});
});
