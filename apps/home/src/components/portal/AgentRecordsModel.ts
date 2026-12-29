import type { ImpactContactProfile } from '../../profile-store';
import { CHAIN_ID } from '../../lib/chain';
import { privateRecord, privateBodyBytes, privateRecordCapacity, type PrivateRecord, type PrivateRecordMeta } from '@ap-home/shared/private-agent';

export type RecordKind = 'profile' | 'contact' | 'note' | 'task' | 'memory' | 'playbook';
export type StoredRecord = PrivateRecord;
export type RecordHead = PrivateRecordMeta;
export type Values = Record<string, string | boolean>;
type Field = {
  key: string; label: string; type?: 'email' | 'tel' | 'date' | 'checkbox' | 'area';
  placeholder?: string; required?: boolean; rows?: number;
};
type Definition = {
  heading: string; subject: string; titleLabel: string; example: string; description: string;
  fields: Field[];
};
// Keep this personal record a subset of Home's person profile. The display
// name is the record title, independent of any published agent name.
const profileFields = [
  { key:'location', label:'Location' },
  { key:'about', label:'About you', type:'area', rows:5, placeholder:'A line about you' },
] satisfies (Field & {key:keyof ImpactContactProfile})[];

// Read the original fixed shape for existing records and backups only.
// Its additional values must survive edits but never become form controls.
const originalProfileFields: Field[] = [...profileFields, {key:'pronouns',label:''}, {key:'timeZone',label:''}];

export const definitions: Record<RecordKind, Definition> = {
  profile: {
    heading: 'Profile', subject: 'profile', titleLabel: 'Display name', example: 'How you like to be addressed',
    description: 'Keep your personal details here. Saving this profile leaves your public name and sign-in details unchanged.',
    fields: profileFields,
  },
  contact: {
    heading: 'Friends', subject: 'contact', titleLabel: 'Name', example: 'Person or organization',
    description: 'Keep a private address book. Adding a contact sends no invitation and grants no access.',
    fields: [
      { key:'organization', label:'Organization' },
      { key:'email', label:'Email', type:'email' }, { key:'phone', label:'Phone', type:'tel' },
      { key:'agent', label:'Agent address', placeholder:'An address shared with you' },
      { key:'notes', label:'Notes', type:'area', rows:4, placeholder:'How you met or what to follow up on' },
    ],
  },
  note: {
    heading: 'Library', subject: 'note', titleLabel: 'Title', example: 'What is this note about?',
    description: 'Collect reading notes, references and ideas for your own use.',
    fields: [
      { key:'tags', label:'Tags', placeholder:'Reading, research' },
      { key:'text', label:'Note', type:'area', rows:10, required:true, placeholder:'Write a note or paste a reference…' },
    ],
  },
  task: {
    heading: 'Work', subject: 'task', titleLabel: 'Task', example: 'What do you want to do?',
    description: 'Plan your next steps and mark them complete. Due dates appear here without sending reminders.',
    fields: [
      { key:'due', label:'Due date', type:'date' },
      { key:'done', label:'Completed', type:'checkbox' },
      { key:'details', label:'Details', type:'area', rows:5 },
    ],
  },
  memory: {
    heading: 'Memory', subject: 'memory', titleLabel: 'Topic', example: 'A preference, decision or lesson',
    description: 'Save details you want to remember. An assistant can use these only if you share them separately.',
    fields: [
      { key:'context', label:'Context', placeholder:'Where does this apply?' },
      { key:'text', label:'What to remember', type:'area', rows:7, required:true },
    ],
  },
  playbook: {
    heading: 'Playbook', subject: 'playbook', titleLabel: 'Title', example: 'Prepare a meeting agenda',
    description: 'Ask uses your approved playbook, or Person Steward when none is assigned. Drafts saved here stay inactive and grant no permissions.',
    fields: [
      { key:'goal', label:'Goal', placeholder:'What should the result look like?' },
      { key:'when', label:'When to use', placeholder:'Before the weekly team meeting' },
      { key:'steps', label:'Instructions', type:'area', rows:7, required:true, placeholder:'Describe the steps in order…' },
      { key:'limits', label:'Limits and approvals', type:'area', rows:3, placeholder:'What should always require your review?' },
    ],
  },
};

export const MAX_BYTES = privateBodyBytes;
export const utf8Size = (value:string) => new TextEncoder().encode(value).length;
export function encodeFields(kind:RecordKind, fields:Values) {
  if (kind === 'profile' && !fields.pronouns && !fields.timeZone) {
    const { location, about } = fields;
    return JSON.stringify({version:2, kind, fields:{location, about}});
  }
  return JSON.stringify({version:1,kind,fields});
}
export const contactBody = (agent:string, notes='') =>
  encodeFields('contact', {organization:'',email:'',phone:'',agent,notes});
export const blankFields = (kind:RecordKind):Values =>
  Object.fromEntries(definitions[kind].fields.map(f=>[f.key,f.type === 'checkbox' ? false : '']));

const validDay = (v:string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !v.startsWith('0000') &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10)===v;
const exact = (o:unknown, keys:string[]):o is Record<string,unknown> =>
  !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length===keys.length && keys.every(k=>Object.hasOwn(o,k));
const invalid = ():never => { throw Error('invalid_private_record'); };
const singleLine = (s:string) => !/[\p{Cc}\p{Cf}]/u.test(s);
export const validTitle = (s:string) => !!s.trim() && s.length<=120 && singleLine(s);

export function readFields(kind: RecordKind, body: string): Values {
  if (!Object.hasOwn(definitions,kind) || utf8Size(body)>MAX_BYTES) return invalid();
  const data:unknown = JSON.parse(body);
  if (!exact(data,['version','kind','fields']) || data.kind!==kind ||
      (data.version!==1 && !(kind==='profile' && data.version===2))) return invalid();
  const schema = kind==='profile' && data.version===1 ? originalProfileFields : definitions[kind].fields;
  if (!exact(data.fields,schema.map(f=>f.key))) return invalid();
  for (const field of schema) {
    const v = data.fields[field.key];
    if (field.type==='checkbox') {
      if (typeof v!=='boolean') return invalid();
    } else if (typeof v!=='string' || (field.required && !v.trim()) ||
        (field.type!=='area' && !singleLine(v)) || (field.type==='date' && v && !validDay(v)) ||
        (field.type==='email' && v && !/^[^\s@]+@[^\s@]+$/.test(v))) return invalid();
  }
  return data.fields as Values;
}

export function recordExport(agent:string,kind:RecordKind,records:StoredRecord[]) {
  return JSON.stringify({version:1,agent,chainId:CHAIN_ID,kind,exportedAt:new Date().toISOString(),
    records:records.map(({id,title,body,revision})=>({id,title,body,revision}))},null,2);
}

export const MAX_IMPORT = 4*1024*1024;
export function readCopy(agent:string, kind:RecordKind, raw:string) {
  if (utf8Size(raw)>MAX_IMPORT) return invalid();
  const copy: unknown = JSON.parse(raw);
  if (!exact(copy,['version','agent','chainId','kind','exportedAt','records']) ||
      copy.version!==1 || copy.agent!==agent || copy.kind!==kind || copy.chainId!==CHAIN_ID ||
      typeof copy.exportedAt!=='string' || !Number.isFinite(Date.parse(copy.exportedAt)) ||
      !Array.isArray(copy.records) || !copy.records.length || copy.records.length>privateRecordCapacity(kind)) return invalid();
  const seen = new Set<string>();
  return copy.records.map((value:unknown):StoredRecord=>{
    const r = privateRecord.parse(value);
    if (seen.has(r.id) || !validTitle(r.title)) return invalid();
    readFields(kind,r.body);
    seen.add(r.id);
    return {id:r.id,title:r.title,body:r.body,revision:0};
  });
}
