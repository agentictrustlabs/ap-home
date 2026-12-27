// Public person lookup is independent of social traversal. The naming service
// supplies public person names, never membership, private profiles or edges.
// Check the live primary name and address before presenting each match.
import {
  agentNameRegistryAbi,
  agentNameUniversalResolverAbi,
  namehash,
  PREDICATE_ID,
} from '@agenticprimitives/agent-naming';
import type { DiscoveryFetch } from '@agenticprimitives/context';
import { concat, keccak256, zeroAddress, createPublicClient, http, type Address } from 'viem';
import { ethereumNetwork, type EthereumPorts } from 'ap-network/ethereum';
import { publicNetworkEvidence, recentPublications } from './network-public-evidence.js';

export type NameFields = { displayName: string; description: string; siteUrl: string; orgRole: string };
export interface PublicDirectory {
  discovery: DiscoveryFetch;
  names(): Promise<{ people: { name: string; person: Address }[]; partial: boolean }>;
  records(name: string): Promise<NameFields>;
  published?: () => Promise<{ subjects: Set<string>; partial: boolean }>;
  evidence(person: Address): ReturnType<typeof publicNetworkEvidence>;
}
type Card = NameFields & {
  person: Address;
  name: string;
  details: string[];
  attestations: { label: string; ref: string; issuer: string }[];
};
const limit = 8;
const maxNames = 192;
const maxEvidence = 20;
const validName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.me$/;
const clean = (s: unknown, max = 300) =>
  typeof s === 'string'
    ? s
        .replace(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, ' ')
        .trim()
        .slice(0, max)
    : '';

export function publicDirectory(
  rpc: string,
  registry: Address,
  resolver: Address,
  discovery: DiscoveryFetch,
  evidenceRegistry: NonNullable<EthereumPorts['registry']>,
): PublicDirectory {
  // A bounded batch reads only the public, human-facing name attributes.
  // The agent profile's displayName and the name resolver's displayName
  // are distinct. The discovery index alone can miss a newly published name.
  const client = createPublicClient({
    transport: http(rpc, { batch: { batchSize: 8 }, timeout: 4500, retryCount: 0 }),
  });
  // Share one read within a request. Never share an in-flight request between workers.
  let events: ReturnType<typeof recentPublications> | undefined;
  const load = () => (events ??= recentPublications(client).catch(() => ({ byOwner: new Map(), partial: true })));
  return {
    discovery,
    async published() {
      const { byOwner, partial } = await load();
      return { subjects: new Set(byOwner.keys()), partial };
    },
    evidence: async (person) => publicNetworkEvidence(person, discovery, evidenceRegistry, await load()),
    async names() {
      const abi = agentNameRegistryAbi;
      const root = await client.readContract({ address: registry, abi, functionName: 'rootByLabel', args: ['me'] });
      const count = Number(
        await client.readContract({ address: registry, abi, functionName: 'childCount', args: [root] }),
      );
      const people: { name: string; person: Address }[] = [];
      let partial = count > maxNames;
      // Bounded to the public personal namespace of the configured chain.
      // Read the current labels rather than relying on the indexer's last run.
      for (let offset = 0; offset < Math.min(count, maxNames); offset += 64) {
        const size = Math.min(64, Math.min(count, maxNames) - offset);
        const hashes = await client.readContract({
          address: registry,
          abi,
          functionName: 'childLabelhashesPage',
          args: [root, BigInt(offset), BigInt(size)],
        });
        if (hashes.length !== size) partial = true;
        for (let i = 0; i < hashes.length; i += 16) {
          const rows = await Promise.all(
            hashes.slice(i, i + 16).map(async (hash) => {
              const node = keccak256(concat([root, hash]));
              try {
                const [label, owner] = await Promise.all([
                  client.readContract({ address: registry, abi, functionName: 'label', args: [node] }),
                  client.readContract({ address: registry, abi, functionName: 'owner', args: [node] }),
                ]);
                const name = label.toLowerCase() + '.me';
                if (validName.test(name) && namehash(name) === node && owner !== zeroAddress)
                  return { name, person: owner.toLowerCase() as Address };
              } catch {
                partial = true;
              }
            }),
          );
          for (const row of rows) if (row) people.push(row);
        }
      }
      return { people, partial };
    },
    async records(name) {
      const values = await client.readContract({
        address: resolver,
        abi: agentNameUniversalResolverAbi,
        functionName: 'resolveStringBatch',
        args: [
          namehash(name),
          [PREDICATE_ID.displayName, PREDICATE_ID.description, PREDICATE_ID.siteUrl, PREDICATE_ID.orgRole],
        ],
      });
      if (!Array.isArray(values) || values.length !== 4 || values.some((x) => typeof x !== 'string'))
        throw Error('Public name records unavailable');
      return { displayName: values[0]!, description: values[1]!, siteUrl: values[2]!, orgRole: values[3]! };
    },
  };
}

const missingEvidence = () => ({ claims: [], partial: true });
export async function publicProfile(directory: PublicDirectory, owner: Address, name: string) {
  const [fields, evidence] = await Promise.all([
    directory.records(name),
    directory.evidence(owner).catch(missingEvidence),
  ]);
  return {
    owner,
    name,
    displayName: fields.displayName,
    description: fields.description,
    siteUrl: fields.siteUrl,
    attestations: evidence.claims,
    partial: evidence.partial,
  };
}

function normalize(value: string) {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/['’]/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
export function searchTerms(query: unknown) {
  if (typeof query !== 'string' || query.length > 128) return [];
  const terms = normalize(query.trim().replace(/\.me$/i, ''));
  return terms.replace(/ /g, '').length >= 2 ? terms.split(' ') : [];
}
function score(card: Card, terms: string[]) {
  const person = normalize(card.displayName);
  const handle = normalize(card.name.slice(0, -3));
  const text = [
    person,
    handle,
    ...[
      card.orgRole,
      card.siteUrl,
      card.description,
      ...card.details,
      ...card.attestations.flatMap((a) => [a.label, a.issuer]),
    ].map(normalize),
  ].join(' ');
  if (!terms.every((term) => text.includes(term))) return 0;
  if ([person, handle].includes(terms.join(' '))) return 4;
  if (terms.every((term) => person.split(' ').some((word) => word.startsWith(term)))) return 3;
  if (terms.every((term) => (person + ' ' + handle).includes(term))) return 2;
  return 1;
}

export async function findPublicNames(
  directory: PublicDirectory,
  naming: EthereumPorts['naming'],
  terms: string[],
  excluded: Set<string>,
) {
  // Public issuer hints only. Enrich the exact, bounded set of registered
  // names before applying any owner-specific exclusions. No search text,
  // connection data or block lists leave this agent.
  const [directoryPage, published] = await Promise.all([directory.names(), directory.published?.()]);
  let partial = directoryPage.partial || !!published?.partial;
  const facets = new Map<string, Record<string, unknown>>();
  const registered = directoryPage.people.slice(0, maxNames);
  if (registered.length < directoryPage.people.length) partial = true;
  const addresses = [...new Set(registered.map((p) => p.person))];
  for (let i = 0; i < addresses.length; i += 100) {
    const batch = addresses.slice(i, i + 100);
    try {
      const response = await directory.discovery('/lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agents: batch }),
        signal: AbortSignal.timeout(4000),
      });
      const data = response?.ok
        ? ((await response.json()) as { ok?: boolean; truncated?: boolean; results?: Record<string, unknown>[] })
        : null;
      if (data?.ok !== true || !Array.isArray(data.results)) throw Error();
      if (data.truncated) partial = true;
      for (const row of data.results) {
        const address = clean(row?.smartAgent, 42).toLowerCase();
        if (batch.includes(address as Address)) facets.set(address, row);
      }
    } catch {
      partial = true;
    }
  }
  let evidenceChecks = 0;
  const candidates: { card: Card; rank: number }[] = [];
  // Bound the number of in-flight RPCs. Only the live name records can
  // populate the public name editor. Index facets are descriptive hints.
  for (let i = 0; i < registered.length; i += 32) {
    await Promise.all(
      registered.slice(i, i + 32).map(async ({ name, person }) => {
        const row = facets.get(person) ?? {};
        const hasClaims = published?.subjects.has(person) || Number(row.validAttestations ?? row.attestations) > 0;
        const checkEvidence = hasClaims && evidenceChecks++ < maxEvidence;
        if (hasClaims && !checkEvidence) partial = true;
        const [live, proof] = await Promise.all([
          directory.records(name).catch(() => null),
          checkEvidence ? directory.evidence(person).catch(missingEvidence) : undefined,
        ]);
        if (!live || proof?.partial) partial = true;
        if (excluded.has(person)) return;
        const displayName = clean(live?.displayName, 120);
        const description = clean(live?.description);
        const siteUrl = clean(live?.siteUrl, 256);
        const orgRole = clean(live?.orgRole, 120);
        const details = [
          ...new Set(
            [row.displayName, row.description, row.skills, row.focusAreas, row.languages, row.regions]
              .flatMap((x) => (Array.isArray(x) ? x.slice(0, 12) : [x]))
              .map((x) => clean(x))
              .filter((x) => x && x !== name && x !== displayName && x !== description),
          ),
        ];
        const card = {
          name,
          person,
          displayName,
          description,
          siteUrl,
          orgRole,
          details,
          attestations: proof?.claims ?? [],
        };
        const rank = score(card, terms);
        if (rank) candidates.push({ card, rank });
      }),
    );
  }
  candidates.sort((a, b) => b.rank - a.rank || a.card.name.localeCompare(b.card.name));
  const { lookup } = ethereumNetwork({ naming });
  const verified = await Promise.all(
    candidates.slice(0, limit + 1).map(async ({ card }) => {
      if ((await lookup(card.name)) === card.person) return card;
      partial = true;
      return null;
    }),
  );
  const valid = verified.filter((row): row is Card => row !== null);
  return { matches: valid.slice(0, limit), more: valid.length > limit || candidates.length > limit + 1, partial };
}
