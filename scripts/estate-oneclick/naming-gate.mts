import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';

/**
 * One of the Home's GATE keys (estate custody material): created once in the custody file, checkpointed by the caller,
 * then installed in that Home only. A malformed entry is an error, never replaced (it may be the only copy).
 */
export function ensureGateKey(file: string, name: 'NAMING_GATE_PRIVATE_KEY' | 'ESTATE_PAYMENT_GATE_PRIVATE_KEY', what: string): { key: Hex; address: string } {
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const entry = new RegExp(`^${name}=(.*)$`, 'm').exec(raw)?.[1]?.trim();
  let key = entry?.replace(/^['"]|['"]$/g, '') as Hex | undefined;
  if (entry && !/^0x[0-9a-fA-F]{64}$/.test(key ?? '')) throw new Error(`the stored ${what} key is malformed`);
  if (!key) {
    key = generatePrivateKey();
    writeFileSync(file, `${raw.replace(/\n?$/, '\n')}${name}='${key}'\n`, { mode: 0o600 });
  }
  chmodSync(file, 0o600);
  return { key, address: privateKeyToAccount(key).address };
}

/** The naming gate: signs the claim tickets of this Home's people (spec 440 §C). */
export const ensureNamingGate = (file: string) => ensureGateKey(file, 'NAMING_GATE_PRIVATE_KEY', 'naming gate');

/** The estate's PAYMENT gate (spec 460 §0b′): signs each `Payment` the estate's treasury makes for one of its people. */
export const ensurePaymentGate = (file: string) => ensureGateKey(file, 'ESTATE_PAYMENT_GATE_PRIVATE_KEY', 'payment gate');
