// Shared boundary for the local Home generator and its persona provisioning script.
// No network calls here. Provisioning also checks the RPC's actual chain before signing.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function localOrigin(name: string, value: string): string {
  // Restrict the raw spelling too. Never allow credentials, paths, fragments or dotenv line breaks.
  if (!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/i.test(value)) {
    throw new Error(`${name} must be a loopback HTTP(S) origin for local development`);
  }
  return new URL(value).origin;
}

export function localAnvil(root: string) {
  const env = process.env;
  if ((env.DEPLOY_NETWORK ?? 'anvil') !== 'anvil' || env.NODE_ENV === 'production' ||
      (env.ESTATE_STAGE && env.ESTATE_STAGE !== 'development')) {
    throw new Error('Local development only. Use DEPLOY_NETWORK=anvil on a development estate.');
  }
  for (const key of ['CHAIN_ID', 'NEXT_PUBLIC_CHAIN_ID']) {
    if (env[key] !== undefined && env[key] !== '31337') throw new Error(`${key} must be 31337 for Anvil`);
  }
  for (const key of ['RPC_URL', 'NEXT_PUBLIC_RPC_URL']) {
    if (env[key] !== undefined) localOrigin(key, env[key]);
  }
  const rpc = localOrigin('LOCAL_RPC_URL', env.LOCAL_RPC_URL ?? `http://127.0.0.1:${env.ANVIL_PORT ?? '8545'}`);
  const vault = localOrigin('DEMO_MCP_URL', env.DEMO_MCP_URL ?? 'http://127.0.0.1:8788');
  const path = env.ANVIL_DEPLOYMENTS_PATH
    ? resolve(env.ANVIL_DEPLOYMENTS_PATH)
    : join(root, 'packages/contracts/deployments-anvil.json');
  if (!existsSync(path)) throw new Error('Set ANVIL_DEPLOYMENTS_PATH to the deployments-anvil.json from your local Forge deployment.');
  const deployments = JSON.parse(readFileSync(path, 'utf8'));
  if (deployments?.chainId !== 31337) throw new Error('The local Anvil manifest must declare chainId 31337.');
  if (![4, 5].includes(deployments.contractsGeneration)) throw new Error('Expected numeric contractsGeneration 4 or 5 for Anvil');
  if (env.CONTRACTS_GENERATION !== undefined && env.CONTRACTS_GENERATION !== String(deployments.contractsGeneration)) {
    throw new Error('CONTRACTS_GENERATION differs from the local manifest');
  }
  const authority = ['agentAccountFactory', 'agentAccountImplementation', 'delegationManager', 'universalSignatureValidator'];
  for (const key of [...authority, 'entryPoint', 'timestampEnforcer',
    'allowedTargetsEnforcer', 'allowedMethodsEnforcer', 'valueEnforcer']) {
    if (typeof deployments[key] !== 'string' || !/^0x(?!0{40}$)[0-9a-f]{40}$/i.test(deployments[key])) {
      throw new Error(`Missing or invalid Anvil contract address for ${key}`);
    }
  }
  // Spec 311. The installed contracts pin predates the standalone epoch helper.
  const inputs = [deployments.chainId, ...authority.map((key) => deployments[key].toLowerCase())];
  const epoch = 'ep_' + createHash('sha256').update(inputs.join('|')).digest('hex').slice(0, 16);
  if (deployments.deploymentEpoch !== undefined && deployments.deploymentEpoch !== epoch) {
    throw new Error('Anvil deploymentEpoch differs from its authority addresses');
  }
  deployments.deploymentEpoch = epoch;
  return { deployments, rpc, vault };
}
