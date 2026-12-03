import type {MessageV1} from '@agenticprimitives/a2a/standard';
import { AP_SUBJECT_ASK_EXTENSION_URI, subjectAnswer, validateSubjectAsk, type SubjectAskV1 } from '@agenticprimitives/a2a';

const documentId = 'wanderwell-studio-provider-profile-v1';
export const studioClient = 'wanderwell-studio';

/** The only plan this relying client can submit under a person's Studio login.
 * The receiver separately verifies the organization kind and the org → person stewardship on chain. */
export function studioProfileAsk(raw: unknown, person: string, org: string): SubjectAskV1 | null {
  const parsed = validateSubjectAsk(raw);
  if (!parsed.ok || person.toLowerCase() === org.toLowerCase()) return null;
  const ask = parsed.ask;
  if (
    ask.asker.agent.toLowerCase() !== person.toLowerCase() ||
    ask.asker.credential.kind !== 'home-session' ||
    ask.asker.presented?.length !== 1 ||
    ask.route ||
    ask.continue
  )
    return null;
  const grant = ask.asker.presented[0] as { delegator?: string; delegate?: string } | null;
  if (
    String(grant?.delegator).toLowerCase() !== org.toLowerCase() ||
    String(grant?.delegate).toLowerCase() !== person.toLowerCase()
  )
    return null;
  const { capability, args } = ask.request;
  if (args.id !== documentId) return null;
  if (capability === 'library.file.read') return Object.keys(args).length === 1 ? ask : null;
  if (
    capability !== 'library.file.save' ||
    Object.keys(args).length !== 7 ||
    args.name !== 'Business profile.jsonld' ||
    args.folder !== 'Wanderwell Studio' ||
    args.kind !== 'json-ld' ||
    args.contentType !== 'application/ld+json' ||
    args.accessPolicy !== 'private' ||
    typeof args.text !== 'string' ||
    args.text.length > 12000
  )
    return null;
  try {
    const doc = JSON.parse(args.text);
    if (doc?.['@id'] !== 'did:pkh:eip155:34348:' + org.toLowerCase() + '#studio-profile') return null;
  } catch {
    return null;
  }
  return ask;
}

/** Ordinary harness replies can include other run summaries and a missing-document diagnostic listing
 * neighboring titles. A record-scoped app receives only this operation's receipt. */
type LibraryRow = {
  owner?: unknown;
  read?: boolean;
  saved?: boolean;
  refused?: unknown;
  publicOnly?: boolean;
  offered?: boolean;
  file?: { id?: string; accessPolicy?: string; version?: number };
  text?: string;
  truncated?: boolean;
  effectiveAccessPolicy?: string;
};
type LibraryEnvelope = {
  subjectAnswer?: {
    agent?: string;
    inResponseTo?: Partial<SubjectAskV1['correlation']>;
    outcome?: string;
    result?: LibraryRow;
    run?: { runRef?: string };
  };
  reply?: { results?: { toolId: string; result: LibraryRow }[] };
};
export function studioProfileReply(raw: unknown, ask: SubjectAskV1, org: string) {
  const envelope = raw as LibraryEnvelope | null;
  const answer = envelope?.subjectAnswer;
  const correlation = ask.correlation;
  const refuse = {
    ok: false,
    error: 'The organization could not authorize or verify the private Studio profile operation.',
  };
  if (
    answer?.agent?.toLowerCase() !== org.toLowerCase() ||
    !(['operationId', 'runRef', 'stepRef'] as const).every((k) => answer.inResponseTo?.[k] === correlation[k])
  )
    return refuse;
  const op = ask.request.capability;
  const row = envelope?.reply?.results?.find((r: { toolId: string }) => r.toolId === op)?.result ?? answer.result;
  if (!row || String(row.owner).toLowerCase() !== org.toLowerCase() || row.publicOnly || row.offered === false)
    return refuse;
  let result;
  if (
    op === 'library.file.read' &&
    row.read === false &&
    String(row.refused).startsWith('no document named "' + documentId + '" in this Library')
  ) {
    result = { owner: org, read: false, refused: 'no document named "' + documentId + '" in this Library' };
  } else if (answer.outcome === 'answer' && row.file?.id === documentId && row.file?.accessPolicy === 'private') {
    const file = { id: documentId, accessPolicy: 'private', version: row.file.version };
    if (op === 'library.file.read' && row.read === true)
      result = { owner: org, file, read: true, text: row.text, truncated: row.truncated };
    if (op === 'library.file.save' && row.saved === true && row.effectiveAccessPolicy === 'private')
      result = { owner: org, file, saved: true, effectiveAccessPolicy: 'private' };
  }
  if (!result) return refuse;
  return {
    ok: true,
    subjectAnswer: subjectAnswer({
      agent: org.toLowerCase() as `0x${string}`,
      inResponseTo: {
        operationId: correlation.operationId,
        runRef: correlation.runRef,
        stepRef: correlation.stepRef,
      },
      outcome: 'answer',
      said: 'Studio profile request completed.',
      result,
      run: { runRef: answer.run?.runRef ?? correlation.runRef, receipts: [] },
    }),
    reply: { kind: 'answer', text: 'Studio profile request completed.', results: [{ toolId: op, result }] },
  };
}

/** The executor holds the live request. The A2A task history keeps only its receipt and goal. */
export function studioProfileHistory(message:MessageV1):MessageV1 {
  const ask = message.metadata?.[AP_SUBJECT_ASK_EXTENSION_URI] as Partial<SubjectAskV1> | undefined;
  if (ask?.request?.args?.id !== documentId) return message;
  const {metadata: _metadata, extensions: _extensions, ...entry} = message;
  return entry;
}
