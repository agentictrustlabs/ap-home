import { createHash } from 'node:crypto';

export interface ProtocolPin {
  sourceUri?: string;
  sourceDigest?: string;
  securityBcp?: string[];
}

const rfcReference = /^https:\/\/www\.rfc-editor\.org\/rfc\/rfc[1-9][0-9]*$/;

export function completePin(pin?: ProtocolPin): pin is Required<ProtocolPin> {
  if (typeof pin?.sourceUri !== 'string' || !URL.canParse(pin.sourceUri) || new URL(pin.sourceUri).protocol !== 'https:') return false;
  if (typeof pin.sourceDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(pin.sourceDigest)) return false;
  const references = pin.securityBcp;
  return Array.isArray(references) && references.length > 0 &&
    references.every(ref => typeof ref === 'string' && rfcReference.test(ref)) && new Set(references).size === references.length;
}

export function matchesReviewedPin(actual?: ProtocolPin, reviewed?: ProtocolPin): boolean {
  if (!completePin(actual) || !completePin(reviewed)) return false;
  const refs = new Set(actual.securityBcp);
  return actual.sourceUri === reviewed.sourceUri && actual.sourceDigest === reviewed.sourceDigest &&
    refs.size === reviewed.securityBcp.length && reviewed.securityBcp.every(ref => refs.has(ref));
}

export async function observeProtocolSource(uri: string) {
  const response = await fetch(uri, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (response.status !== 200) throw new Error('Standards source returned ' + response.status + ' for ' + uri);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error('Empty standards source at ' + uri);
  return { uri, bytes: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
}
