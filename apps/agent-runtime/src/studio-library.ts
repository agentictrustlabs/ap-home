import {decodeLibraryText} from './library-tools.js';
import {studioOwnerOperations} from './studio-operations.js';
import type {MessageV1} from '@agenticprimitives/a2a/standard';
import { AP_SUBJECT_ASK_EXTENSION_URI, subjectAnswer, validateSubjectAsk, type SubjectAskV1 } from '@agenticprimitives/a2a';

import { studioProfileId as documentId, studioProfilePageSize, studioProfileLimit } from './studio-calendar.js';
export { studioProfilePageSize, studioProfileLimit };
export const studioClient = 'wanderwell-studio';

// Only the two ends of the same in-isolate, authenticated harness request share this receiver.
// The extra bytes never enter a generic tool result, run trace, task store, or another request.
export const studioReadCapture = Symbol('studio-private-profile-read');
type RecordReader = (owner:string, key:string)=>Promise<unknown>;
export function studioProfileCapture(org:string) {
  const owner = org.toLowerCase();
  let artifact: {id?:unknown;version?:unknown;accessPolicy?:unknown;bytesB64?:unknown}|undefined;
  return {
    observe(read:RecordReader):RecordReader {
      return async (subject,key) => {
        const record = await read(subject,key);
        if (subject.toLowerCase() === owner && key === 'content.artifact.' + documentId && record && typeof record === 'object')
          artifact = record;
        return record;
      };
    },
    remainder(row:LibraryRow):string|undefined {
      // Older, catalog-only documents can still be paged through the ordinary Library receipt.
      if (row.read !== true || row.truncated !== true || !artifact || artifact.bytesB64 === undefined) return;
      if (String(row.owner).toLowerCase() !== owner || row.file?.id !== documentId || row.file.accessPolicy !== 'private' ||
          (row.offset ?? 0) !== 0 || typeof row.text !== 'string' || row.text.length !== studioProfilePageSize ||
          typeof row.chars !== 'number' || !Number.isSafeInteger(row.chars) || row.chars <= studioProfilePageSize ||
          row.chars > studioProfileLimit || !Number.isSafeInteger(row.file.version) || Number(row.file.version) < 1 ||
          artifact.id !== documentId || artifact.version !== row.file.version || artifact.accessPolicy !== 'private' ||
          typeof artifact.bytesB64 !== 'string' || artifact.bytesB64.length > 4 * studioProfileLimit)
        throw new Error('The private Studio profile artifact did not match its Library receipt.');
      const text = decodeLibraryText(artifact.bytesB64);
      if (text.length !== row.chars || !text.startsWith(row.text))
        throw new Error('The private Studio profile revision changed while reading. Reload it.');
      return text.slice(row.text.length);
    }
  };
}
export type StudioReadRequest = Request & { [studioReadCapture]?: ReturnType<typeof studioProfileCapture> };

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
  if (capability === 'library.file.read') {
    if(Object.keys(args).length===1) return ask;
    return Object.keys(args).length===2 && typeof args.offset==='number' && Number.isSafeInteger(args.offset) &&
      args.offset>=0 && args.offset<studioProfileLimit ? ask : null;
  }
  if (
    capability !== 'library.file.save' ||
    Object.keys(args).length !== 7 ||
    args.name !== 'Business profile.jsonld' ||
    args.folder !== 'Wanderwell Studio' ||
    args.kind !== 'json-ld' ||
    args.contentType !== 'application/ld+json' ||
    args.accessPolicy !== 'private' ||
    typeof args.text !== 'string' ||
    args.text.length > studioProfileLimit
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
  chars?: unknown; offset?: unknown;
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
    if (op === 'library.file.read' && row.read === true && typeof row.text==='string') {
      const offset=Number(ask.request.args.offset ?? 0);
      const chars=row.chars ?? (offset===0 && row.truncated!==true ? row.text.length : undefined);
      if(typeof chars!=='number'||!Number.isSafeInteger(chars)||chars<1||chars>studioProfileLimit||
        offset>=chars||(row.offset??0)!==offset || row.text.length!==Math.min(studioProfilePageSize,chars-offset) ||
        (row.truncated!==undefined && typeof row.truncated!=='boolean') || (row.truncated===true)!==(offset+row.text.length<chars)) return refuse;
      result = {owner:org,file,read:true,text:row.text,truncated:row.truncated===true,chars,...(offset?{offset}:{})};
    }
    if (op === 'library.file.save' && row.saved === true && row.effectiveAccessPolicy === 'private')
      result = { owner: org, file, saved: true, effectiveAccessPolicy: 'private' };
  }
  if (!result) return refuse;
  if (op === 'library.file.read' && !ask.request.args.offset)
    result = { ...result, profileCharacterLimit: studioProfileLimit };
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

export function studioClosureReceipt(org:string,row:Record<string,unknown>) {
  const result=row.result as {version?:unknown;closures?:unknown;bookingService?:unknown;overview?:{pending?:unknown;events?:unknown}}|undefined;
  if(!result || String(row.owner).toLowerCase()!==org.toLowerCase() || row.error ||
    typeof result.version!=="number" || !Number.isSafeInteger(result.version) || result.version<0 || !Array.isArray(result.closures)) return null;
  const events=new Set<string>();
  const closures:{event:string;at:string;affected:number}[]=[];
  for(const item of result.closures) {
    if(!item || typeof item.event!=="string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(item.event) ||
       typeof item.at!=="string" || !Number.isFinite(Date.parse(item.at)) || new Date(item.at).toISOString()!==item.at ||
       !Number.isSafeInteger(item.affected) || item.affected<0 || events.has(item.event)) return null;
    events.add(item.event);
    closures.push({event:item.event,at:item.at,affected:item.affected});
  }
  if (result.bookingService === false) return {version:result.version,closures,bookingService:false};
  if (result.overview === undefined) return {version:result.version,closures};
  const {pending,events:counts} = result.overview ?? {};
  const count = (value:unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (!count(pending) || !counts || typeof counts !== 'object' || Array.isArray(counts)) return null;
  const safeEvents:Record<string,{bookings:number;spots:number}> = {};
  for (const [id,row] of Object.entries(counts)) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) || !row || !count(row.bookings) || !count(row.spots)) return null;
    safeEvents[id] = {bookings:row.bookings,spots:row.spots};
  }
  return {version:result.version,closures,overview:{pending,events:safeEvents}};
}

/** The executor holds the live request. The A2A task history keeps only its receipt and goal. */
export function studioProfileHistory(message:MessageV1):MessageV1 {
  const ask = message.metadata?.[AP_SUBJECT_ASK_EXTENSION_URI] as Partial<SubjectAskV1> | undefined;
  if (ask?.request?.args?.id !== documentId && !studioOwnerOperations.has(ask?.request?.capability ?? '')) return message;
  const {metadata: _metadata, extensions: _extensions, ...entry} = message;
  return entry;
}
