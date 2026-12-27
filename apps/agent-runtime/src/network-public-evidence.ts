// Public directory evidence only. Personal vault records, social paths and
// the profile's permission to share something with a peer are separate.
import { getCapabilityDefinition } from '@agenticprimitives/capability-claims';
import type { DiscoveryFetch } from '@agenticprimitives/context';
import { personalAssertion, publicationRegistry } from '@ap-home/shared/myorgwallet-publication';
import type { EthereumPorts } from 'ap-network/ethereum';
import {
  parseAbiItem,
  type PublicClient,
  keccak256,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem';
import { trustGraphReadV2 } from './engagement-trust.js';

const digest = (text: string) => keccak256(toBytes(text));
const evidence = digest('EvidenceCredential');
const endorsement = digest('CapabilityEndorsementCredential');
const limit = 5;
const word = (x: unknown): x is Hex => typeof x === 'string' && /^0x[0-9a-f]{64}$/i.test(x) && x !== zeroHash;
type Registry = NonNullable<EthereumPorts['registry']>;
type Claim = { ref: string; issuer: string; label: string };

// The public graph can lag a publication or omit older events. Check a
// bounded window from the pinned public registry as well. No private graph,
// member IDs or user queries are sent to this log reader.
const publishedEvent = parseAbiItem(
  'event Attested(address indexed subject, address indexed issuer, bytes32 indexed credentialType, bytes32 uid)',
);
type Published = { uid: Hex; issuer: Address; credentialType: Hex };
type Observed = { byOwner: Map<Address, Published[]>; partial: boolean };
const first = 149504n; // First block of the deployed registry on chain 34348.
export async function recentPublications(
  client: Pick<PublicClient, 'getChainId' | 'getBlockNumber' | 'getLogs'>,
): Promise<Observed> {
  const byOwner = new Map<Address, Published[]>();
  const [chain, head] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
  if (chain !== 34348 || head < first) throw Error('Public registry unavailable');
  const start = head - first >= 100000n ? head - 99999n : first;
  let partial = start > first;
  for (let tip = head; tip >= start; tip -= 20000n) {
    const reads = [];
    for (let toBlock = tip; toBlock >= start && toBlock > tip - 20000n; toBlock -= 5000n) {
      reads.push(
        client.getLogs({
          address: publicationRegistry,
          event: publishedEvent,
          strict: true,
          fromBlock: toBlock - 4999n < start ? start : toBlock - 4999n,
          toBlock,
          args: { credentialType: [evidence, endorsement] },
        }),
      );
    }
    for (const logs of await Promise.all(reads)) {
      for (const log of logs.reverse()) {
        const { subject, issuer, credentialType, uid } = log.args;
        const owner = subject.toLowerCase() as Address;
        const signer = issuer.toLowerCase() as Address;
        if ((signer === owner ? evidence : endorsement) !== credentialType.toLowerCase() || !word(uid)) continue;
        const entries = byOwner.get(owner) ?? [];
        if (entries.length >= limit) {
          partial = true;
          continue;
        }
        entries.push({ issuer: signer, credentialType, uid });
        byOwner.set(owner, entries);
      }
    }
  }
  return { byOwner, partial };
}

// MyOrgWallet publishes the *holder's* assertion of a credential digest.
// Release the category only. No affiliations, names of services, contact
// details or inference that the underlying document has been verified.
const wallet = new Map(
  Object.entries({
    IndividualIdentityCredential: 'Individual identity',
    IndividualAccountCredential: 'Individual account',
    SocialAccountCredential: 'Social account',
    EmailCredential: 'Email',
    PhoneCredential: 'Phone',
    WebsiteCredential: 'Website',
    DomainRegistrationCredential: 'Domain registration',
    NameRegistrationCredential: 'Name registration',
    CapabilityEndorsementCredential: 'Capability endorsement',
  }).map(([type, title]) => [digest('myorgwallet/' + type), { type, label: title + ' · owner-published' }]),
);

// An endorsement only names a capability when the owner publicly declares
// that exact ID and the signed schema matches it. Use the catalog title.
async function declaredCapabilities(owner: Address, discovery: DiscoveryFetch) {
  const response = await discovery('/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agents: [owner] }),
    signal: AbortSignal.timeout(4000),
  });
  const body = response?.ok
    ? ((await response.json()) as {
        ok?: boolean;
        truncated?: boolean;
        results?: { smartAgent?: string; capabilityIds?: unknown }[];
      })
    : null;
  const row = body?.results?.[0];
  if (
    body?.ok !== true ||
    body.truncated === true ||
    !Array.isArray(body.results) ||
    body.results.length !== 1 ||
    row?.smartAgent?.toLowerCase() !== owner ||
    !Array.isArray(row.capabilityIds)
  )
    return null;
  const labels = new Map<Hex, string>();
  for (const id of row.capabilityIds) {
    const definition = typeof id === 'string' && getCapabilityDefinition(id);
    if (definition) labels.set(digest(id), definition.title + ' · capability endorsement');
  }
  return labels;
}

/** Check just the supported public claims in Town's bounded lookback window.
 * The index proposes UIDs. The pinned registry establishes current standing. */
export async function publicNetworkEvidence(
  person: Address,
  discovery: DiscoveryFetch,
  registry: Registry,
  logs?: Observed,
): Promise<{ claims: Claim[]; partial: boolean }> {
  const owner = person.toLowerCase() as Address;
  if (!/^0x[0-9a-f]{40}$/.test(owner) || owner === zeroAddress) return { claims: [], partial: true };
  const { attestations, coverage } = await trustGraphReadV2(
    (path) => discovery(path, { method: 'GET', signal: AbortSignal.timeout(4000) }),
    owner,
    owner,
  );
  let partial = logs?.partial === true || coverage.attestations.availability !== 'available';
  const active = attestations.filter(
    (a) =>
      a.markedValid &&
      word(a.uid) &&
      word(a.schemaId) &&
      a.issuer &&
      a.issuer !== zeroAddress &&
      (a.issuer === owner
        ? a.credentialType?.toLowerCase() === evidence && wallet.has(a.schemaId)
        : a.credentialType?.toLowerCase() === endorsement),
  );
  const seen = new Set(active.map((a) => a.uid));
  for (const event of logs?.byOwner.get(owner) ?? []) {
    if (seen.has(event.uid)) continue;
    active.push({ ...event, schemaId: null, issuedEpochBucket: null, markedValid: true });
    seen.add(event.uid);
  }
  const labels = active.some((a) => a.issuer !== owner)
    ? await declaredCapabilities(owner, discovery).catch(() => null)
    : new Map<Hex, string>();
  const selected = active.filter((a) => a.issuer === owner || !a.schemaId || labels?.has(a.schemaId));
  if (!labels || selected.length > limit) partial = true;
  const rows = await Promise.all(
    selected.slice(0, limit).map(async (a): Promise<Claim | null> => {
      const ref = a.uid as Hex;
      const issuer = a.issuer!;

      try {
        const row = await registry.getAttestation(ref);
        if (
          !row ||
          row.uid.toLowerCase() !== ref ||
          row.subject.toLowerCase() !== owner ||
          row.issuer.toLowerCase() !== issuer ||
          (a.schemaId && row.schemaId.toLowerCase() !== a.schemaId) ||
          row.credentialType.toLowerCase() !== a.credentialType?.toLowerCase()
        ) {
          partial = true;
          return null;
        }
        if (
          row.party2 !== zeroAddress ||
          row.bilateralConsentRef !== zeroHash ||
          row.refUID !== zeroHash ||
          row.revocationEpochBucket !== 0n ||
          ('offchainCredentialStatusList' in row && row.offchainCredentialStatusList !== zeroHash)
        )
          return null;
        const schema = row.schemaId.toLowerCase() as Hex;
        let label = labels?.get(schema);
        if (issuer === owner) {
          const badge = wallet.get(schema);
          if (!badge) return null;
          // Recompute the wallet publication UID using its digest as the salt.
          if (
            !('credentialHash' in row) ||
            !word(row.credentialHash) ||
            personalAssertion({ person: owner, hash: row.credentialHash, type: badge.type }).uid !== ref
          )
            return null;
          label = badge.label;
        }
        if (!label || (await registry.isValid(ref)) !== true) return null;
        return { ref, issuer, label };
      } catch {
        partial = true;
        return null;
      }
    }),
  );
  return { claims: rows.filter((c): c is Claim => c !== null), partial };
}
