// Disposable publisher for Studio's two-issuer exercise. The private reader
// sees only public pins, a current finalized head and the three signed lists.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createFederatedTrust, type FederatedTrustOptions } from '../src/federated-trust.js';
import type { BadgeType } from '../src/federated-credentials.js';

async function signer(keyId: string) {
  const keys = await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'}, false, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey);
  return { pin:{keyId,publicKeyJwk:{kty,crv,x,y}}, async sign(bytes: Uint8Array) {
    return new Uint8Array(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},keys.privateKey,new Uint8Array(bytes)));
  } };
}
type Publication = FederatedTrustOptions['publication'];
type Batch = Awaited<ReturnType<Publication['read']>>;
export async function fixtureTrustOptions(f: any, coreRoot: string): Promise<FederatedTrustOptions> {
  const privacy = await import(pathToFileURL(resolve(coreRoot, 'packages/privacy-credentials/dist/index.js')).href);
  const { profiles, now } = f.config;
  const source = async (type: BadgeType) => {
    const p = profiles[type];
    const origin = new URL(p.revocationList).origin;
    const vault = type === 'EmailVerified' ? f.mail : f.names;
    const publisher = await signer('revision:' + type);
    const token = await signer('issuer-key:sd-jwt:' + type);
    const pin:Publication['pins'][BadgeType] = {
      ...publisher.pin, tokenList:origin+'/status/token',
      tokenFacet:{...token.pin, type:'IssuerKeyFacetV1', suite:'es256-sd-jwt', subjectAgent:p.account.split(':')[2],
        credentialTypes:[p.typeId], validFrom:new Date(f.state.time-60_000).toISOString()},
    };
    let last: { version: string; sequence: number; revisionDigest: string; batch: Batch } | undefined;
    async function current() {
      const issuedAt = Math.floor(now()/1000)-1, expiresAt = issuedAt+61;
      const version = JSON.stringify([vault.state.status, vault.rows.size, issuedAt]);
      if (last?.version !== version) {
        const sequence = (last?.sequence ?? 0)+1;
        const list = privacy.createTokenStatusList();
        const status = vault.state.status as 'valid'|'revoked'|'suspended';
        for (const [key, row] of vault.rows) {
          if (key.startsWith('credential.status:')) {
            const slot = row.slots.find((s: {list:string}) => s.list === 'token');
            privacy.setTokenStatus(list, slot.index, {valid:0,revoked:1,suspended:2}[status]);
          }
        }
        const lists = {
          revocation:await f.readers.fetchStatusList(p.revocationList),
          suspension:await f.readers.fetchStatusList(p.suspensionList),
          token:await privacy.buildStatusListToken({ list, uri:pin.tokenList, keyId:token.pin.keyId,
            issuedAt, expiresAt, sign:async (bytes:Uint8Array)=>Buffer.from(await token.sign(bytes)).toString('base64url') }),
        };
        const revision = await f.vc.issueStatusRevision({
          issuer:p.account, url:origin+'/status/revision', sequence, issuedAt, expiresAt,
          keyId:publisher.pin.keyId, signer:{alg:'ES256',sign:publisher.sign},
          lists:{ revocation:{url:p.revocationList,body:lists.revocation},
            suspension:{url:p.suspensionList,body:lists.suspension}, token:{url:pin.tokenList,body:lists.token} },
        });
        last = {version,sequence,revisionDigest:'sha256:'+createHash('sha256').update(revision).digest('hex'),
          batch:{ revision, lists, issuedAt, expiresAt }};
      }
      return {issuer:p.account, sequence:last.sequence, revisionDigest:last.revisionDigest,
        checkedAt:issuedAt+1, freshUntil:expiresAt};
    }
    async function read(sequence: number) {
      if (last?.sequence !== sequence) throw Error('no_current_publication');
      return structuredClone(last.batch);
    }
    return {pin,current,read};
  };
  const sources = { EmailVerified:await source('EmailVerified'), NameRegistered:await source('NameRegistered') };
  return {
    audience:f.request.audience, holderChainId:44, profiles, now, readers:f.readers,
    publication:{
      pins:{ EmailVerified:sources.EmailVerified.pin, NameRegistered:sources.NameRegistered.pin },
      current:type=>sources[type].current(), read:(type,sequence)=>sources[type].read(sequence),
      verifyStatusRevision:f.vc.verifyStatusRevision,
    },
  };
}
export async function fixtureTrust(f: any, coreRoot: string) {
  return createFederatedTrust(await fixtureTrustOptions(f, coreRoot));
}
