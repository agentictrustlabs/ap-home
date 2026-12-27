'use client';
// The reads Today (398 §4.2) and the attention model (§5.5) share: the runs parked on an agent, its schedule, the
// vocabulary its playbook offers, and its Library's artifacts. One hook, so the first page and the Messages filters
// never disagree about what is waiting.
import { useEffect, useRef, useState } from 'react';
import type { Address } from '@agenticprimitives/types';
import { fetchParkedRuns, listTriggers, homeVocabulary, listRunRecords, type ParkedRun, type TriggerRow, type AskVocabularyEntry, type RunRecordRow } from './ask';
import type { TodayArtifact } from './today';
import type { RunStateV1 } from './run-state';
import type { DelegationWire } from '../lib/delegation';
import { vaultReadWithDelegation } from '../lib/vault-client';
import { readHeldAgentCatalog } from './held-agent-library';
import { peekSnapshot, mergeSnapshot } from '../lib/snapshot';

type ReadKey = 'runs' | 'triggers' | 'vocabulary' | 'records' | 'artifacts';
/** What each read last answered for one agent — a read that has never answered (or failed) has no field. */
interface TodaySnapshot { runs?: NonNullable<TodayReads['parked']>; triggers?: TriggerRow[]; vocabulary?: AskVocabularyEntry[]; records?: RunRecordRow[]; artifacts?: TodayArtifact[] }
const ALL_OUT: Record<ReadKey, boolean> = { runs: true, triggers: true, vocabulary: true, records: true, artifacts: true };
/** A read is still OUT (skeleton) only when it has no last answer to show. */
const pendingFor = (s: TodaySnapshot | undefined): Record<ReadKey, boolean> =>
  ({ runs: !s?.runs, triggers: !s?.triggers, vocabulary: !s?.vocabulary, records: !s?.records, artifacts: !s?.artifacts });

/**
 * An agent the person HOLDS (a service, a persona): its Library is read from its own vault over the stewardship
 * delegation, the way its Records page reads it (see `held-agent-library.ts`). `loaded` false = the managed-agents
 * list is still out, so the artifacts read waits rather than answering "empty".
 */
export interface HeldLibrarySource { loaded: boolean; delegation: DelegationWire | null }

export type ReadFailures = Partial<Record<'runs' | 'triggers' | 'vocabulary' | 'artifacts' | 'records', string>>;

export interface TodayReads {
  parked: Array<ParkedRun & { state?: RunStateV1 }> | null;
  /** Spec 398 §6.3 — a read that failed is SAID, never rendered as an empty list: which read, and why. */
  failed: ReadFailures;
  /** Which reads are still out — the section shows a skeleton until its read answers. */
  pending: Record<'runs' | 'triggers' | 'vocabulary' | 'records' | 'artifacts', boolean>;
  triggers: TriggerRow[];
  vocabulary: AskVocabularyEntry[];
  artifacts: TodayArtifact[];
  /** The agent's run records — each with its bill (396), for Today's cost line (§5.4). */
  records: RunRecordRow[];
  /** Drop a run the person just stopped — the runtime dropped its checkpoint. */
  dropRun: (runRef: string) => void;
}

export function useTodayReads(token: string | undefined, addressee: string | null, libraryScope: 'person' | 'other', held?: HeldLibrarySource): TodayReads {
  // FIRST PAINT FROM THE LAST ANSWER (`lib/snapshot.ts`): a workspace this tab has already read shows what it read,
  // at once, and every read below still goes out and replaces it. Only a read with no last answer shows a skeleton.
  const keyOf = (hk: string) => (token && addressee ? `today|${token}|${addressee.toLowerCase()}|${libraryScope}|${hk}` : null);
  const heldKey = !held ? 'none' : !held.loaded ? 'loading' : held.delegation ? `wire:${held.delegation.delegator}:${held.delegation.delegate}` : 'no-wire';
  const [first] = useState(() => peekSnapshot<TodaySnapshot>(keyOf(heldKey)));
  const [parked, setParked] = useState<TodayReads['parked']>(first?.runs ?? null);
  const [triggers, setTriggers] = useState<TriggerRow[]>(first?.triggers ?? []);
  const [vocabulary, setVocabulary] = useState<AskVocabularyEntry[]>(first?.vocabulary ?? []);
  const [artifacts, setArtifacts] = useState<TodayArtifact[]>(first?.artifacts ?? []);
  const [records, setRecords] = useState<RunRecordRow[]>(first?.records ?? []);
  const [failed, setFailed] = useState<ReadFailures>({});
  /** Which reads are still OUT — a section shows a skeleton, never an empty state, while its read is pending. */
  const [pending, setPending] = useState<Record<ReadKey, boolean>>(() => (first ? pendingFor(first) : ALL_OUT));
  const snapKeyRef = useRef<string | null>(null);
  // A held agent's delegation rides a ref and its STATE keys the effect, so a re-render that rebuilds the same
  // delegation object does not re-run every read.
  const heldRef = useRef<HeldLibrarySource | undefined>(held);
  heldRef.current = held;
  useEffect(() => {
    if (!token || !addressee) return;
    let live = true;
    const why = (e: unknown) => (e instanceof Error ? e.message : String(e)) || 'unreachable';
    const fail = (k: keyof ReadFailures, e: unknown) => { if (live) setFailed((f) => ({ ...f, [k]: why(e) })); };
    setFailed({});
    // THIS agent's last answer, or nothing — never the previous workspace's rows under the next one's name.
    const key = keyOf(heldKey);
    snapKeyRef.current = key;
    const snap = peekSnapshot<TodaySnapshot>(key);
    setParked(snap?.runs ?? null); setTriggers(snap?.triggers ?? []); setVocabulary(snap?.vocabulary ?? []);
    setArtifacts(snap?.artifacts ?? []); setRecords(snap?.records ?? []);
    setPending(pendingFor(snap));
    const keep = (patch: TodaySnapshot) => mergeSnapshot<TodaySnapshot>(key, patch);
    const done = (k: keyof typeof pending) => { if (live) setPending((p) => ({ ...p, [k]: false })); };
    void fetchParkedRuns({ token }, addressee as Address).then((rs) => { keep({ runs: rs as NonNullable<TodayReads['parked']> }); if (live) setParked(rs as TodayReads['parked']); }).catch((e) => { fail('runs', e); if (live) setParked((p) => p ?? []); }).finally(() => done('runs'));
    void listTriggers({ token }, addressee as Address).then((ts) => { keep({ triggers: ts }); if (live) setTriggers(ts); }).catch((e) => fail('triggers', e)).finally(() => done('triggers'));
    void homeVocabulary(addressee).then((v) => { keep({ vocabulary: v }); if (live) setVocabulary(v); }).catch((e) => fail('vocabulary', e)).finally(() => done('vocabulary'));
    void listRunRecords({ token }, addressee as Address).then((r) => { keep({ records: r.records }); if (live) setRecords(r.records); }).catch((e) => fail('records', e)).finally(() => done('records'));
    type LibraryRow = { id: string; name: string; kind?: string; folder?: string; createdAt?: number; version?: number; isFolder?: boolean };
    const toToday = (rows: LibraryRow[]): TodayArtifact[] =>
      rows.filter((a) => !a.isFolder && typeof a.createdAt === 'number').map((a) => ({ id: a.id, name: a.name, createdAt: a.createdAt as number, ...(a.kind ? { kind: a.kind } : {}), ...(a.folder ? { folder: a.folder } : {}), ...(a.version ? { version: a.version } : {}) }));
    const h = heldRef.current;
    if (h) {
      // A HELD agent: its own vault, over the stewardship delegation (the Records page's read).
      if (!h.loaded) return () => { live = false; }; // still resolving the delegation — the panel keeps its skeleton
      if (!h.delegation) { fail('artifacts', 'no stewardship delegation on this agent — Home cannot read its Library'); done('artifacts'); }
      else {
        void readHeldAgentCatalog(h.delegation, vaultReadWithDelegation)
          .then((rows) => { const a = toToday(rows); keep({ artifacts: a }); if (live) setArtifacts(a); })
          .catch((e) => fail('artifacts', e))
          .finally(() => done('artifacts'));
      }
      return () => { live = false; };
    }
    const scopeQ = libraryScope === 'person' ? '' : `?org=${addressee}`;
    void fetch(`/connect/library${scopeQ}`, { headers: { authorization: `Bearer ${token}` } })
      .then((r) => { if (!r.ok) throw new Error(`the Library answered ${r.status}`); return r.json(); })
      .then((b: { artifacts?: LibraryRow[] }) => {
        const a = toToday(b.artifacts ?? []);
        keep({ artifacts: a });
        if (live) setArtifacts(a);
      })
      .catch((e) => fail('artifacts', e))
      .finally(() => done('artifacts'));
    return () => { live = false; };
  }, [token, addressee, libraryScope, heldKey]);
  // A run just finished (in Ask, or by Continue on a card here): what was waiting may not be any more. Read again only
  // what a run changes. The rows already shown stay until the answer is in, and an answer for an agent the person has
  // since left is dropped.
  useEffect(() => {
    if (!token || !addressee) return;
    const key = keyOf(heldKey);
    let live = true;
    const onDone = () => {
      const again = <T,>(k: 'runs' | 'records', read: Promise<T>, put: (v: T) => void) => void read
        .then((v) => { if (live) { put(v); setFailed(({ [k]: _was, ...rest }) => rest); } })
        .catch((e) => { if (live) setFailed((f) => ({ ...f, [k]: (e instanceof Error ? e.message : String(e)) || 'unreachable' })); });
      again('runs', fetchParkedRuns({ token }, addressee as Address), (rs) => { mergeSnapshot<TodaySnapshot>(key, { runs: rs as NonNullable<TodayReads['parked']> }); setParked(rs as TodayReads['parked']); });
      again('records', listRunRecords({ token }, addressee as Address), (r) => { mergeSnapshot<TodaySnapshot>(key, { records: r.records }); setRecords(r.records); });
    };
    window.addEventListener('ap:ask-done', onDone);
    return () => { live = false; window.removeEventListener('ap:ask-done', onDone); };
  }, [token, addressee, libraryScope, heldKey]);
  return { parked, triggers, vocabulary, artifacts, records, failed, pending, dropRun: (runRef) => setParked((p) => {
    const next = (p ?? []).filter((r) => r.runRef !== runRef);
    mergeSnapshot<TodaySnapshot>(snapKeyRef.current, { runs: next });
    return next;
  }) };
}
