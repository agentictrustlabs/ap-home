import { describe, expect, it } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { gateAddressOf, gateInVault, gateSigner } from './estate-gate';

const PAY = `0x${'11'.repeat(32)}` as const;
const NAME = `0x${'22'.repeat(32)}` as const;

describe('the estate gate', () => {
  it('has none when neither the vault nor a legacy key is set', async () => {
    expect(await gateSigner({}, 'payment')).toBeNull();
    expect(await gateAddressOf({}, 'naming')).toBeNull();
  });
  it('reads a legacy estate\'s two keys, each for its own use', async () => {
    const env = { ESTATE_PAYMENT_GATE_PRIVATE_KEY: PAY, NAMING_GATE_PRIVATE_KEY: NAME };
    expect((await gateSigner(env, 'payment'))?.address).toBe(privateKeyToAccount(PAY).address);
    expect((await gateSigner(env, 'naming'))?.address).toBe(privateKeyToAccount(NAME).address);
    expect((await gateSigner(env, 'naming'))?.where).toBe('env');
  });
  it('prefers the vault key when the build set it, and never falls back to a legacy key then', async () => {
    const env = { AKCS_HOME_GATE_KEY_ID: 'k-1', ESTATE_PAYMENT_GATE_PRIVATE_KEY: PAY };
    expect(gateInVault(env)).toBe(true);
    // The vault settings are incomplete here, so the vault signer fails — and the legacy key is NOT used instead.
    await expect(gateSigner(env, 'payment')).rejects.toThrow(/AKCS_BASE_URL/);
    expect(await gateAddressOf(env, 'payment')).toBeNull();
  });
});
