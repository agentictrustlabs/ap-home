// Spec 459 §4.7 — names under my name: nodes for any depth, labels, the registry's
// child index read back as names, and the one register call the parent's owner makes.
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, type Address, type Hex } from 'viem';
import { agentNameRegistryAbi, namehash as pkgNamehash } from '@agenticprimitives/agent-naming';
import { buildIssueSubnameCall, childName, listSubnames, nodeOf, subnameLabelProblem, type RegistryReader } from './subnames';

const A = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}` as Address;
const REGISTRY = A(0xaa);

describe('nodes', () => {
  it('is the package’s namehash for the two-label names it accepts today', () => {
    expect(nodeOf('alice.me')).toBe(pkgNamehash('alice.me'));
    expect(nodeOf('Alice.ME')).toBe(pkgNamehash('alice.me'));
  });
  it('keeps the same registry node after upgrading the naming package', () => {
    expect(nodeOf('family.alice.me')).toBe('0x5214e0b6ff9e11880f23accf295969c297331dc9f4f557569afd2de839c060d8');
    expect(nodeOf('a.family.alice.me')).toBe('0x293b2ec5f180046ed52fbb11c7a8099237e8ad7d6020f67fcb9eef3bc4cc2b59');
  });
});

describe('labels', () => {
  it('one label of a–z, 0–9 and hyphens', () => {
    expect(subnameLabelProblem('family')).toBeNull();
    expect(subnameLabelProblem('x')).toBeNull();
    expect(subnameLabelProblem('')).toMatch(/Choose/);
    expect(subnameLabelProblem('a.b')).toMatch(/no dots/);
    expect(subnameLabelProblem('-a')).toMatch(/hyphens/);
    expect(subnameLabelProblem('a b')).toMatch(/hyphens/);
    expect(childName(' Family ', 'alice.me')).toBe('family.alice.me');
  });
});

describe('the registry', () => {
  it('lists the children from its own index, with their owners; released ones are left out', async () => {
    const parent = nodeOf('alice.me');
    const kids: Record<string, { node: Hex; label: string; owner: Address }> = {
      ['0x01' + '0'.repeat(62)]: { node: nodeOf('work.alice.me'), label: 'work', owner: A(2) },
      ['0x02' + '0'.repeat(62)]: { node: nodeOf('family.alice.me'), label: 'family', owner: A(3) },
      ['0x03' + '0'.repeat(62)]: { node: nodeOf('gone.alice.me'), label: 'gone', owner: A(0) },
    };
    const byNode = Object.fromEntries(Object.values(kids).map((k) => [k.node, k]));
    const reader: RegistryReader = {
      async readContract({ functionName, args }) {
        if (functionName === 'childLabelhashes') { expect(args[0]).toBe(parent); return Object.keys(kids); }
        if (functionName === 'childNode') return kids[args[1] as string]!.node;
        if (functionName === 'label') return byNode[args[0] as string]!.label;
        if (functionName === 'owner') return byNode[args[0] as string]!.owner;
        throw new Error(functionName);
      },
    };
    const list = await listSubnames(reader, REGISTRY, 'alice.me');
    expect(list.map((x) => [x.name, x.owner])).toEqual([['family.alice.me', A(3)], ['work.alice.me', A(2)]]);
  });
  it('issues with one register call: the parent node, the label, the chosen owner, the parent’s resolver', () => {
    const c = buildIssueSubnameCall({ registry: REGISTRY, parent: 'alice.me', label: 'Family', newOwner: A(7), resolver: A(8) });
    expect(c.to).toBe(REGISTRY);
    const d = decodeFunctionData({ abi: agentNameRegistryAbi, data: c.data });
    expect(d.functionName).toBe('register');
    expect(d.args).toEqual([nodeOf('alice.me'), 'family', A(7), A(8), 0n]);
    const noResolver = decodeFunctionData({ abi: agentNameRegistryAbi, data: buildIssueSubnameCall({ registry: REGISTRY, parent: 'alice.me', label: 'x1', newOwner: A(7), resolver: A(0) }).data });
    expect(noResolver.args?.[3]).toBe(A(0));
  });
});
