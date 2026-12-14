import { describe, expect, it, vi } from 'vitest';
import { emptyState, getLink } from 'ap-network';
import { context, networkHost, origin } from '@ap-home/shared/network-mandate';
import type { Address } from 'viem';
import { findPublicNames, publicProfile, searchTerms, type PublicDirectory } from '../src/network-directory.js';
import { handleNetwork, type NetworkPorts } from '../src/personal-network.js';

const id = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
const owner = id(1),
  reviewer = id(2),
  other = id(3);
const people = [
  { name: 'alice.me', person: owner },
  { name: 'teacher.me', person: reviewer },
  { name: 'mentor.me', person: other },
];
const published = {
  displayName: 'Renée O’Connor',
  description: 'Literacy coaching',
  siteUrl: 'https://example.org',
  orgRole: 'Educator',
};
const credential = { label: 'Grant evaluation · capability endorsement', ref: '0x' + 'e'.repeat(64), issuer: id(9) };

function directoryTest(entries = people) {
  const names = vi.fn(async () => ({ people: entries, partial: false }));
  const records = vi.fn(async (name: string) =>
    name === 'teacher.me' ? published : { displayName: name, description: '', siteUrl: '', orgRole: '' },
  );
  const naming = {
    resolveName: vi.fn(async (name: string) => entries.find((row) => row.name === name)?.person ?? null),
    reverseResolve: vi.fn(async (person: Address) => entries.find((row) => row.person === person)?.name ?? null),
  };
  const discovery = vi.fn(async (_path: string, _init?: RequestInit) =>
    Response.json({
      ok: true,
      results: [
        {
          smartAgent: reviewer,
          skills: 'Tutoring',
          validAttestations: 1,
          privateNotes: 'private-flag',
          email: 'private@example.org',
          relationships: [owner],
          verified: true,
        },
        { smartAgent: id(99), name: 'forged.me', displayName: 'Renée O’Connor', skills: 'Tutoring' },
      ],
    }),
  );
  const evidence = vi.fn(async (person: Address) => ({
    claims: person === reviewer ? [credential] : [],
    partial: false,
  }));
  const recent = vi.fn(async () => ({ subjects: new Set<string>(), partial: false }));
  const directory = { names, records, discovery, evidence, published: recent } satisfies PublicDirectory;
  const find = (query: string, excluded: Address[] = [owner]) =>
    findPublicNames(directory, naming, searchTerms(query), new Set(excluded));
  return { directory, naming, find };
}

describe('public person discovery', () => {
  it('normalizes name fragments and refuses empty, too short or oversized requests', () => {
    expect(searchTerms('  @TeaCHER.ME ')).toEqual(['teacher']);
    expect(searchTerms(' 林  泉 ')).toEqual(['林', '泉']);
    for (const input of [null, {}, 'A', '.me', '  --  ', 'a'.repeat(129)]) expect(searchTerms(input)).toEqual([]);
  });

  it('matches reversed name fragments, public skills, roles, websites and sourced attestation labels', async () => {
    const { find } = directoryTest();
    for (const query of [
      "O'Connor Renee",
      'oconn ren',
      'literacy',
      'Educator',
      'example.org',
      'Tutoring',
      'grant evaluation',
      'teacher.me',
    ]) {
      const result = await find(query);
      expect(result, query).toEqual({
        partial: false,
        more: false,
        matches: [
          { person: reviewer, name: 'teacher.me', ...published, details: ['Tutoring'], attestations: [credential] },
        ],
      });
    }
    expect((await find('Renee unrelated')).matches).toEqual([]);
    expect((await find('private-flag')).matches).toEqual([]);
  });

  it('keeps search terms and account-specific omissions out of the directory lookup', async () => {
    const { directory, find } = directoryTest();
    expect((await find('Renée', [owner, reviewer])).matches).toEqual([]);
    expect((await find('alice.me')).matches).toEqual([]);
    for (const [path, init] of directory.discovery.mock.calls) {
      expect(path).toBe('/lookup');
      expect(init?.method).toBe('POST');
      expect(init?.headers).toEqual({ 'content-type': 'application/json' });
      expect(JSON.parse(String(init?.body))).toEqual({ agents: people.map((p) => p.person) });
    }
    expect(directory.discovery).toHaveBeenCalledTimes(2);
    expect(directory.records.mock.calls.map(([name]) => name)).toEqual([...people, ...people].map((p) => p.name));
    expect(directory.evidence).toHaveBeenCalledTimes(2);
  });

  it('drops a stale address or reverse name even when the profile matches', async () => {
    const { find, naming } = directoryTest();
    naming.resolveName.mockResolvedValueOnce(other);
    naming.reverseResolve.mockResolvedValueOnce('teacher.me');
    expect(await find('Renee')).toMatchObject({ matches: [], partial: true });
    naming.reverseResolve.mockResolvedValueOnce('different.me');
    expect(await find('Renee')).toMatchObject({ matches: [], partial: true });
    naming.resolveName.mockRejectedValueOnce(Error('unavailable'));
    expect(await find('Renee')).toMatchObject({ matches: [], partial: true });
  });

  it('reports partial coverage separately from a complete search without matches', async () => {
    const { directory, find } = directoryTest();
    expect(await find('absent')).toEqual({ partial: false, more: false, matches: [] });
    directory.names.mockResolvedValueOnce({ people, partial: true });
    expect(await find('absent')).toMatchObject({ partial: true, matches: [] });
    directory.discovery.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await find('Renee')).toMatchObject({ partial: true, matches: [{ person: reviewer }] });
    directory.evidence.mockRejectedValue(Error('unavailable'));
    expect(await find('grant evaluation')).toMatchObject({ partial: true, matches: [] });
    directory.records.mockRejectedValue(Error('unavailable'));
    expect(await find('teacher.me')).toMatchObject({
      partial: true,
      matches: [{ name: 'teacher.me', displayName: '' }],
    });
    directory.names.mockRejectedValueOnce(Error('registry unavailable'));
    await expect(find('absent')).rejects.toThrow('registry unavailable');
  });

  it('checks recent public evidence independently of index lag and discards unsupported publication hints', async () => {
    const { directory, find } = directoryTest();
    directory.discovery.mockResolvedValueOnce(Response.json({ ok: true, results: [] }));
    directory.published.mockResolvedValueOnce({ subjects: new Set([reviewer, other]), partial: true });
    expect(await find('grant evaluation')).toMatchObject({
      matches: [{ person: reviewer, attestations: [credential] }],
      partial: true,
    });
    expect(directory.evidence).toHaveBeenCalledWith(other);
  });

  it('bounds the public registry scan, evidence checks, enrichment batches and displayed results', async () => {
    const entries = Array.from({ length: 205 }, (_, i) => ({ person: id(i + 10), name: 'member-' + i + '.me' }));
    const { directory, naming, find } = directoryTest(entries);
    directory.published.mockResolvedValueOnce({ subjects: new Set(entries.map((p) => p.person)), partial: false });
    const result = await find('member');
    expect(result).toMatchObject({ more: true, partial: true });
    expect(result.matches).toHaveLength(8);
    expect(directory.evidence).toHaveBeenCalledTimes(20);
    expect(directory.records.mock.calls.length).toBeLessThanOrEqual(192);
    expect(naming.resolveName.mock.calls.length).toBeLessThanOrEqual(9);
    expect(directory.discovery.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).agents.length)).toEqual([
      100, 92,
    ]);
  });

  it('loads only editable name records and public evidence, preserving the profile if evidence is unavailable', async () => {
    const { directory } = directoryTest();
    const expected = {
      owner: reviewer,
      name: 'teacher.me',
      displayName: published.displayName,
      description: published.description,
      siteUrl: published.siteUrl,
    };
    expect(await publicProfile(directory, reviewer, 'teacher.me')).toEqual({
      ...expected,
      attestations: [credential],
      partial: false,
    });
    directory.evidence.mockRejectedValueOnce(Error('unavailable'));
    expect(await publicProfile(directory, reviewer, 'teacher.me')).toEqual({
      ...expected,
      attestations: [],
      partial: true,
    });
    directory.records.mockRejectedValueOnce(Error('registry unavailable'));
    await expect(publicProfile(directory, reviewer, 'teacher.me')).rejects.toThrow('registry unavailable');
    expect(directory.names).not.toHaveBeenCalled();
  });
});

describe('Salt Exchange access to public names', () => {
  function portal() {
    const { directory, naming } = directoryTest();
    const now = 1_800_000_000_000;
    const witness = {
      app: context,
      kind: 'record',
      owner,
      issuer: '0x146295f679bc52b92ce26bfdcca23bbca8de68a8',
      checkedAt: now,
      expiresAt: now + 60000,
      digest: '0x1234',
    } as const;
    const state = emptyState(owner);
    getLink(state, reviewer).blocked = true;
    state.profile.help = 'private assistance';
    const read = vi.fn(async () => structuredClone(state));
    const ports: NetworkPorts = {
      now: () => now,
      naming,
      directory: () => directory,
      caller: async () => ({ ok: true, app: context, sa: owner }),
      check: async () => true,
      personal: {
        membership: async () => witness,
        verify: async () => true,
        op: async (person) =>
          person === owner
            ? {
                enabled: true,
                witness,
                active: {
                  owner,
                  endpoint: networkHost + '/network/peer',
                  keyId: crypto.randomUUID(),
                  publicKey: 'a'.repeat(43),
                  validFrom: now,
                  expiresAt: now + 60000,
                  signature: '0x1234',
                },
              }
            : { enabled: false },
      },
      vault: () => ({
        read,
        update: async () => {
          throw Error('Unexpected vault write');
        },
      }),
    };
    const run = (body: object) =>
      handleNetwork(
        new Request(networkHost + '/network', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin, authorization: 'Bearer synthetic' },
          body: JSON.stringify({ owner, ...body }),
        }),
        { ESTATE_ID: 'faithnet', CHAIN_ID: '34348' },
        ports,
      );
    return { run, ports, directory, read };
  }

  it('binds Account to the authenticated member before optional Networking approval', async () => {
    const { run, ports, directory, read } = portal();
    ports.personal!.op = async () => ({ enabled: false });
    expect((await run({ action: 'publicProfile', owner: reviewer })).status).toBe(403);
    expect(directory.records).not.toHaveBeenCalled();
    const own = await run({ action: 'publicProfile', name: 'teacher.me', person: reviewer });
    expect(await own.json()).toMatchObject({ owner, name: 'alice.me' });
    expect(directory.records).toHaveBeenCalledExactlyOnceWith('alice.me');
    expect(read).not.toHaveBeenCalled();
    expect((await run({ action: 'directory', query: 'mentor' })).status).toBe(428);
    ports.personal!.membership = async () => null;
    expect((await run({ action: 'publicProfile' })).status).toBe(403);
    expect(directory.names).not.toHaveBeenCalled();
  });

  it('requires an affirmative invitation route and never switches to messages after a failed check', async () => {
    const { run, ports, directory } = portal();
    const target = { action: 'inviteTarget', name: 'mentor.me', person: other };
    const prior = ports.personal!.op;
    expect((await run(target)).status).toBe(404); // Disabled alone is insufficient.
    ports.personal!.op = async (id, cmd) => {
      if (id === owner) return prior(id, cmd);
      throw Error('Enrollment storage unavailable');
    };
    expect((await run(target)).status).toBe(503);
    ports.personal!.op = async (id, cmd) =>
      id === owner ? prior(id, cmd) : { enabled: false, mayInvite: true };
    expect((await run({ action: 'inviteTarget', name: 'teacher.me' })).status).toBe(404);
    expect(await (await run(target)).json()).toEqual({
      owner, person: other, name: 'mentor.me', mode: 'message', senderName: 'alice.me',
    });
    ports.naming.reverseResolve = async person => person === owner ? 'alice.me' : 'renamed.me';
    expect((await run(target)).status).toBe(404);
    expect(directory.names).not.toHaveBeenCalled();
  });

  it('filters the owner and blocked targets and keeps public discovery separate from connect eligibility', async () => {
    const { run, directory } = portal();
    expect((await run({ action: 'directory', query: 'x' })).status).toBe(400);
    expect(directory.names).not.toHaveBeenCalled();
    for (const query of ['alice', 'renee', 'private assistance']) {
      const response = await run({ action: 'directory', query });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ owner, matches: [] });
    }
    const response = await run({ action: 'directory', query: 'mentor' });
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toMatchObject({ owner, matches: [{ person: other, name: 'mentor.me' }] });
    expect((await run({ action: 'resolve', name: 'mentor.me' })).status).toBe(404);
  });
});
