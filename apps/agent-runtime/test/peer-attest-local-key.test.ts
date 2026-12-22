// Spec 441 W6 — the peer attestation is retired only where the session key lives in the key service. A runtime with a
// local (dev) session key still attests: the retirement is a fact about the key service's role keys, not about the route.
import { withRealAudit } from './helpers/audit-store.js';
import { describe, it, expect } from 'vitest';
import { recoverAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { peerAttestationDigest } from '@agenticprimitives/agent-resolution';
import app from '../src/index.js';

const PK = `0x${'3c'.repeat(32)}` as Hex;

describe('peer attestation with a local session key', () => {
  it('attests, and the proof recovers to the session key', async () => {
    const env = withRealAudit({ CHAIN_ID: '34348', A2A_INTERACTIONS_SESSION_PRIVATE_KEY: PK }) as never;
    const r = await app.fetch(new Request('https://a2a.example.test/peer-attest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonce: 'n-12345678', audience: 'https://x.test' }) }), env);
    expect(r.status).toBe(200);
    const { proof, ...core } = (await r.json()) as Record<string, string> & { proof: Hex };
    const digest = await peerAttestationDigest(core as never);
    expect((await recoverAddress({ hash: digest, signature: proof })).toLowerCase()).toBe(privateKeyToAccount(PK).address.toLowerCase());
  });
});
