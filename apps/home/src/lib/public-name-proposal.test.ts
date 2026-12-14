import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentNamingClient, agentNameAttributeResolverAbi, namehash, PREDICATE_ID } from '@agenticprimitives/agent-naming';
import { decodeFunctionData } from 'viem';
import { CONTRACTS } from './chain';
import { initialChoices, noPublicFields, publicNameProposal, reviewDefaults, selectedChanges, type PublicNameProposal } from './public-name-proposal';
import { publishPublicProfile, readPublicProfile } from './name-properties';

const { read, execute } = vi.hoisted(() => ({ read: vi.fn(), execute: vi.fn() }));
vi.mock('viem', async (original) => ({
  ...await original<typeof import('viem')>(),
  createPublicClient: () => ({ readContract: read }),
}));
vi.mock('../connect-client', () => ({ executeCalls: execute }));

const person = '0x1111111111111111111111111111111111111111';
const other = '0x2222222222222222222222222222222222222222';
const name = 'ruth.me';
const prior = { displayName: '', description: 'Grant writing', siteUrl: 'https://work.example/' };
const proposal: PublicNameProposal = { kind: 'public-name', name, changes: { displayName: 'Ruth Smith', siteUrl: '' } };

describe('public name change', () => {
  it('trims text, preserves explicit clears and never invents omitted values', () => {
    expect(publicNameProposal({ ...proposal, changes: { displayName: ' Ruth Smith ', siteUrl: '  ' } })).toEqual(proposal);
    for (const name of ['other.org', '-lead.me', 'a.b.me', 'ruth.me\n', 'u'.repeat(64) + '.me'])
      expect(publicNameProposal({ ...proposal, name })).toHaveProperty('error');
    for (const changes of [
      null, [], {}, { displayName: 4 }, { displayName: 'x'.repeat(81) }, { description: 'x'.repeat(281) },
      { description: 'invalid\ntext' }, { displayName: 'a\u202eb' }, { email: 'private@example.com' },
      { siteUrl: 'https://user:secret@example.com' }, { siteUrl: 'javascript:void(0)' },
      { siteUrl: 'https://example.com/' + 'x'.repeat(260) }, { addr: other }, { a2aEndpoint: 'https://example.com' },
    ]) expect(publicNameProposal({ ...proposal, changes })).toHaveProperty('error');
  });
});

describe('owner-signed public name records', () => {
  const sign = vi.fn(async () => '0xab' as const);
  const publish = (current = () => true) => publishPublicProfile(person, proposal, prior, sign, current);

  beforeEach(() => {
    vi.spyOn(AgentNamingClient.prototype, 'resolveName').mockResolvedValue(person);
    vi.spyOn(AgentNamingClient.prototype, 'reverseResolve').mockResolvedValue(name);
    read.mockImplementation(({ functionName }) => ({
      owner: person, resolver: CONTRACTS.agentNameResolver, resolveStringBatch: Object.values(prior),
    })[functionName as string]);
    execute.mockImplementation(async (_owner, signer) => {
      await signer('0xab');
      return { ok: true };
    });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

  it('reads the current values without signing, then publishes only reviewed edits in one batch', async () => {
    expect(await readPublicProfile(person, name)).toEqual(prior);
    expect(execute).not.toHaveBeenCalled();
    execute.mockImplementationOnce(async (_owner, signer) => {
      await signer('0xab');
      read.mockImplementation(({ functionName }) => ({
        owner: person, resolver: CONTRACTS.agentNameResolver, resolveStringBatch: ['Ruth Smith', prior.description, ''],
      })[functionName as string]);
      return { ok: true };
    });
    expect(await publish()).toBe('published');
    expect(execute).toHaveBeenCalledTimes(1);
    const [owner, , calls] = execute.mock.calls[0];
    expect(owner).toBe(person);
    expect(calls).toHaveLength(2);
    for (const [i, key] of (['displayName', 'siteUrl'] as const).entries()) {
      expect(calls[i].to).toBe(CONTRACTS.agentNameResolver);
      expect(decodeFunctionData({ abi: agentNameAttributeResolverAbi, data: calls[i].data })).toEqual({
        functionName: 'setStringAttribute', args: [namehash(name), PREDICATE_ID[key], proposal.changes[key]],
      });
    }
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it('refuses changed records, wrong names, wrong owners, and a session that changes before signing', async () => {
    await expect(publishPublicProfile(person, proposal, { ...prior, displayName: 'Old' }, sign, () => true)).resolves.toBe('changed');
    vi.mocked(AgentNamingClient.prototype.reverseResolve).mockResolvedValueOnce('different.me');
    await expect(publish()).rejects.toThrow();
    vi.mocked(AgentNamingClient.prototype.resolveName).mockResolvedValueOnce(other);
    await expect(publish()).rejects.toThrow();
    read.mockReturnValueOnce(other);
    await expect(publish()).rejects.toThrow();
    await expect(publish(() => false)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    const current = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    await expect(publish(current)).rejects.toThrow();
    expect(sign).not.toHaveBeenCalled();
  });

  it('does not confirm publication until the resolver shows the change', async () => {
    expect(await publish()).toBe('pending');
    expect(execute).toHaveBeenCalledTimes(1);
  });
});


describe('AP Home naming review defaults', () => {
  const onlyName = { ...noPublicFields, displayName: true };
  const requested = { ...proposal, changes: { displayName: 'Ruth Smith', siteUrl: 'https://example.org' } };

  it('confines defaults to their owner and rejects malformed responses', () => {
    const saved = { ok: true, owner: person, defaults: onlyName };
    expect(reviewDefaults(saved, person)).toEqual(onlyName);
    expect(reviewDefaults({ ...saved, defaults: null }, person)).toBeNull();
    expect(() => reviewDefaults(saved, other)).toThrow();
    for (const defaults of [undefined, [], {}, { ...onlyName, siteUrl: 'yes' }, { ...onlyName, email: true }])
      expect(() => reviewDefaults({ ...saved, defaults }, person)).toThrow();
    expect(() => reviewDefaults({ ...saved, ok: false }, person)).toThrow();
  });

  it('can only narrow the proposal and never signs unrelated, unchanged or unchecked values', () => {
    const all = { displayName: true, siteUrl: true, description: true };
    expect(selectedChanges(requested, prior, noPublicFields)).toEqual({});
    expect(selectedChanges(requested, prior, initialChoices(requested, onlyName))).toEqual({ displayName: 'Ruth Smith' });
    expect(selectedChanges(requested, prior, initialChoices(requested, null))).toEqual(requested.changes);
    expect(selectedChanges(requested, { ...prior, displayName: 'Ruth Smith' }, all)).toEqual({ siteUrl: requested.changes.siteUrl });
    expect(selectedChanges(proposal, prior, initialChoices(proposal, all))).toEqual({ displayName: 'Ruth Smith' });
    expect(selectedChanges(proposal, prior, all)).toEqual(proposal.changes);
  });
});
