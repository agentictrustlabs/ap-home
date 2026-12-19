// ARCH-H5. Only the digest of the decision input enters the audit event.
// A thrown storage error may contain sensitive backend details.
import { buildEvent } from '@agenticprimitives/audit';
import type { DekWrapper } from '@agenticprimitives/vault';
import { keccak256, stringToHex } from 'viem';
import { withPosture } from './audit-posture.js';
import { createD1AuditSink } from './db.js';
import { cachingDekWrapper } from './dek-cache.js';

export class VaultAuditUnavailable extends Error {
  constructor() { super('Required vault audit unavailable'); }
}

export async function requireVaultDecision(
  db: D1Database,
  action: 'vault.read.authorized' | 'vault.oauth.mint',
  fields: readonly string[],
): Promise<void> {
  try {
    const digest = keccak256(stringToHex(JSON.stringify([action, ...fields])));
    const ack = await withPosture(createD1AuditSink(db)).write(buildEvent({
      action, outcome: 'success', actor: { type: 'service', id: 'vault' }, digest,
    }));
    if (ack?.stored === true) return;
  } catch { /* Fail closed even when the store returns no acknowledgement. */ }
  throw new VaultAuditUnavailable();
}

/** Gate above the DEK cache. A previously opened record still requires a new decision. */
export function auditedDekWrapper(db: D1Database, provider: DekWrapper): DekWrapper {
  const inner = cachingDekWrapper(provider);
  return {
    generateSessionDataKey: input => inner.generateSessionDataKey(input),
    async decryptSessionDataKey(input) {
      const { owner, resource, classification } = input.aadContext;
      if (!owner || !resource || !classification) throw new Error('Incomplete vault object identity');
      await requireVaultDecision(db, 'vault.read.authorized', [owner, resource, classification, input.keyId, input.keyVersion]);
      return inner.decryptSessionDataKey(input);
    },
  };
}
