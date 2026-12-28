// A return address issued by this Home (spec 470 §7.1). No session, public
// lookup, membership assertion, URL redirection, account creation or grant.
import { compactVerify, createLocalJWKSet, type JSONWebKeySet } from 'jose';

export const LOCATOR_TYPE = 'ap-home-locator+jws';
export const LOCATOR_LIFETIME = 24 * 3600;
export interface HomePin { home: string; estate: string; chainId: number }
export interface HomeLocator extends HomePin {
  agent: string;
  issued: number;
  expires: number;
}

export function validPin(pin: HomePin): boolean {
  try {
    const url = new URL(pin.home);
    return url.protocol === 'https:' && url.origin === pin.home && !!pin.estate &&
      Number.isSafeInteger(pin.chainId) && pin.chainId > 0;
  } catch { return false; }
}

export function isHomeAgent(value: unknown, chainId: number): value is string {
  return typeof value === 'string' && /^eip155:[1-9][0-9]*:0x(?!0{40}$)[a-f0-9]{40}$/.test(value) &&
    value.startsWith('eip155:' + chainId + ':');
}

/** Check against the Home the person independently chose and its own keys.
 * Never select a host or a key source from an imported document. */
export async function verifyHomeLocator(file: string, pin: HomePin, jwks: JSONWebKeySet, now: number): Promise<HomeLocator> {
  if (file.length > 4096 || !validPin(pin) || !Number.isSafeInteger(now)) throw Error('invalid_home_locator');
  const { payload, protectedHeader: h } = await compactVerify(file, createLocalJWKSet(jwks),
    { algorithms: ['ES256', 'EdDSA'] });
  const x: HomeLocator = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  if (h.typ !== LOCATOR_TYPE || !h.kid || Object.keys(h).sort().join() !== 'alg,kid,typ' ||
      Object.keys(x).sort().join() !== 'agent,chainId,estate,expires,home,issued' ||
      x.home !== pin.home || x.estate !== pin.estate || x.chainId !== pin.chainId ||
      !isHomeAgent(x.agent, pin.chainId) || !Number.isSafeInteger(x.issued) || !Number.isSafeInteger(x.expires) ||
      x.issued > now || x.expires !== x.issued + LOCATOR_LIFETIME || x.expires <= now) throw Error('invalid_home_locator');
  return x;
}
