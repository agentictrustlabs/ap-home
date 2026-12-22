// D-P0-1. Recovery keeps the original factory-scoped account. Approval is
// private operator configuration, never an input from a sign-in request.
import { createPublicClient, http, numberToHex, parseAbi } from 'viem';
import type { Address } from '@agenticprimitives/types';
import { checkOidcBinding, validOidcSubject, type OidcBindingEnv } from './custody-oidc-continuity.js';

export interface RecoveryEnv extends Partial<OidcBindingEnv> {
  CONTRACTS_GENERATION?: string;
  RPC_URL?: string;
  OIDC_RECOVERY_APPROVALS?: string;
}
interface Approval {
  digest: string;
  account: Address;
  original: Address;
  replacement: Address;
  rotation: number;
  epoch: string;
}
interface Manifest {
  version: 1;
  chainId: number;
  factory: Address;
  generation: 4 | 5;
  sessionsAfter: number;
  entries: Approval[];
}
const fields = (v: unknown, keys: string[]) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const address = (v: unknown): v is Address => typeof v === 'string' && /^0x(?!0{40}$)[a-fA-F0-9]{40}$/.test(v);
const equal = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function required(ok: unknown): asserts ok {
  if (!ok) throw new Error('OIDC account continuity unavailable');
}

export function recoveryManifest(env: RecoveryEnv): Manifest | undefined {
  if (env.OIDC_RECOVERY_APPROVALS === undefined) return undefined;
  let file: Manifest;
  try { file = JSON.parse(env.OIDC_RECOVERY_APPROVALS); }
  catch { throw new Error('Invalid OIDC recovery configuration'); }
  required(fields(file, ['version', 'chainId', 'factory', 'generation', 'sessionsAfter', 'entries'])
    && file.version === 1 && Number.isSafeInteger(file.chainId) && file.chainId > 0
    && String(file.chainId) === env.CHAIN_ID && address(file.factory) && address(env.AGENT_ACCOUNT_FACTORY)
    && equal(file.factory, env.AGENT_ACCOUNT_FACTORY) && (file.generation === 4 || file.generation === 5)
    && String(file.generation) === env.CONTRACTS_GENERATION && Number.isSafeInteger(file.sessionsAfter)
    && file.sessionsAfter > 0 && file.sessionsAfter <= Math.floor(Date.now() / 1000)
    && Array.isArray(file.entries) && file.entries.length > 0);
  const seen = new Set<string>();
  for (const row of file.entries) {
    required(fields(row, ['digest', 'account', 'original', 'replacement', 'rotation', 'epoch'])
      && typeof row.digest === 'string' && /^[a-f0-9]{64}$/.test(row.digest)
      && Number.isSafeInteger(row.rotation) && row.rotation >= 0
      && typeof row.epoch === 'string' && /^[1-9]\d{0,19}$/.test(row.epoch) && BigInt(row.epoch) < (1n << 64n)
      && address(row.account) && address(row.original) && address(row.replacement));
    for (const value of [row.digest, row.account, row.original, row.replacement]) {
      required(!seen.has(value.toLowerCase()));
      seen.add(value.toLowerCase());
    }
  }
  return file;
}

export async function oidcSubjectKey(env: RecoveryEnv, iss: string, sub: string): Promise<string> {
  required(validOidcSubject(iss) && validOidcSubject(sub));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(iss + '\0' + sub));
  return 'oidc-sa:' + env.CHAIN_ID + ':' + String(env.AGENT_ACCOUNT_FACTORY ?? '').toLowerCase() + ':'
    + [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

const custody = parseAbi([
  'function isExternalCustodianOrPasskey(address) view returns (bool)',
  'function custodyEpoch() view returns (uint64)',
]);

// No positive cache. Read the account at one block. A failed read is never
// interpreted as an undeployed account, or as evidence a signer was removed.
async function requireControl(env: RecoveryEnv, account: Address, signer: Address, row?: Approval) {
  required(env.RPC_URL && !equal(account, signer));
  const rpc = createPublicClient({ transport: http(env.RPC_URL, { retryCount: 0 }), cacheTime: 0 });
  try {
    required(String(await rpc.getChainId()) === env.CHAIN_ID);
    const blockNumber = await rpc.getBlockNumber();
    const code = await rpc.request({ method: 'eth_getCode', params: [account, numberToHex(blockNumber)] });
    if (!row && code === '0x') return; // ordinary, pre-enrolled counterfactual account
    required(typeof code === 'string' && /^0x(?:[a-fA-F0-9]{2})+$/.test(code));
    const contract = { address: account, abi: custody, blockNumber };
    const holds = (credential: Address) => rpc.readContract({ ...contract, functionName: 'isExternalCustodianOrPasskey', args: [credential] });
    required(await holds(signer) === true);
    if (row) {
      required(await holds(row.original) === false);
      required(await rpc.readContract({ ...contract, functionName: 'custodyEpoch' }) === BigInt(row.epoch));
    }
  } catch { throw new Error('OIDC account control unavailable'); }
}

export class OidcBindingConflict extends Error {
  constructor() { super('Stored identity and derived account disagree. Stop and verify custody.'); }
}

export async function oidcAccount(env: RecoveryEnv & OidcBindingEnv, subject: { iss: string; sub: string }, rotation: number, signer: Address,
  predict: (custodian: Address) => Promise<Address>,
  purpose: 'resolve' | 'store' | 'session' | 'bootstrap' | 'ancillary',
  session?: { sessionSub: string; issuedAt: number },
): Promise<Address> {
  required(address(signer) && Number.isSafeInteger(rotation) && rotation >= 0);
  const manifest = recoveryManifest(env);
  const key = await oidcSubjectKey(env, subject.iss, subject.sub);
  const row = manifest?.entries.find(entry => entry.digest === key.slice(-64));
  if (purpose === 'session' || purpose === 'ancillary' || purpose === 'bootstrap') required(session);
  if (row) {
    required(equal(signer, row.replacement) && rotation === row.rotation && purpose !== 'bootstrap' && purpose !== 'ancillary');
    if (purpose === 'session') required(session && manifest && session.issuedAt > manifest.sessionsAfter);
  }
  const account = await predict(row?.original ?? signer);
  required(address(account));
  if (session) required(equal(session.sessionSub, 'eip155:' + env.CHAIN_ID + ':' + account));
  if (row) required(equal(account, row.account));
  else required(!manifest?.entries.some(x => equal(x.account, account) || equal(x.original, signer) || equal(x.replacement, signer)));
  if (manifest || env.ESTATE_STAGE === 'production') {
    // Never enter the development first-use path for a recovery configuration.
    const prior = await env.SUBJECT_SA_MAP?.get(key);
    required(prior != null && address(env.AGENT_ACCOUNT_FACTORY) && /^[1-9]\d*$/.test(env.CHAIN_ID)
      && Number.isSafeInteger(Number(env.CHAIN_ID)));
    if (!address(prior) || !equal(prior, account)) throw new OidcBindingConflict();
    await requireControl(env, account, signer, row);
  } else if (purpose === 'resolve' && await checkOidcBinding(env, key, account)) {
    throw new OidcBindingConflict();
  }
  return account;
}

// Generic Home and relying sessions predate the custody route. They still
// cannot cross a recovery cutover or survive revocation of the new custodian.
export async function recoveredSessionCurrent(env: RecoveryEnv, caip: string, issuedAt: number | undefined,
  principal?: { iss: string; sub: string }, rotation?: number): Promise<boolean> {
  try {
    const manifest = recoveryManifest(env);
    if (!manifest) return true;
    const row = manifest.entries.find(entry => equal(entry.account, caip.slice(-42)));
    const key = principal ? await oidcSubjectKey(env, principal.iss, principal.sub) : undefined;
    if (!row) return !key || !manifest.entries.some(x => x.digest === key.slice(-64));
    required(equal(caip, 'eip155:' + manifest.chainId + ':' + row.account)
      && typeof issuedAt === 'number' && Number.isSafeInteger(issuedAt) && issuedAt > manifest.sessionsAfter
      && issuedAt <= Math.floor(Date.now() / 1000) + 60);
    const expectedKey = 'oidc-sa:' + manifest.chainId + ':' + manifest.factory.toLowerCase() + ':' + row.digest;
    if (key) required(key === expectedKey && (rotation ?? 0) === row.rotation);
    const prior = await env.SUBJECT_SA_MAP?.get(expectedKey);
    required(address(prior) && equal(prior, row.account));
    await requireControl(env, row.account, row.replacement, row);
    return true;
  } catch { return false; }
}
