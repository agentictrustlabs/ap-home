// THE OWNER KEY THE KEY SERVICE HOLDS for an estate's own agents, as an account that signs their move to new contracts.
// The estate's record names its tenant and its runtime settings name the key. The runtime caller's token is minted with
// the operator's Azure sign-in, stays in this process and is never printed. No key is made or read.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { LocalAccount } from 'viem';
import { acceptExistingTenantLabel, azArgs, mintEstateToken, retryWhileBusy, type CvmRun } from '../estate-oneclick/kms.mts';
import { wranglerVars } from '../estate-shape.mts';
import { resolveTown } from '../estate-oneclick/town.mts';
import { estateVaultAccounts } from '../lib/vault-accounts.mts';

export async function vaultOwner(id: string): Promise<LocalAccount> {
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) throw new Error('VAULT_ESTATE is an estate id');
  const town = await resolveTown();
  const tenant = (JSON.parse(readFileSync(`estates/${id}.estate.json`, 'utf8')) as { kmsTenant?: string }).kmsTenant;
  const vars = wranglerVars('apps/agent-runtime/wrangler.toml', id);
  if (!tenant || !vars) throw new Error(`this checkout does not hold ${id}'s record and runtime settings`);
  acceptExistingTenantLabel(tenant);
  const run: CvmRun = retryWhileBusy((script: string) => execFileSync('az', azArgs(town.kms, script), { encoding: 'utf8' }), { log: (l) => console.log(l) });
  const { custodian } = await estateVaultAccounts(vars, mintEstateToken(run, town.kms, id, tenant, `${id}-runtime`));
  return custodian;
}
