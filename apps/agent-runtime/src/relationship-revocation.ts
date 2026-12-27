// Selection for spec 410 §8. A digest names the generation as well as the parties
// and kind. A pair is only a discovery aid for the existing membership departure UI.
import {
  RELATIONSHIP_CREDENTIAL_PREFIX, relationshipCredentialRecordType, verifyRelationshipCredential,
  type RelationshipCredentialV1, type SignatureCheck,
} from '@agenticprimitives/agent-relationships';
import type { Hex } from 'viem';

export interface RevocationTarget {
  credential?: string;
  subject?: string;
  object?: string;
  kind?: string;
  unilateral?: 'subject' | 'object';
}
type TargetResult =
  | { ok: true; credential: RelationshipCredentialV1; digest: Hex }
  | { ok: false; status: 400 | 403 | 404 | 409 | 503; error: string };

const address = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-f]{40}$/i.test(s);
const unavailable = { ok: false, status: 503, error: 'The credential inventory could not be read completely.' } as const;
const missing = { ok: false, status: 404, error: 'No matching credential in the holder’s vault.' } as const;
const ambiguous = { ok: false, status: 409, error: 'Choose the exact relationship credential by digest.' } as const;

/** The caller has already established authority over holder. Never return a body to that caller's browser. */
export async function revocationTarget(
  mode: 'preview' | 'submit', holder: string, input: RevocationTarget,
  ports: {
    chainId: number;
    survey: () => Promise<unknown>;
    read: (holder: string, key: string) => Promise<{ok: boolean; data: unknown}>;
    verify: SignatureCheck;
  },
): Promise<TargetResult> {
  const { credential: digest, subject, object, kind, unilateral } = input;
  if (unilateral !== undefined && unilateral !== 'subject' && unilateral !== 'object')
    return { ok: false, status: 400, error: 'Choose the signing party.' };
  if (digest !== undefined && (typeof digest !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(digest)))
    return { ok: false, status: 400, error: 'The credential digest is invalid.' };
  if (mode === 'submit' && !digest)
    return { ok: false, status: 400, error: 'Submit the credential digest returned by the preview.' };
  if (subject !== undefined || object !== undefined || !digest) {
    if (!address(subject) || !address(object) || (holder !== subject.toLowerCase() && holder !== object.toLowerCase()))
      return { ok: false, status: 400, error: 'The holder must be one of the specified parties.' };
  }
  let keys: string[];
  if (digest) {
    keys = [relationshipCredentialRecordType(digest as Hex)];
  } else {
    const survey = await ports.survey().catch(() => null) as { records?: {recordType: string}[]; count?: number } | null;
    if (!Array.isArray(survey?.records) || (survey.count !== undefined && survey.count !== survey.records.length) ||
        survey.records.some(r => typeof r?.recordType !== 'string')) return unavailable;
    keys = survey.records.map(r => r.recordType).filter(k => k.startsWith(RELATIONSHIP_CREDENTIAL_PREFIX));
  }
  let selected: RelationshipCredentialV1 | undefined;
  let key: string | undefined;
  for (const k of keys) {
    const read = await ports.read(holder, k).catch(() => null);
    if (!read?.ok) return unavailable;
    const record = read.data as (RelationshipCredentialV1 & { voided?: unknown }) | null;
    if (!record) return digest ? missing : unavailable;
    if (record.type !== 'ap.relationship-credential.v1' || !address(record.subject) || !address(record.object)) return unavailable;
    if (record.voided !== undefined || (subject && record.subject.toLowerCase() !== subject.toLowerCase()) ||
        (object && record.object.toLowerCase() !== object.toLowerCase()) || (kind !== undefined && kind !== record.kind)) continue;
    if (selected) return ambiguous;
    selected = record;
    key = k;
  }
  if (!selected) return missing;
  if (![selected.subject.toLowerCase(),selected.object.toLowerCase()].includes(holder))
    return { ok: false, status: 403, error: 'The holder is not a party of this credential.' };
  // Never let a legacy membership departure select a lone charter or stewardship.
  if (!digest && kind === undefined && selected.kind !== 'has-member') return ambiguous;
  const checked = await verifyRelationshipCredential(selected, ports.verify, { chainId: ports.chainId }).catch(() => null);
  if (!checked?.ok) return { ok: false, status: 403, error: 'The credential in this vault could not be verified.' };
  if (key !== relationshipCredentialRecordType(checked.digest))
    return { ok: false, status: 409, error: 'The credential does not match the requested digest.' };
  return { ok: true, credential: selected, digest: checked.digest };
}
