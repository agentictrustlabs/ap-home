// Private escrow of the exact original creation plan and signed records.
// The store is a protected, create-only vault adapter, never browser KV.
import { openEnvelope, sealEnvelope, type SealedEnvelope } from '@agenticprimitives/vault';
import { accountDigest } from '@agenticprimitives/verifiable-credentials/account';
import type { Hex } from 'viem';
import type { PrivateAgentPorts } from './private-agent-gate.js';

export interface PrivateAgentStorage {
  readSealed(owner: string, resource: string): Promise<SealedEnvelope | null>;
  createOrRead(owner: string, resource: string, value: SealedEnvelope): Promise<SealedEnvelope>;
}
export type PrivateAgentKeys = Parameters<typeof sealEnvelope>[0]['wrapper'];
export function privateAgentVault(chain: number, store: PrivateAgentStorage, wrapper: PrivateAgentKeys): PrivateAgentPorts['vault'] {
  const location = (agent: Hex, id: Hex) => ({
    owner: 'eip155:' + chain + ':' + agent, resource: 'private-agent:' + id, classification: 'secret.high' as const,
  });
  async function unpack(agent: Hex, id: Hex, row: SealedEnvelope | null) {
    const { owner, resource, classification } = location(agent, id);
    if (!row || row.envelope.owner !== owner || row.envelope.resource !== resource ||
        row.envelope.classification !== classification) return null;
    return openEnvelope<object>({ ...row, wrapper });
  }
  return {
    async read(agent, id) {
      const { owner, resource } = location(agent, id);
      return unpack(agent, id, await store.readSealed(owner, resource));
    },
    async put(agent, id, data) {
      const scope = location(agent, id);
      const sealed = await sealEnvelope({ ...scope, data, wrapper });
      const actual = await unpack(agent, id, await store.createOrRead(scope.owner, scope.resource, sealed));
      return !!actual && accountDigest(actual) === accountDigest(data);
    },
  };
}
