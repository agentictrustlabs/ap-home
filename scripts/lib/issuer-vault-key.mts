// THE ISSUER AGENT'S VAULT KEY BINDING, the storage half of the build's `issuer-vault-key` step (spec 278; Ring 0
// rule: a service agent is born with storage).
//
// The issuer host runs inside the vault Worker and keeps the issuer's own records under the issuer agent as owner:
// status histories, the publication journal and its intake, deliveries, the issuance receipts. Every one of those
// operations passes the vault's per-record gate (`authorizePersonVaultOp`), which refuses an owner with no key
// binding. A person gets hers at activation in the Home. The issuer agent is a service: nobody signs in as it, so the
// build gives it the binding, signed by its custodian through the key service like its facets and its standing wire.
//
// THE SCOPE IS THE HOST'S OWN RECORDS AND NOTHING ELSE. Three record families, read and write, classification
// `internal` (what the gate asks for). Not `vault:*`, no profile, no personal data: the issuer keeps none.
//
// The ceremony is the vault's own (apps/vault/src/index.ts `/custody/vault-key/*`): read `is-bound`, read
// `server-info`, prove control and provision the agent's envelope key, sign the authorization, bind. It reads first:
// a current binding that covers the three families is left alone.
import { buildCaveat, buildVaultKeyUseCaveat, encodeTimestampTerms, hashDelegation, ROOT_AUTHORITY, type Delegation } from '@agenticprimitives/delegation';
import { keccak256, toBytes, type Address, type Hex } from 'viem';

/** The record families the issuer host reads and writes under the issuer agent (apps/vault/src/credential-status-store.ts
 *  `STATUS_RECORD_PREFIX`, `PUBLICATION_RECORD_PREFIX`, `issuerStatusResources().issued`). */
export const ISSUER_VAULT_RESOURCES = ['vault:credential.status:*', 'vault:credential.publication:*', 'vault:credential.issued:*'] as const;
export const ISSUER_VAULT_OPS = ['read', 'write'] as const;
/** What `authorizePersonVaultOp` asks for on the issuer's records. */
export const ISSUER_VAULT_CEILING = 'internal';
/** The term the custodian signs, as the Home signs a person's. The step binds again once it has ended. */
export const ISSUER_VAULT_KEY_DAYS = 90;

const ADDRESS = /^0x(?!0{40}$)[0-9a-fA-F]{40}$/;

/** Whether the scope a live binding carries covers every family the host needs (a wider pattern covers a narrower). */
export function issuerVaultCovered(allowed: readonly string[]): boolean {
  const covers = (want: string) => allowed.some((a) => a === want || (a.length > 1 && a.endsWith('*') && want.startsWith(a.slice(0, -1))));
  return ISSUER_VAULT_RESOURCES.every(covers);
}

/** What is left to do from the vault's own answer to `is-bound`. */
export function issuerVaultKeyWork(seen: { bound?: boolean; stale?: boolean; allowedResources?: readonly string[] }): { act: 'none' | 'bind'; why: string } {
  if (seen.bound === true && issuerVaultCovered(seen.allowedResources ?? [])) return { act: 'none', why: 'the issuer agent\'s vault key is bound and covers its status, publication and issuance records' };
  if (seen.bound === true) return { act: 'bind', why: `the issuer agent's binding covers ${JSON.stringify(seen.allowedResources ?? [])}, not its three record families: it is bound again` };
  return { act: 'bind', why: seen.stale ? 'the issuer agent\'s binding no longer verifies on the chain: it is bound again' : 'the issuer agent has no vault key binding' };
}

export interface IssuerVaultAuthorizationInput {
  issuer: Address;
  /** The vault's own key address (`server-info.serverKey`): the delegate. */
  serverKey: Address;
  vaultId: string;
  kmsKeyRef: string;
  chainId: number;
  delegationManager: Address;
  timestampEnforcer: Address;
  nowSeconds: number;
  salt: bigint;
}

/** The unsigned authorization, the digest the custodian signs and the body `bind` takes beside it. Pure. */
export function buildIssuerVaultAuthorization(i: IssuerVaultAuthorizationInput): { delegation: Delegation; digest: Hex; expiresAt: string; body: Record<string, unknown> } {
  for (const [name, v] of [['issuer', i.issuer], ['serverKey', i.serverKey], ['delegationManager', i.delegationManager], ['timestampEnforcer', i.timestampEnforcer]] as const)
    if (!ADDRESS.test(v)) throw new Error(`the vault key authorization needs a real ${name} address`);
  // A placeholder delegate (0x…01) delegates to nobody (spec 445).
  if (/^0x0{39}[0-9a-f]$/i.test(i.serverKey)) throw new Error('the vault names no real key of its own (VAULT_KEY_SERVER_DELEGATE)');
  if (!i.vaultId || !i.kmsKeyRef) throw new Error('the vault key authorization needs the vault id and the key reference');
  if (i.kmsKeyRef.startsWith('local-kek:')) throw new Error('the vault offered a key derived inside its own Worker: the issuer host refuses one, so no binding is made');
  const validUntil = i.nowSeconds + ISSUER_VAULT_KEY_DAYS * 86_400;
  const use = buildVaultKeyUseCaveat({ vaultId: i.vaultId, kmsKeyRef: i.kmsKeyRef, resources: [...ISSUER_VAULT_RESOURCES], classificationCeiling: ISSUER_VAULT_CEILING, ops: [...ISSUER_VAULT_OPS], noSubdelegation: true });
  // The term is signed: the vault holds the binding to the validUntil the custodian signed.
  const term = buildCaveat(i.timestampEnforcer, encodeTimestampTerms(0, validUntil));
  const delegation: Delegation = { delegator: i.issuer.toLowerCase() as Address, delegate: i.serverKey, authority: ROOT_AUTHORITY, caveats: [use, term], salt: i.salt, signature: '0x' };
  const digest = hashDelegation(delegation, i.chainId, i.delegationManager);
  const expiresAt = new Date(validUntil * 1000).toISOString();
  return { delegation, digest, expiresAt,
    body: { owner: delegation.delegator, vaultId: i.vaultId, kmsKeyRef: i.kmsKeyRef, allowedResources: [...ISSUER_VAULT_RESOURCES], classificationCeiling: ISSUER_VAULT_CEILING, ops: [...ISSUER_VAULT_OPS], expiresAt } };
}

/** The challenge `provision` verifies (apps/vault/src/principal-proof.ts `provisionChallengeHash`). */
export const provisionChallenge = (owner: string, issuedAt: number): Hex => keccak256(toBytes(['demo-mcp:vault-key-provision:v1', owner.toLowerCase(), String(issuedAt)].join('\n')));

export interface IssuerVaultKeyInput {
  /** The estate's vault Worker, its public origin. */
  vaultUrl: string;
  issuer: Address;
  chainId: number;
  delegationManager: Address;
  timestampEnforcer: Address;
  /** The issuer agent's custodian: an EIP-191 signature over a 32-byte digest, through the key service. Absent: read only. */
  sign?: (digest: Hex) => Promise<Hex>;
  /** false: read and say. true: bind when it is not bound, then read again and require it. */
  run: boolean;
  fetch?: typeof fetch;
  now?: () => number;
  salt?: () => bigint;
  log?: (line: string) => void;
}

const randomSalt = () => { let s = 0n; for (const b of crypto.getRandomValues(new Uint8Array(16))) s = (s << 8n) | BigInt(b); return s; };

export async function issuerVaultKey(input: IssuerVaultKeyInput): Promise<{ bound: boolean; sent: boolean; expiresAt?: string; why: string }> {
  const log = input.log ?? ((l: string) => console.log(l));
  const f = input.fetch ?? fetch;
  const base = input.vaultUrl.replace(/\/$/, '');
  if (!base.startsWith('https://')) throw new Error('the vault is reached over HTTPS');
  const issuer = input.issuer.toLowerCase() as Address;
  const json = async (r: Response, what: string) => { const b = await r.json().catch(() => null) as Record<string, unknown> | null; if (!b) throw new Error(`the vault's ${what} answered ${r.status} with no JSON`); return b; };
  const read = async () => await json(await f(`${base}/custody/vault-key/is-bound?owner=${issuer}`), 'is-bound') as { bound?: boolean; stale?: boolean; allowedResources?: string[] };
  const work = issuerVaultKeyWork(await read());
  log(work.why);
  if (work.act === 'none') return { bound: true, sent: false, why: work.why };
  if (!input.run) return { bound: false, sent: false, why: work.why };
  if (!input.sign) throw new Error('issuerVaultKey: a run needs the issuer agent\'s custodian');
  const info = await json(await f(`${base}/custody/vault-key/server-info?owner=${issuer}`), 'server-info') as { serverId?: string; serverKey?: string; error?: string };
  if (!info.serverId || !info.serverKey) throw new Error(`the vault does not name its own key: ${info.error ?? 'server-info carried no serverKey'}`);
  // 1. The agent's envelope key, made by the vault under its own key-service caller once the custodian proves control.
  const issuedAt = Math.floor((input.now ?? Date.now)() / 1000);
  const provisioned = await f(`${base}/custody/vault-key/provision`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ owner: issuer, issuedAt, proof: await input.sign(provisionChallenge(issuer, issuedAt)) }) });
  if (provisioned.status === 404) throw new Error('this vault does not provision keys on request (DEMO_VAULT_PROVISION_ENABLED is not `true`): the operator provisions the issuer agent\'s key, then this step binds it');
  const prov = await json(provisioned, 'provision') as { ok?: boolean; kmsKeyRef?: string; error?: string; error_description?: string };
  if (prov.ok !== true || !prov.kmsKeyRef) throw new Error(`the vault did not provision the issuer agent's key: ${prov.error_description ?? prov.error ?? provisioned.status}`);
  // 2. The authorization, signed by the custodian, and the bind. The vault checks the signature on the chain.
  const built = buildIssuerVaultAuthorization({ issuer, serverKey: info.serverKey as Address, vaultId: info.serverId, kmsKeyRef: prov.kmsKeyRef, chainId: input.chainId,
    delegationManager: input.delegationManager, timestampEnforcer: input.timestampEnforcer, nowSeconds: issuedAt, salt: (input.salt ?? randomSalt)() });
  const signature = await input.sign(built.digest);
  const bound = await json(await f(`${base}/custody/vault-key/bind`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...built.body, authorization: { ...built.delegation, signature, salt: built.delegation.salt.toString() } }) }), 'bind') as { ok?: boolean; reason?: string; error?: string };
  if (bound.ok !== true) throw new Error(`the vault refused the issuer agent's binding: ${bound.reason ?? bound.error ?? 'no reason given'}`);
  // 3. Read again: the step is done only when the vault itself says the binding is current and covers the records.
  const after = issuerVaultKeyWork(await read());
  if (after.act !== 'none') throw new Error(`the vault accepted the binding but does not show it: ${after.why}`);
  log(`the issuer agent's vault key is bound until ${built.expiresAt}`);
  return { bound: true, sent: true, expiresAt: built.expiresAt, why: after.why };
}
