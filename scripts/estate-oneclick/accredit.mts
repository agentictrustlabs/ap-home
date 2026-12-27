// Specs 461 §8 and 462 §4. A build reads the outcome of a town's registry-triggered
// ceremony. Neither this job nor the site's callback can grant or expand authority.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { jcsCanonicalize } from '@agenticprimitives/verifiable-credentials';

type Context = {
  part: string; town: string; chainId: number; epoch?: string; registry: unknown;
  estate: string; agent?: string; requestId: string;
};
type Options = { pins?: string; dry?: boolean; send?: typeof fetch; now?: () => number };
const id = /^[a-z][a-z0-9-]{1,30}$/;
const address = /^0x(?!0{40}$)[0-9a-f]{40}$/;
const hex32 = /^0x(?!0{64}$)[0-9a-f]{64}$/;
const digest = (x: unknown) => '0x' + createHash('sha256').update(jcsCanonicalize(x)).digest('hex');
const exact = (x: unknown, fields: string) => x && typeof x === 'object' && !Array.isArray(x)
  && Object.keys(x).sort().join(' ') === fields.split(' ').sort().join(' ');
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Accreditation refused. Check the town deployment, policy, receipt signer and finality.');
}
const waiting = (detail: string) => ({ state: 'waiting' as const, detail });
export async function accreditation(ctx: Context, opts: Options) {
  check(ctx.part === 'all' || ctx.part === 'finish');
  const { town, chainId, epoch, estate, requestId } = ctx;
  check(id.test(town) && id.test(estate) && town !== estate && /^req_[A-Za-z0-9]{6,40}$/.test(requestId));
  if (opts.dry) return waiting('Preview only. The town must confirm the estate and its accreditation.');
  let pins;
  try { pins = JSON.parse(opts.pins || '{}'); } catch { throw Error('Invalid town accreditation pins'); }
  check(pins && typeof pins === 'object' && !Array.isArray(pins));
  if (!Object.hasOwn(pins, town)) return waiting('Town accreditation is unconfigured. Ask the town operator for its scoped delegation and TOWN_ACCREDITATION_PINS, then build again.');
  const p = pins[town];
  const registry = String(ctx.registry).toLowerCase(), agent = String(ctx.agent).toLowerCase();
  check(address.test(agent) && address.test(registry) && Number.isSafeInteger(chainId) && chainId > 0
    && typeof epoch === 'string' && /^ep_[0-9a-f]{16}$/.test(epoch)
    && exact(p,'chainId epoch registry policy endpoint key') && p.chainId === chainId && p.epoch === epoch
    && registry === p.registry && typeof p.policy === 'string' && hex32.test(p.policy)
    && exact(p.key,'kty crv x y') && p.key.kty === 'EC' && p.key.crv === 'P-256'
    && [p.key.x,p.key.y].every(s => typeof s === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(s)));
  const key = createPublicKey({key:p.key,format:'jwk'});
  check(typeof p.endpoint === 'string' && /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}\/v1\/estate-accreditation$/.test(p.endpoint));
  const url = new URL(p.endpoint);
  check(url.href === p.endpoint);
  const target = { town, chainId, registry, estate, agent, requestId, policy:p.policy };
  const operation = digest({type:'ap.estate-accreditation.v1',epoch,...target});
  const nonce = randomBytes(32).toString('hex');
  const now = opts.now ?? (() => Math.floor(Date.now()/1000));
  const start = now();
  const response = await (opts.send ?? fetch)(url, {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(20_000),
    headers:{'content-type':'application/json'}, body:JSON.stringify({
      type:'ap.estate-accreditation.read.v1',nonce,epoch,target:{...target,operation},
    }),
  });
  check(response.status === 200 && response.headers.get('content-type')?.split(';')[0] === 'application/json' && response.body);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      check(size <= 4096);
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  let envelope;
  try { envelope = JSON.parse(Buffer.concat(chunks).toString()); } catch { throw Error('Malformed town accreditation receipt'); }
  check(exact(envelope,'body signature') && typeof envelope.signature === 'string' && /^[a-zA-Z0-9_-]{86}$/.test(envelope.signature));
  const {body,signature} = envelope;
  check(verify('sha256',Buffer.from(jcsCanonicalize(body)),{key,dsaEncoding:'ieee-p1363'},Buffer.from(signature,'base64url')));
  const end = now();
  check(body?.type === 'ap.estate-accreditation.receipt.v1' && body.operation === operation && body.nonce === nonce
    && Number.isSafeInteger(body.observed) && start <= body.observed && body.observed <= end
    && Number.isSafeInteger(body.freshUntil) && end < body.freshUntil && body.freshUntil - body.observed <= 300);
  const base = 'type operation nonce state observed freshUntil';
  if (body.state === 'pending' && exact(body,base)) return waiting('Town accreditation awaits delegation or finality. Check the town operator and build again.');
  check(exact(body,base+' uid evidence') && body.state === 'active' && typeof body.uid === 'string'
    && hex32.test(body.uid) && typeof body.evidence === 'string' && hex32.test(body.evidence));
  return { state:'done' as const, detail:'Town baseline accreditation '+body.uid };
}
