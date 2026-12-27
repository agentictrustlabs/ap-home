import { expect, it } from 'vitest';
import { workloadNonces, WorkloadNonceDO } from '../../src/workload-nonces';

function store() {
  const buckets = new Map<string, Map<string, number>>();
  let queue = Promise.resolve();
  const ns = {
    idFromName: (name:string) => name,
    get(id:string) {
      // New object each time, like separate Worker instances reaching the same persistent storage.
      if (!buckets.has(id)) buckets.set(id, new Map());
      const data = buckets.get(id)!;
      const storage = {transaction(run: (tx:unknown)=>Promise<unknown>) {
        const result = queue.then(()=>run({ get:(key:string)=> data.get(key), put:(key:string,value:number)=>data.set(key,value),
          setAlarm:(n:number)=>data.set('alarm',n), delete:(key:string)=>data.delete(key) }));
        queue = result.then(()=>{});
        return result;
      }};
      const object = new WorkloadNonceDO({storage} as unknown as DurableObjectState);
      return {fetch:(url:string, init:RequestInit)=>object.fetch(new Request(url,init))};
    }
  } as unknown as DurableObjectNamespace;
  return {ns,buckets};
}
it('consumes once across verifier instances and keeps nonce values out of object names',async()=>{
  const {ns,buckets} = store();
  const until = Math.floor(Date.now()/1000)+45;
  const decisions = await Promise.all(Array.from({length:12},()=>workloadNonces(ns).consume('purpose','first-challenge',until)));
  expect(decisions.filter(x=>x==='consumed')).toHaveLength(1);
  expect(decisions.filter(x=>x==='replay')).toHaveLength(11);
  expect(await workloadNonces(ns).consume('other','first-challenge',until)).toBe('consumed');
  for (const [id,record] of buckets) {
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(record.get('alarm')).toBe((until+180)*1000);
  }
});
it('fails closed on expired requests and storage failures',async()=>{
  await expect(workloadNonces(store().ns).consume('id','nonce',1)).rejects.toThrow();
  await expect(workloadNonces({} as DurableObjectNamespace).consume('id','nonce',10)).rejects.toThrow();
});
