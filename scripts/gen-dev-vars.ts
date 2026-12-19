/**
 * gen-dev-vars.ts
 *
 * Write local Anvil settings and development credentials for the Workers and Home.
 *   ANVIL_DEPLOYMENTS_PATH=/path/to/deployments-anvil.json pnpm exec tsx scripts/gen-dev-vars.ts
 *
 * Generated files:
 *   apps/agent-runtime/.dev.vars
 *   apps/vault/.dev.vars
 *   apps/edge/.dev.vars       (admission gateway: chain/contracts/origins + the dev gateway-assertion secret)
 *   apps/home/.env.local   (the local Home — broker key, chain, KV, custody bridge)
 *
 * All are gitignored — they hold dev-only secrets too.
 *
 * Local-Home knobs (defaults suit `wrangler dev` + `next dev` on one machine):
 *   HOME_ORIGIN       http://localhost:5373   the local demo-sso-next
 *   KV_REST_API_URL   http://127.0.0.1:8079   an Upstash-REST-compatible KV (redis + serverless-redis-http)
 *   KV_REST_API_TOKEN local-dev-token
 *   LOCAL_RPC_URL     http://127.0.0.1:8545
 */

import { chmodSync, lstatSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { localAnvil, localOrigin } from './lib/local-anvil.js';

const REPO_ROOT = join(import.meta.dirname ?? __dirname, '..');
const { deployments, rpc: LOCAL_RPC_URL, vault: MCP_URL } = localAnvil(REPO_ROOT);
const HOME_ORIGIN = localOrigin('HOME_ORIGIN', process.env.HOME_ORIGIN ?? 'http://localhost:5373');
const KV_URL = localOrigin('KV_REST_API_URL', process.env.KV_REST_API_URL ?? 'http://127.0.0.1:8079');
const A2A_URL = 'http://127.0.0.1:8787';
const EDGE_URL = 'http://127.0.0.1:8789';
const runtimeFile = join(REPO_ROOT, 'apps/agent-runtime/.dev.vars');
const vaultFile = join(REPO_ROOT, 'apps/vault/.dev.vars');
const edgeFile = join(REPO_ROOT, 'apps/edge/.dev.vars');
const homeEnvPath = join(REPO_ROOT, 'apps/home/.env.local');
for (const file of [runtimeFile, vaultFile, edgeFile, homeEnvPath]) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new Error(`Expected a regular development file at ${file}`);
  for (const [key, value] of Object.entries({ CHAIN_ID: '31337', NEXT_PUBLIC_CHAIN_ID: '31337', ESTATE_STAGE: 'development' })) {
    const previous = readDotEnvValue(file, key);
    if (previous && previous !== value) throw new Error(`Refusing to reuse ${file} for Anvil. Existing ${key} differs.`);
  }
}
/** Browser origins of the local apps that call the workers directly or via proxies. */
const LOCAL_ORIGINS = [
  'http://127.0.0.1:5173', 'http://localhost:5173', // demo-web
  'http://127.0.0.1:5273', 'http://localhost:5273', // demo-web-pro (calls the workers cross-origin)
  HOME_ORIGIN, HOME_ORIGIN.replace('localhost', '127.0.0.1'),
];

interface Deployments {
  chainId: number;
  entryPoint: string;
  delegationManager: string;
  agentAccountFactory: string;
  timestampEnforcer: string;
  allowedTargetsEnforcer: string;
  allowedMethodsEnforcer: string;
  valueEnforcer: string;
  smartAgentPaymaster?: string;
  universalSignatureValidator?: string;
  custodyPolicy?: string;
  quorumEnforcer?: string;
  approvedHashRegistry?: string;
  deployer?: string;
  // NS/RL/ID Phase 3 stack (live since 2026-05-23).
  ontologyTermRegistry?: string;
  shapeRegistry?: string;
  agentNameRegistry?: string;
  agentNameResolver?: string;
  agentNameUniversalResolver?: string;
  agentRelationship?: string;
  relationshipTypeRegistry?: string;
  agentProfileResolver?: string;
  permissionlessSubregistry?: string;
  paymentEnforcer?: string;
  agentAccountImplementation?: string;
  deploymentEpoch?: string;
}

const d = deployments as Deployments;
const chainVars = { CHAIN_ID: String(d.chainId), RPC_URL: LOCAL_RPC_URL };

// Spec 311 — same derivation as packages/contracts/scripts/build-deployments.mjs, so a locally
// injected table carries an epoch exactly like the published ones.
if (!d.deploymentEpoch) {
  const authority = ['agentAccountFactory', 'agentAccountImplementation', 'delegationManager', 'universalSignatureValidator']
    .map((k) => String(deployments[k] ?? '').toLowerCase())
    .join('|');
  d.deploymentEpoch = 'ep_' + createHash('sha256').update(`${d.chainId ?? ''}|${authority}`).digest('hex').slice(0, 16);
}

/** Read one KEY=value from an existing dotenv file (to keep a generated secret stable across runs). */
function readDotEnvValue(filePath: string, key: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (line.startsWith(`${key}=`)) return line.slice(key.length + 1);
  }
  return undefined;
}

/** The local Home's ES256 broker key. Generated once, then reused from the existing .env.local so
 *  sessions/id_tokens survive a regen. Dev only — production keys are generated with
 *  apps/home/scripts/gen-broker-key.mjs and stored as a Sensitive Vercel env. */
function localBrokerJwk(envLocalPath: string): string {
  const existing = readDotEnvValue(envLocalPath, 'BROKER_PRIVATE_JWK');
  if (existing && existing.startsWith('{')) return existing;
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' }) as Record<string, string>;
  return JSON.stringify({ ...jwk, alg: 'ES256', use: 'sig', kid: 'broker-local' });
}

// Keep local identities and encrypted data usable across restarts. The funded Anvil relayer
// is public. Generate independent keys for session signing, custody and inter-service requests.
function devSecret(key: string, file = runtimeFile, prefix = '0x'): string {
  return readDotEnvValue(file, key) || prefix + randomBytes(32).toString('hex');
}

const DEV_SECRETS = {
  SESSION_JWT_SECRETS: devSecret('SESSION_JWT_SECRETS', runtimeFile, 'local:'),
  CSRF_SECRET: devSecret('CSRF_SECRET'),
  A2A_SESSION_SECRET: devSecret('A2A_SESSION_SECRET'),
  // Anvil[0], used only as the pre-funded relayer on 31337.
  A2A_MASTER_PRIVATE_KEY: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  A2A_CUSTODY_ROOT_KEY: devSecret('A2A_CUSTODY_ROOT_KEY'),
  A2A_INTERACTIONS_SESSION_PRIVATE_KEY: devSecret('A2A_INTERACTIONS_SESSION_PRIVATE_KEY'),
  A2A_MAC_SECRET: devSecret('A2A_MAC_SECRET'),
  A2A_CUSTODY_BRIDGE_SECRET: devSecret('A2A_CUSTODY_BRIDGE_SECRET'),
  GATEWAY_ASSERTION_SECRET: devSecret('GATEWAY_ASSERTION_SECRET'),
};

/** The Home's own client_id — the `aud` of custody-grade sessions demo-a2a's broker gate pins. */
const HOME_AUD = 'demo-sso';

// Validate all proposed outputs before changing any file.
const pending = new Map<string, string>();
function prepareDotEnv(filePath: string, content: Record<string, string>): void {
  const lines = ['# Generated by scripts/gen-dev-vars.ts — DO NOT EDIT BY HAND'];
  lines.push('# Local Anvil only. The relayer key is public.');
  lines.push('');
  for (const [k, v] of Object.entries(content)) {
    if (typeof v !== 'string' || /[\r\n\0]/.test(v)) throw new Error(`Invalid dotenv value for ${k}`);
    lines.push(`${k}=${v}`);
  }
  // Keys a developer added by hand (e.g. GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REDIRECT_URI for
  // real Google sign-in on the local Home) survive a regen instead of being silently dropped.
  if (existsSync(filePath)) {
    const extra: string[] = [];
    for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const key = /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1];
      if (!key || key in content) continue;
      // Do not restore a deleted roster, previous demo signer or stale optional contracts.
      if (/^(?:NEXT_PUBLIC_)?DEMO_(?:PERSONA_KEYS.*|APPROVAL_STEWARD|SIGNER_SECRET)$/.test(key)) continue;
      if (/^(PAYMASTER|UNIVERSAL_SIGNATURE_VALIDATOR|AGENT_NAME_REGISTRY|AGENT_NAME_UNIVERSAL_RESOLVER|PROFILE_RESOLVER|PERMISSIONLESS_SUBREGISTRY|AGENT_RELATIONSHIP|CUSTODY_POLICY|QUORUM_ENFORCER|APPROVED_HASH_REGISTRY|PAYMENT_ENFORCER)$/.test(key)) continue;
      if (/^(AKCS_BASE_URL|RPC_URL_BROWSER|A2A_URL|MCP_URL|DEMO_EDGE_URL|DEMO_A2A_URL|DEMO_MCP_URL)$/.test(key)) {
        localOrigin(key, line.slice(key.length + 1));
      }
      extra.push(line);
    }
    if (extra.length) lines.push('', '# Preserved from the previous file (not generated — yours to manage):', ...extra);
  }
  pending.set(filePath, lines.join('\n') + '\n');
}

const a2aVars: Record<string, string> = {
  ESTATE_STAGE: 'development',
  ...DEV_SECRETS,
  ...chainVars,
  RPC_URL_BROWSER: LOCAL_RPC_URL,
  MCP_URL,
  ENTRY_POINT: d.entryPoint,
  DELEGATION_MANAGER: d.delegationManager,
  AGENT_ACCOUNT_FACTORY: d.agentAccountFactory,
  TIMESTAMP_ENFORCER: d.timestampEnforcer,
  ALLOWED_TARGETS_ENFORCER: d.allowedTargetsEnforcer,
  ALLOWED_METHODS_ENFORCER: d.allowedMethodsEnforcer,
  VALUE_ENFORCER: d.valueEnforcer,
  // PAYMASTER: only present when deployments JSON has the address.
  // Without it, demo-a2a's /session/deploy returns 409 and the frontend
  // falls back to counterfactual mode.
  ...(d.smartAgentPaymaster ? { PAYMASTER: d.smartAgentPaymaster } : {}),
  // UNIVERSAL_SIGNATURE_VALIDATOR: only present when deployments JSON
  // has it. Without it, /auth/siwe-verify falls back to ECDSA-only
  // recovery (EOA flow); passkey login will fail.
  ...(d.universalSignatureValidator
    ? { UNIVERSAL_SIGNATURE_VALIDATOR: d.universalSignatureValidator }
    : {}),
  // NS/RL/ID stack + custody/quorum: production sets these in wrangler.toml [vars]; locally they
  // were missing, so /deployments reported `agentNameRegistry: null` and naming was silently off.
  ...(d.agentNameRegistry          ? { AGENT_NAME_REGISTRY:           d.agentNameRegistry          } : {}),
  ...(d.agentNameUniversalResolver ? { AGENT_NAME_UNIVERSAL_RESOLVER: d.agentNameUniversalResolver } : {}),
  ...(d.agentProfileResolver       ? { PROFILE_RESOLVER:              d.agentProfileResolver       } : {}),
  ...(d.permissionlessSubregistry  ? { PERMISSIONLESS_SUBREGISTRY:    d.permissionlessSubregistry  } : {}),
  ...(d.agentRelationship          ? { AGENT_RELATIONSHIP:            d.agentRelationship          } : {}),
  ...(d.custodyPolicy              ? { CUSTODY_POLICY:                d.custodyPolicy              } : {}),
  ...(d.quorumEnforcer             ? { QUORUM_ENFORCER:               d.quorumEnforcer             } : {}),
  ...(d.approvedHashRegistry       ? { APPROVED_HASH_REGISTRY:        d.approvedHashRegistry       } : {}),
  ...(d.paymentEnforcer            ? { PAYMENT_ENFORCER:              d.paymentEnforcer            } : {}),
  // The local Home (demo-sso-next) as the OIDC broker demo-a2a's custody gate trusts (spec 235/294).
  // .dev.vars overrides wrangler.toml [vars], so ALLOWED_ORIGINS also admits the Home's origin (its
  // /a2a/* rewrite forwards the browser Origin).
  BROKER_ISS: HOME_ORIGIN,
  BROKER_JWKS_URL: `${HOME_ORIGIN}/jwks`,
  DEMO_SSO_AUD: HOME_AUD,
  ALLOWED_ORIGINS: LOCAL_ORIGINS.join(','),
  DEMO_EDGE_URL: EDGE_URL,
};

const mcpVars: Record<string, string> = {
  ...chainVars,
  DELEGATION_MANAGER: d.delegationManager,
  TIMESTAMP_ENFORCER: d.timestampEnforcer,
  ALLOWED_TARGETS_ENFORCER: d.allowedTargetsEnforcer,
  ALLOWED_METHODS_ENFORCER: d.allowedMethodsEnforcer,
  VALUE_ENFORCER: d.valueEnforcer,
  // wrangler.toml [vars] pins the Base Sepolia validator; the local deployment's must win (ERC-1271 /
  // ERC-6492 checks on delegations + vault-key authorizations resolve through it).
  ...(d.universalSignatureValidator ? { UNIVERSAL_SIGNATURE_VALIDATOR: d.universalSignatureValidator } : {}),
  // Audit C1: shared MAC secret matching demo-a2a's value above.
  A2A_MAC_SECRET: DEV_SECRETS.A2A_MAC_SECRET,
  // spec 277 Phase 6: HS256 signing secret for the demo OAuth ingress
  // (authorization endpoint + /mcp bearer validation). Local dev value;
  // production sets a wrangler secret via set-cloudflare-secrets.sh.
  OAUTH_SIGNING_SECRET: devSecret('OAUTH_SIGNING_SECRET', vaultFile),
  // spec 277 Phase 6: enable the open /oauth/token demo authorization endpoint
  // only in the loopback Anvil environment. The shared Wrangler defaults keep both routes off.
  DEMO_OAUTH_MINT_ENABLED: 'true',
  DEMO_VAULT_PROVISION_ENABLED: 'true',
  // Dev-only per-person vault KEKs derived locally (no GCP Cloud KMS on a workstation). Refused in
  // production by demo-mcp (vault-key.ts `localKekEnabled`). Never a real deployment value.
  DEMO_VAULT_LOCAL_KEK_SECRET: devSecret('DEMO_VAULT_LOCAL_KEK_SECRET', vaultFile),
};

prepareDotEnv(runtimeFile, a2aVars);
prepareDotEnv(vaultFile, { ...mcpVars, GATEWAY_ASSERTION_SECRET: DEV_SECRETS.GATEWAY_ASSERTION_SECRET });

// The Agentic Edge (spec 288 §6): public-config discovery doc + admission in front of demo-a2a/demo-mcp.
// Its wrangler.toml top-level (dev) block binds MCP/A2A to the sibling `wrangler dev` sessions.
const edgeVars: Record<string, string> = {
  ...chainVars,
  ENTRY_POINT: d.entryPoint,
  DELEGATION_MANAGER: d.delegationManager,
  ...(d.universalSignatureValidator ? { UNIVERSAL_SIGNATURE_VALIDATOR: d.universalSignatureValidator } : {}),
  SA_BUDGET_LIMIT_UNITS: '50000',
  EDGE_ALLOWED_ORIGINS: LOCAL_ORIGINS.join(','),
  GATEWAY_ASSERTION_SECRET: DEV_SECRETS.GATEWAY_ASSERTION_SECRET,
};
prepareDotEnv(edgeFile, edgeVars);

const homeVars: Record<string, string> = {
  BROKER_PRIVATE_JWK: localBrokerJwk(homeEnvPath),
  BROKER_KID: 'broker-local',
  DEMO_SSO_AUD: HOME_AUD,
  // Chain + contracts (src/lib/chain.ts): the local deployment table is injected, not imported.
  NEXT_PUBLIC_CHAIN_ID: String(d.chainId),
  NEXT_PUBLIC_RPC_URL: LOCAL_RPC_URL,
  RPC_URL: LOCAL_RPC_URL,
  NEXT_PUBLIC_CONTRACTS_JSON: JSON.stringify(d),
  // Workers (next.config.mjs rewrites /a2a/* → DEMO_A2A_URL, /a2a/mcp/* → DEMO_EDGE_URL, /mcp-bind/* → DEMO_MCP_URL).
  DEMO_A2A_URL: A2A_URL,
  DEMO_MCP_URL: MCP_URL,
  DEMO_EDGE_URL: EDGE_URL,
  A2A_CUSTODY_URL: A2A_URL,
  A2A_VAULT_URL: A2A_URL,
  A2A_CUSTODY_BRIDGE_SECRET: DEV_SECRETS.A2A_CUSTODY_BRIDGE_SECRET,
  // Upstash-REST-compatible KV (app/_lib/kv.ts). Locally: redis + hiett/serverless-redis-http.
  KV_REST_API_URL: KV_URL,
  KV_REST_API_TOKEN: process.env.KV_REST_API_TOKEN ?? 'local-dev-token',
  // Echo OTPs to the response instead of sending email/SMS (no SendGrid/Twilio locally).
  DEV_OTP_ECHO: '1',
  ESTATE_STAGE: 'development',
  DEMO_PERSONAS_ENABLED: 'false',
  DEMO_PERSONA_SYSTEM_SIGNING: 'false',
};
// The demo people (Alice, Nathan, …) as quick-connect identities, once
// apps/home/scripts/provision-demo-personas-local.ts has deployed their Smart Agents on this chain. Their
// custodian keys come from the ignored development roster. DEMO_SIGNER_SECRET gates the server-to-server
// signer (/connect/demo-sign, /connect/demo-provision) for local demo apps.
const localRoster = join(REPO_ROOT, 'demo', 'personas.local.json');
if (existsSync(localRoster)) {
  const roster = JSON.parse(readFileSync(localRoster, 'utf8')) as Record<string, { chainId?: number; sa: string; eoaPrivateKey: string }>;
  if (!Object.keys(roster).length || Object.values(roster).some((p) =>
    (p.chainId !== undefined && p.chainId !== d.chainId) || !/^0x[0-9a-f]{40}$/i.test(p.sa) || !/^0x[0-9a-f]{64}$/i.test(p.eoaPrivateKey))) {
    throw new Error('Expected a non-empty local Anvil persona roster with a Smart Agent and development key for each account.');
  }
  homeVars.DEMO_PERSONA_KEYS = JSON.stringify(roster);
  homeVars.DEMO_PERSONAS_ENABLED = 'true'; // the roster is inert without it (spec 448 rule 3)
  homeVars.DEMO_PERSONA_SYSTEM_SIGNING = 'true'; // a local stack is a development estate (spec 448 §D)
  homeVars.DEMO_SIGNER_SECRET = devSecret('DEMO_SIGNER_SECRET', homeEnvPath);
} else {
  console.warn('gen-dev-vars: demo/personas.local.json missing — quick-connect (demo personas) stays off. Run: pnpm --filter @ap-home/home exec tsx scripts/provision-demo-personas-local.ts');
}
prepareDotEnv(homeEnvPath, homeVars);

for (const [path, text] of pending) {
  if (existsSync(path)) chmodSync(path, 0o600);
  writeFileSync(path, text, { mode: 0o600 });
}
console.log(`gen-dev-vars: wrote local Anvil settings (home=${HOME_ORIGIN})`);
console.log(`  factory: ${d.agentAccountFactory}`);
console.log(`  delegationManager: ${d.delegationManager}`);
if (d.custodyPolicy) console.log(`  custodyPolicy: ${d.custodyPolicy}`);
