// One private record in the owner's interaction vault. Only the owner's
// InteractionsDO may serialize updates and their prior revision checks.
import { PERSONAL_NETWORK_RECORD } from '@ap-home/shared';
import { emptyState, type State, type Vault } from 'ap-network';

export const STATE_OP = 'internal.network.state';
export type NetworkSnapshot = { revision: number; state: State };
export type NetworkRequest = { op: 'load' } | { op: 'commit'; expected: number; state: State };
export type NetworkResult = { ok: true; snapshot: NetworkSnapshot } | { ok: true; conflict: boolean };

export async function networkState(
  owner: string,
  request: Record<string, unknown>,
  read: (key: string) => Promise<unknown>,
  write: (key: string, data: NetworkSnapshot) => Promise<void>,
): Promise<NetworkResult> {
  const valid = (s: unknown): s is State =>
    !!s && typeof s === 'object' && !Array.isArray(s) && (s as State).owner === owner;
  if (request.op !== 'load' && request.op !== 'commit') throw Error('Unknown network operation');
  const previous = await read(PERSONAL_NETWORK_RECORD);
  const current = previous === null ? { revision: 0, state: emptyState(owner) } : (previous as NetworkSnapshot);
  if (!valid(current?.state) || !Number.isSafeInteger(current.revision) || current.revision < 0)
    throw Error('Network record unavailable');
  if (request.op === 'load') return { ok: true, snapshot: current };
  if (!valid(request.state) || !Number.isSafeInteger(request.expected) || !Number.isSafeInteger(current.revision + 1))
    throw Error('Invalid network update');
  if (current.revision !== request.expected) return { ok: true, conflict: true };
  await write(PERSONAL_NETWORK_RECORD, { revision: current.revision + 1, state: request.state });
  return { ok: true, conflict: false };
}

export class NetworkConflict extends Error {}
export class NetworkApprovalRequired extends Error {
  constructor(readonly owner: string) {
    super('network_storage_approval_required');
  }
}

/** Never await peer traffic inside the owner's serial writer. The runtime's
 * callback is synchronous and side-effect free. Reread on a concurrent edit. */
export function networkVault(owner: string, call: (r: NetworkRequest) => Promise<NetworkResult>): Vault {
  async function current() {
    const result = await call({ op: 'load' });
    if (
      !result.ok ||
      !('snapshot' in result) ||
      result.snapshot?.state?.owner !== owner ||
      !Number.isSafeInteger(result.snapshot.revision) ||
      result.snapshot.revision < 0
    )
      throw Error('Network unavailable');
    return result.snapshot;
  }
  return {
    read: async () => structuredClone((await current()).state),
    async update<T>(fn: (state: State) => T) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const { revision, state } = await current();
        const next = structuredClone(state);
        const value = fn(next);
        if (next.owner !== owner || value instanceof Promise) throw Error('Invalid network update');
        const result = await call({ op: 'commit', expected: revision, state: next });
        if (!result.ok || !('conflict' in result) || typeof result.conflict !== 'boolean')
          throw Error('Network unavailable');
        if (!result.conflict) return value;
      }
      throw new NetworkConflict();
    },
  };
}
