// A private binding drives this exchange. Only the publisher chooses a query.
// The edge can supply an answer once, on the same authenticated channel.
// The publisher never accepts a digest, a token, an issuer or a key reference.
import {randomBytes,timingSafeEqual,createHash} from 'node:crypto';
import {createServer} from 'node:http';

const ensure:(v:unknown)=>asserts v = v=>{if(!v)throw Error('release_denied');};
const digest=(raw:string)=>createHash('sha256').update(raw).digest();
export const publicationMethods=['current','restore','authorizeRelease','liveness'] as const;
export type PublicationMethod=typeof publicationMethods[number];
export type Ask=(method:PublicationMethod,head?:unknown)=>Promise<unknown>;
type Step={id:string;method:PublicationMethod;head?:unknown}|{result:unknown}|{error:true};

export function channel(work:(ask:Ask)=>Promise<unknown>,{now=Date.now,ttl=29_000}={}) {
  const pending=new Map<string,(answer:unknown)=>Promise<Step>>();
  return async function submit(input:unknown):Promise<Step> {
    const message=input as {begin?:unknown;id?:unknown;answer?:unknown}|null;
    if(message?.begin===true&&Object.keys(message).length===1){
      ensure(pending.size<6);
      const limit=now()+ttl;
      let provide!:(step:Step)=>void;
      const first=new Promise<Step>(r=>{provide=r;});
      const ask:Ask=async(method,head)=>{
        ensure(now()<limit&&publicationMethods.includes(method));
        const id=randomBytes(32).toString('base64url');
        const value=new Promise<unknown>((resolve,reject)=>{
          const timer=setTimeout(()=>{pending.delete(id);reject(Error('release_expired'));},limit-now());
          pending.set(id,answer=>{
            clearTimeout(timer);pending.delete(id);
            const next=new Promise<Step>(r=>{provide=r;});
            if(now()>=limit)reject(Error('release_expired'));else resolve(answer);
            return next;
          });
        });
        provide({id,method,...(head?{head}:{})});
        return await value;
      };
      void Promise.resolve().then(()=>work(ask)).then(
        result=>provide(now()<limit?{result}:{error:true}),()=>provide({error:true}));
      return await first;
    }
    ensure(message&&Object.keys(message).length===2&&Object.hasOwn(message,'answer')&&typeof message.id==='string');
    const next=pending.get(message.id);
    ensure(next);
    return await next(message.answer);
  };
}

export function publicationListener(handler:(input:unknown)=>Promise<unknown>,expectedHash:string) {
  ensure(/^[a-f0-9]{64}$/.test(expectedHash));
  const server=createServer({requestTimeout:10_000,maxHeaderSize:4096},async(req,res)=>{
    res.setHeader('cache-control','no-store');res.setHeader('content-type','application/json');
    try{
      ensure(req.method==='POST'&&req.url==='/v1/publish'&&req.headers['content-type']==='application/json');
      const header=req.headers['x-ap-authorization'];
      const auth=/^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(typeof header==='string'?header:'');
      ensure(auth&&timingSafeEqual(digest(auth[1]!),Buffer.from(expectedHash,'hex')));
      let size=0;const buffers:Buffer[]=[];
      for await(const b of req){size+=b.length;ensure(size<=24_000_000);buffers.push(b);}
      res.end(JSON.stringify(await handler(JSON.parse(Buffer.concat(buffers).toString('utf8')))));
    }catch{res.statusCode=403;res.end('{}');}
  });
  server.maxConnections=24;
  return server;
}
