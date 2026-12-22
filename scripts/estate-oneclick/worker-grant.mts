// The estate's deployment job has no VM session. Its only AKCS inputs are
// scoped worker tokens and the references the operator approved for this request.
import { createHash, createPublicKey, verify } from 'node:crypto';
import type { TownProfile } from './town.mts';

type Request = { id: string; requestId: string };
type Reviewed = { grant?: string; sha256?: string; issuerSpki?: string };
const refuse = (): never => { throw new Error('Missing or invalid operator grant for this estate request'); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function approvedWorkers(request: Request, town: TownProfile, record: Reviewed, now = Math.floor(Date.now() / 1000)) {
  try {
    const { grant, sha256, issuerSpki } = record;
    if (!grant || grant.length > 32768 || !issuerSpki || !sha256 ||
        createHash('sha256').update(grant).digest('hex') !== sha256) return refuse();
    const key = createPublicKey({ key: Buffer.from(issuerSpki, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') return refuse();
    const input = JSON.parse(grant);
    const homeRequested = 'homeKeyId' in input || 'homeToken' in input;
    const expected = homeRequested ? 'chainId,estate,homeKeyId,homeToken,interactionsKeyId,relayKeyId,requestId,runtimeToken,town,vaultToken'
      : 'chainId,estate,interactionsKeyId,relayKeyId,requestId,runtimeToken,town,vaultToken';
    if (input.estate !== request.id || input.requestId !== request.requestId || input.town !== town.town ||
        !Number.isSafeInteger(input.chainId) || input.chainId !== town.chain.id ||
        Object.keys(input).sort().join() !== expected) return refuse();
    const { relayKeyId, interactionsKeyId, vaultToken, runtimeToken } = input;
    if (![relayKeyId, interactionsKeyId].every(v => typeof v === 'string' && uuid.test(v) && !/^0{8}(-0+)+$/.test(v))
        || relayKeyId.toLowerCase() === interactionsKeyId.toLowerCase()) return refuse();
    function checked(token: unknown, role: string): string {
      if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return refuse();
      const [head, payload, sig] = token.split('.') as [string, string, string];
      const bytes = Buffer.from(sig, 'base64url');
      if (bytes.toString('base64url') !== sig || !verify(null, Buffer.from(head + '.' + payload), key, bytes)) return refuse();
      const header = JSON.parse(Buffer.from(head, 'base64url').toString());
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      const { iat, exp, nbf, jti } = claims;
      if (header.alg !== 'EdDSA' || header.kid !== town.kms.kid || header.crit !== undefined ||
          claims.iss !== town.kms.issuer || claims.aud !== town.kms.audience ||
          claims.sub !== request.id + '-' + role || typeof jti !== 'string' || !jti.trim() ||
          ![iat, exp, nbf].every(Number.isSafeInteger) || iat > now || nbf > now ||
          exp - iat > 7 * 86400 || exp - now < 7200) return refuse();
      return jti;
    }
    const callers = [checked(vaultToken, 'vault'), checked(runtimeToken, 'runtime')];
    let home: { keyId: string; token: string } | undefined;
    if (homeRequested) {
      const { homeKeyId, homeToken } = input;
      if (typeof homeKeyId !== 'string' || !uuid.test(homeKeyId) || /^0{8}(-0+)+$/.test(homeKeyId) ||
          [interactionsKeyId, relayKeyId].some(id => id.toLowerCase() === homeKeyId.toLowerCase())) return refuse();
      callers.push(checked(homeToken, 'home'));
      home = { keyId: homeKeyId, token: homeToken };
    }
    if (new Set(callers).size !== callers.length) return refuse();
    return { ...(home ? { home } : {}), ids: { relay: relayKeyId as string, interactions: interactionsKeyId as string },
      vaultToken: vaultToken as string, runtimeToken: runtimeToken as string };
  } catch {
    // Never surface a parser exception containing a credential.
    return refuse();
  }
}
