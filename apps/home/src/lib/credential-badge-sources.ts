// The Library half of a holder's badges: the W3C credentials the wallet reader lists (each signature-checked there),
// with each document read so the badge can say who issued it and what it states. One mechanism, no fallback: a read
// that fails fails the Library source, and the page says so beside the vault's badges.
import type { Address, Hex } from 'viem';
import { listHolderCredentialReferences, readHolderPackage } from './myorgwallet-record';

export function libraryBadgeReader(token: string, person: Address, org?: Address) {
  return async () => {
    const refs = await listHolderCredentialReferences(token, person, org);
    return Promise.all(refs.map(async (ref) => {
      const pkg = await readHolderPackage(token, person, ref.hash as Hex, org);
      return { hash: ref.hash, type: ref.type, ...('platform' in ref && ref.platform ? { platform: ref.platform } : {}), document: pkg.document };
    }));
  };
}
