import type { Hex } from 'viem';
import { getRecord, listRecords, recordId, saveRecord } from '../../home/agent-records';
import { MAX_IMPORT, readCopy, recordExport, type RecordHead, type RecordKind, type StoredRecord } from './AgentRecordsModel';

const check = (ok:boolean) => { if (!ok) throw Error('record_selection_changed'); };
const same = (a:RecordHead,b:RecordHead) => a.id===b.id && a.revision===b.revision && a.title===b.title;
function consistent(a: RecordHead[], b: RecordHead[]) {
  check(a.length === b.length && a.every(r=>b.some(v=>same(r,v))));
}

// Keep vault reads bounded, even for a full collection. A partial read cannot
// become a valid backup or decide which records a restore should skip.
export async function readCollection(agent:Hex, kind: RecordKind, heads:RecordHead[], current:()=>boolean) {
  const all:StoredRecord[] = [];
  for (let i=0;i<heads.length;i+=3) {
    check(current());
    const batch = await Promise.all(heads.slice(i,i+3).map(async h=>{
      const r = await getRecord(agent,kind,h.id);
      check(same(h,r));
      return r;
    }));
    all.push(...batch);
  }
  check(current());
  return all;
}

export async function downloadCopy(agent:Hex, kind:RecordKind, heads:RecordHead[], current:()=>boolean) {
  const records = await readCollection(agent,kind,heads,current);
  consistent(heads,await listRecords(agent,kind));
  check(current());
  const url=URL.createObjectURL(new Blob([recordExport(agent,kind,records)],{type:'application/json'}));
  const link=document.createElement('a');
  link.href=url;
  link.download='private-'+kind+'-'+new Date().toISOString().slice(0,10)+'.json';
  try { link.click(); } finally { setTimeout(()=>URL.revokeObjectURL(url),1000); }
}

export async function previewCopy(agent:Hex, kind:RecordKind, file:File, heads:RecordHead[], current:()=>boolean) {
  check(file.size<=MAX_IMPORT);
  const saved = readCopy(agent,kind,new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()));
  const existing = await readCollection(agent,kind,heads,current);
  const known = new Set(existing.map(r=>JSON.stringify([r.title,r.body])));
  const additions = saved.filter(r=>{
    const key = JSON.stringify([r.title,r.body]);
    if (known.has(key) || existing.some(v=>v.id===r.id) || (kind==='profile' && existing.length)) return false;
    known.add(key);
    return true;
  });
  return {additions, skipped:saved.length-additions.length};
}

export async function restoreCopy(agent:Hex, kind:RecordKind, heads:RecordHead[], additions:StoredRecord[], current:()=>boolean) {
  consistent(heads,await listRecords(agent,kind));
  const confirmed:StoredRecord[] = [];
  for (const r of additions) {
    check(current());
    // A deleted identifier stays retired. A restored copy is a new record.
    try { confirmed.push(await saveRecord(agent,kind,{...r,id:recordId(),revision:0})); }
    catch { break; }
  }
  return confirmed;
}
