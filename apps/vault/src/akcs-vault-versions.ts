import type { DekWrapper } from '@agenticprimitives/vault';

// A missing version cannot be reconstructed after rotation. Reject unusable
// metadata before it can replace the previous ciphertext. The AKCS transport
// converts recorded versions to numbers, so only exact integers round-trip.
function requireVersion(key: { keyId: string; keyVersion: string; encryptedDataKey: Uint8Array }): void {
  if (typeof key.keyId !== 'string' || !key.keyId || key.keyId.trim() !== key.keyId || /[\r\n]/.test(key.keyId)
      || key.keyId === 'undefined' || key.keyId === 'null' || !key.encryptedDataKey.byteLength
      || typeof key.keyVersion !== 'string' || !/^[1-9][0-9]*$/.test(key.keyVersion)
      || !Number.isSafeInteger(Number(key.keyVersion))) {
    throw new Error('Unusable AKCS envelope key reference');
  }
}

export function versionedAkcsWrapper(owner: string, provider: DekWrapper): DekWrapper {
  function requireOwner(context: Record<string, string>) {
    if (context.owner !== owner.toLowerCase()) throw new Error('AKCS vault owner mismatch');
  }
  return {
    async generateSessionDataKey(input) {
      requireOwner(input.aadContext);
      const result = await provider.generateSessionDataKey(input);
      requireVersion(result);
      return result;
    },
    async decryptSessionDataKey(input) {
      requireOwner(input.aadContext);
      requireVersion(input);
      return provider.decryptSessionDataKey(input);
    },
  };
}
