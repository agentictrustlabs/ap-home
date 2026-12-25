import { expect, it } from 'vitest';
import HolderAuthority from '../src/email-authority-holder.js';
import IssuerAuthority from '../src/email-authority-issuer.js';
import VaultAuthority from '../src/email-authority-vault.js';
import HolderSession from '../src/holder-session-port.js';
import HolderCustody from '../src/holder-custody-port.js';
import HolderMailbox from '../src/holder-mailbox-port.js';
import HolderPolicy from '../src/holder-policy-port.js';
import HolderEvidence from '../src/holder-evidence-port.js';
import HolderSigner from '../src/holder-signing-port.js';

// Cloudflare requires an event handler on a default Worker entrypoint.
// A direct HTTP request must never reach privileged configuration or RPC.
for (const worker of [HolderAuthority, IssuerAuthority, VaultAuthority, HolderSession,
  HolderCustody, HolderMailbox, HolderPolicy, HolderEvidence, HolderSigner]) {
  it(worker.name + ' registers an HTTP handler and refuses every HTTP operation', async () => {
    const instance = Object.create(worker.prototype, {
      env: { get() { throw new Error('HTTP accessed a private binding'); } },
    });
    for (const method of ['GET', 'POST']) {
      const result = await instance.fetch(new Request('https://private.invalid/workload', {method}));
      expect(result.status).toBe(404);
      expect(await result.text()).toBe('');
    }
  });
}
