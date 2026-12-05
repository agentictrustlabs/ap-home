import type { MessageV1 } from '@agenticprimitives/a2a/standard';
import type { Address } from 'viem';

export const shiftCapability = 'wanderwell.get.studio.shifts';
export const visitCapability = 'wanderwell.get.studio.shiftvisit';
export const attendanceCapability = 'wanderwell.update.studio.shiftattendance';
export const staffOperations = new Set([shiftCapability,visitCapability,attendanceCapability]);
export function requestsTeamShifts(message:MessageV1) {
  return message.parts.some(part => staffOperations.has(String((part.data as {skill?:unknown} | undefined)?.skill)));
}
export interface StaffOperation {skill:string;provider:string;args:Record<string,unknown>}
export function staffRequest(message:MessageV1):StaffOperation|null {
  const raw=message.parts[0]?.data;
  if(message.parts.length!==1 || message.extensions?.length || Object.keys(message.metadata??{}).length || !raw || typeof raw!=='object')return null;
  const {skill,...args}=raw as Record<string,unknown>;
  const {provider,period,id,version,action,quantities}=args;
  if(typeof skill!=='string'||!staffOperations.has(skill)||typeof provider!=='string'||provider.length>67||!/^[a-z0-9]+(?:-[a-z0-9]+)*\.org$/.test(provider))return null;
  const allowed=skill===shiftCapability?['provider','period']:skill===visitCapability?['provider','id']:['provider','id','version','action','quantities'];
  if(!Object.keys(args).every(k=>allowed.includes(k)))return null;
  if(period!==undefined && !['upcoming','past'].includes(String(period)))return null;
  if(skill!==shiftCapability && (typeof id!=='string'||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)))return null;
  if(skill===attendanceCapability && (!Number.isSafeInteger(version) || Number(version)<0 || !['complete','no-show','undo-mark'].includes(String(action)) ||
    (quantities!==undefined && (action!=='complete'||!Array.isArray(quantities)||!quantities.length || quantities.length>32 || !quantities.every(n=>Number.isSafeInteger(n)&&n>=0&&n<=10000)))))return null;
  return {skill,provider,args};
}

export function shiftError(owner:Address, code:string, message:string, status:number) {
  return {owner,error:{code,message,status}};
}
const safeErrors:Record<string,[number,string]>={
  team_access_required:[403,'This business has no active assignment for this person.'],
  team_visit_unavailable:[403,'This visit is unavailable for this assignment.'],
  stale_revision:[409,'The bookings or team access changed. Reload before saving.'],
  invalid_transition:[409,'The attendance change is unavailable for this booking.'],
  invalid_quantity:[400,'Choose an available quantity for each participant.'],
  invalid_quantities:[400,'Enter one actual quantity for each booked participant.'],
};
type Row=Record<string,unknown>;
const object=(v:unknown):v is Row=>!!v && typeof v==='object' && !Array.isArray(v);
const number=(v:unknown)=>typeof v==='number' && Number.isSafeInteger(v) && v>=0;
function visitRow(row:unknown){
  if(!object(row) || typeof row.id!=='string' || typeof row.start!=='string' || !number(row.minutes) || !number(row.guests) ||
    !(['confirmed','completed','no-show'].includes(String(row.status)) || (row.kind==='class' && row.status==='cancelled'))) return null;
  const {id,start,minutes,guests,status}=row;
  if(row.kind!==undefined && row.kind!=="class")return null;
  return {id,start,minutes,guests,status,...(row.kind==="class"?{kind:"class"}:{})};
}
function projectRoster(raw:Row){
  if(typeof raw.name!=='string'||typeof raw.professional!=='string'||!Array.isArray(raw.shifts)||(raw.zone!==undefined&&typeof raw.zone!=='string'))return null;
  const shifts=[];
  for(const row of raw.shifts){
    if(!object(row)||![row.id,row.day,row.title,row.start,row.end,row.venue].every(v=>typeof v==='string')||!number(row.appointments)||
      (row.guests!==undefined&&!number(row.guests))||(row.visits!==undefined&&!Array.isArray(row.visits)))return null;
    const visits=row.visits?.map(visitRow);
    if(visits?.some(v=>!v))return null;
    const {id,day,title,start,end,venue,appointments,guests}=row;
    if(row.endDay!==undefined && (typeof row.endDay!=="string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.endDay)))return null;
    const cs=row.classSession;
    if(cs!==undefined && (!object(cs) || !number(cs.capacity) || !number(cs.taken) || !number(cs.left) || cs.left!==Number(cs.capacity)-Number(cs.taken)))return null;
    shifts.push({id,day,title,start,end,venue,appointments,...(row.endDay?{endDay:row.endDay}:{}),...(object(cs)?{classSession:{capacity:cs.capacity,taken:cs.taken,left:cs.left}}:{}),...(guests===undefined?{}:{guests}),...(visits?{visits}:{})});
  }
  return {name:raw.name,professional:raw.professional,...(raw.zone?{zone:raw.zone}:{}),shifts};
}
function projectVisit(raw:Row,id:unknown){
  const row=visitRow(raw);
  if(!row||row.id!==id||!number(raw.version)||typeof raw.canMark!=='boolean'||![raw.name,raw.service,raw.day,raw.zone,raw.venue].every(v=>typeof v==='string'))return null;
  const result:Row={...row,version:raw.version,name:raw.name,service:raw.service,day:raw.day,zone:raw.zone,venue:raw.venue,canMark:raw.canMark};
  for(const k of ['unit','terms','pricing','currency','markedAt','markedBy'])if(raw[k]!==undefined){if(typeof raw[k]!=='string')return null;result[k]=raw[k];}
  for(const k of ['totalCents','actualTotalCents','priorCompletedVisits','spotPriceCents'])if(raw[k]!==undefined){if(!number(raw[k]))return null;result[k]=raw[k];}
  for(const k of ['quantities','actualQuantities'])if(raw[k]!==undefined){if(!Array.isArray(raw[k])||!(raw[k] as unknown[]).every(number))return null;result[k]=raw[k];}
  return result;
}
// The verified route fixes the organization. The active team grant and visit are checked in its vault for every operation.
export async function assignedTeamOperation(org:Address,person:Address,input:StaffOperation,routeName:string|null,kind:(address:Address)=>Promise<string|null>,call:()=>Promise<Row>){
  if(input.provider!==routeName||person.toLowerCase()===org.toLowerCase()||!/^0x[0-9a-f]{40}$/i.test(person))return shiftError(org,'team_access_required','The connected person and registered business must match this request.',403);
  const [target,caller]=await Promise.all([kind(org),kind(person)]);
  if(target!=='org'||caller!=='person')return shiftError(org,'team_access_required','The connected person and registered business must match this request.',403);
  const row=await call();
  const unreadable=()=>shiftError(org,'team_shifts_unavailable','The business could not confirm the assigned visit or shifts.',503);
  if(typeof row.owner!=='string'||row.owner.toLowerCase()!==org.toLowerCase())return unreadable();
  if(row.error){
    const code=object(row.error)?row.error.code:null;
    const entry=typeof code==='string'&&Object.hasOwn(safeErrors,code)?safeErrors[code]:undefined;
    return entry?shiftError(org,String(code),entry[1],entry[0]):unreadable();
  }
  if(!object(row.result)) return unreadable();
  const result=input.skill===shiftCapability?projectRoster(row.result):projectVisit(row.result,input.args.id);
  return result?{owner:org,result}:unreadable();
}

// A staff write may alter only attendance on one visit. The versioned, agent-owned
// register and its current sign-in assignment are checked again at the vault boundary.
function assignedClassLeader(profileText:string|undefined, base:string, event:unknown, professional:string) {
  try {
    if(!profileText || typeof event!=="string" || !event.startsWith(base+"#plan-") || !professional.startsWith(base+"#plan-"))return false;
    const profile=JSON.parse(profileText);
    if(profile["@id"]!==base+"#studio-profile" || profile["@context"]?.item?.["@id"]!==base+"#plan-")return false;
    const nodes=profile["http://purl.org/dc/terms/relation"]?.["@included"];
    if(!Array.isArray(nodes))return false;
    const compact=(iri:string)=>"item:"+iri.slice((base+"#plan-").length);
    const occurrence=nodes.find(n=>n["@id"]===compact(event));
    const assignments=occurrence?.["@reverse"]?.["ww:forOccurrence"];
    return Array.isArray(occurrence?.["@type"]) && occurrence["@type"].includes("ww:ClassSession") &&
       Array.isArray(assignments) && assignments.length===1 && assignments[0]?.["ww:assignedResource"]?.["@id"]===compact(professional);
  }catch{return false;}
}
export function scopedAttendanceWrite(before:unknown,after:Row,person:string|undefined,args:Row,profileText?:string) {
  if(!object(before)||!person||args.version!==before.version||!Array.isArray(before.bookings)||!Array.isArray(after.bookings)||
     !Array.isArray(before.signIns)||before.bookings.length!==after.bookings.length) return false;
  const grant=before.signIns.find(row=>object(row)&&row.active===true&&(Object.hasOwn(before,'@context')
    ? row.reader==='did:pkh:eip155:34348:'+person.toLowerCase() : row.person===person.toLowerCase()));
  if(!grant || typeof grant.professional!=='string')return false;
  const base=typeof before['@id']==='string'?before['@id'].split('#')[0]:undefined;
  const index=before.bookings.findIndex(row=>object(row)&&(Object.hasOwn(before,'@context')
    ? typeof base==='string' && row['@id']===base+'#booking-'+args.id : row.id===args.id));
  if(index<0)return false;
  const old=before.bookings[index],next=after.bookings[index];
  if(!object(old)||!object(next)||!Array.isArray(old.staff))return false;
  const isClass=Array.isArray(old["@type"]) && old["@type"].includes("https://example.org/wanderwell/ontology#ClassSpotReservationLine");
  if(isClass ? !base || !assignedClassLeader(profileText,base,old.event,grant.professional) : !old.staff.includes(grant.professional))return false;
  const transition=args.action==='undo-mark'?['completed','no-show'].includes(String(old.status)) && next.status==='confirmed':
    old.status==='confirmed' && (args.action==='complete'?next.status==='completed':args.action==='no-show'&&next.status==='no-show');
  if(!transition)return false;
  const fields=new Set(['status','markedAt','actualQuantities','actualTotalCents','history']);
  const stripped=(row:Row)=>Object.fromEntries(Object.entries(row).filter(([key])=>!fields.has(key)));
  const clean=(reg:Row,bookings:unknown[])=>({...reg,version:0,bookings:bookings.map((r,k)=>k===index?stripped(r as Row):r)});
  const stable=(value:unknown)=>JSON.stringify(value,(_,v)=>object(v)
    ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
  return stable(clean(before,before.bookings))===stable(clean(after,after.bookings));
}
