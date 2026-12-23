import { afterEach, expect, it, vi } from 'vitest';
import { getAddress } from 'viem';

const sign = vi.fn();
const issue = vi.fn();
vi.mock('./onboarding', () => ({ resolveVia: () => 'email', signHashFor: async () => sign }));
vi.mock('../lib/delegation', () => ({ issueVaultRecordScopeDelegation: (...args: unknown[]) => issue(...args), toWire: (wire: unknown) => wire }));

const setting = 'NEXT_PUBLIC_INTERACTIONS_SERVICE_SA';
const person = getAddress('0x' + '11'.repeat(20));
const delegate = getAddress('0x' + 'ab'.repeat(20));

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); vi.clearAllMocks(); });

it('accepts a checksummed estate delegate while requesting only the mailbox record', async () => {
  expect(delegate).not.toBe(delegate.toLowerCase());
  vi.stubEnv(setting, delegate);
  const { mailboxGrant } = await import('./federated-mailbox-grant');
  const { MCP_SERVER_ID } = await import('../lib/inbox-delivery');
  await mailboxGrant(person, 'session', 'email');
  expect(issue).toHaveBeenCalledWith(person, delegate.toLowerCase(), [{
    server: MCP_SERVER_ID, resources: ['vault:credential.federated:mailbox'], ops: ['read', 'write'],
  }], sign, 4500);
});

it('refuses an absent, changed or self delegate before issuing a grant', async () => {
  vi.stubEnv(setting, delegate);
  const { mailboxGrant } = await import('./federated-mailbox-grant');
  for (const bad of ['', '0x' + 'cd'.repeat(20), 'bad', undefined]) {
    vi.stubEnv(setting, bad);
    await expect(mailboxGrant(person, 'session', 'email')).rejects.toThrow('mailbox_service_unavailable');
  }
  vi.stubEnv(setting, delegate);
  await expect(mailboxGrant(delegate, 'session', 'email')).rejects.toThrow('mailbox_service_unavailable');
  expect(issue).not.toHaveBeenCalled();
});
