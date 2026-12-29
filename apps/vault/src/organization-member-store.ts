// Spec 470 §7. Private issuer station only, under its own authenticated grant and required audit.
// The reserved publication family never appears in ordinary vault tools or catalog enumeration.
import { accountDigest, encodeAccountObject, newAccountAnchorSalt } from '@agenticprimitives/verifiable-credentials/account';
import { MIN_STATUS_LIST_ENTRIES } from '@agenticprimitives/verifiable-credentials';
import { PUBLICATION_RECORD_PREFIX } from './credential-status-store.js';
import { VAULT_RECORD_PREFIX, type DemoVault } from './vault.js';
import { VaultRevConflictError } from './db.js';

const digest = /^0x(?!0{64}$)[0-9a-f]{64}$/;
const keyPattern = /^(?:(?:allocation|signed):0x(?!0{64}$)[0-9a-f]{64}|batch:[1-9][0-9]{0,11})$/;
export function organizationMemberStore(input: {
  owner: string;
  agreementDigest: string;
  vault: Pick<DemoVault, 'readStored' | 'writeGuarded'>;
  allow(owner: string, resource: string, action: 'read' | 'create'): Promise<boolean>;
}) {
  const { owner, agreementDigest, vault, allow } = input;
  if (typeof owner !== 'string' || typeof agreementDigest !== 'string' || !/^0x(?!0{40}$)[0-9a-f]{40}$/.test(owner) || !digest.test(agreementDigest)) throw Error('Invalid membership station');
  const prefix = VAULT_RECORD_PREFIX + PUBLICATION_RECORD_PREFIX + 'organization:' + agreementDigest + ':';
  async function resource(key: string, action: 'read' | 'create') {
    if (typeof key !== 'string' || !keyPattern.test(key) || await allow(owner, prefix + key, action) !== true)
      throw Error('Membership station access refused');
    return prefix + key;
  }
  function snapshot(artifact: object) {
    if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) throw Error('Invalid membership artifact');
    const copy = JSON.parse(encodeAccountObject(artifact)) as object;
    if (!Object.keys(copy).length) throw Error('Empty membership artifact');
    return copy;
  }
  async function read(key: string) {
    const r = await vault.readStored(owner, await resource(key, 'read'));
    if (r === null) return null;
    if (!r || r.deleted !== false || r.rev !== 0) throw Error('Invalid membership revision');
    const item = r.data as { key: string; agreementDigest: string; artifact: object; digest: string };
    if (item?.key !== key || item.agreementDigest !== agreementDigest || !item.artifact ||
        item.digest !== accountDigest(snapshot(item.artifact))) throw Error('Invalid membership station record');
    return item.artifact;
  }
  async function createOrRead(key: string, artifact: object) {
    const path = await resource(key, 'create');
    const hash = accountDigest(artifact);
    try {
      await vault.writeGuarded(owner, path, { key, agreementDigest, artifact, digest: hash }, { expectRev: -1 });
      return null;
    } catch (e) {
      if (!(e instanceof VaultRevConflictError)) throw e;
      const stored = await read(key);
      if (!stored) throw Error('Missing membership station record');
      return stored;
    }
  }
  async function create(key: string, value: object) {
    if (typeof key !== 'string' || key.startsWith('allocation:')) throw Error('Reserved membership allocation');
    const artifact = snapshot(value);
    const stored = await createOrRead(key, artifact);
    if (stored && accountDigest(stored) !== accountDigest(artifact)) throw Error('Conflicting membership station record');
  }
  // Only the issuer station can compare a retried order with its original observation window.
  function createSignedOrRead(reservation: string, value: object) {
    return createOrRead('signed:' + reservation, snapshot(value));
  }
  // Two signers racing to create an allocation must converge on the first random salt.
  async function allocation(id: { reservation: string; bindingDigest: string; slots: { revocation: number; suspension: number } }) {
    const { reservation, bindingDigest } = id, slots = { ...id.slots };
    const valid = (n: number) => Number.isSafeInteger(n) && n >= 0 && n < MIN_STATUS_LIST_ENTRIES;
    if (typeof reservation !== 'string' || typeof bindingDigest !== 'string' ||
        Object.keys(slots).sort().join() !== 'revocation,suspension' ||
        !digest.test(reservation) || !digest.test(bindingDigest) || !valid(slots.revocation) || !valid(slots.suspension))
      throw Error('Invalid membership allocation');
    const key = 'allocation:' + reservation;
    let chosen = await read(key);
    if (!chosen) {
      const artifact = { salt: newAccountAnchorSalt(), slots, bindingDigest };
      const path = await resource(key, 'create');
      try {
        await vault.writeGuarded(owner, path, { key, agreementDigest, artifact, digest: accountDigest(artifact) }, { expectRev: -1 });
        return artifact;
      } catch (e) {
        if (!(e instanceof VaultRevConflictError)) throw e;
        chosen = await read(key);
      }
    }
    const item = chosen as { salt: `0x${string}`; slots: typeof slots; bindingDigest: string };
    if (!item || item.bindingDigest !== bindingDigest || typeof item.salt !== 'string' || !digest.test(item.salt) ||
        accountDigest(item.slots) !== accountDigest(slots)) throw Error('Conflicting membership allocation');
    return item;
  }
  return { read, create, createSignedOrRead, allocation };
}
