'use client';
// TODAY — spec 398 §4.2, the first page of every workspace. Outcome-led, in a FIXED order: decisions awaiting me →
// active goals → recent artifacts → routine exceptions → one suggested next act. Nothing here executes: an approval is
// signed where approvals are signed. The assembly is `src/home/today.ts` (pure, table-tested); this component fetches
// and renders on the UI system v2: a strip of the day's numbers, then one PANEL per block, each in ONE state — a
// skeleton while its read is out, the rows once it answered, a fact when there is nothing, the failed read named.
import { ReservedEstateMember } from './ReservedEstateMember';
import { useMemo, type ComponentProps, type ReactNode } from 'react';
import type { Address } from '@agenticprimitives/types';
import { useSession } from '../../context/session';
import { assembleToday, type Today, type TodayItem } from '../../home/today';
import { useTodayReads, type HeldLibrarySource } from '../../home/use-today-inputs';
import { useManagedAgents } from './ManagedAgents';
import type { DelegationWire } from '../../lib/delegation';
import { useMyWork } from './work/useWork';
import { RunControls } from './runs/RunControls';
import { workspaceHref, type WorkspaceScope, workspaceAgent } from '../../lib/workspace';
import { List, Row, Panel, Stats, Stat, relativeLabel, type PanelState } from '../../ui';
import { TodayCalendar } from './TodayCalendar';
import { TodayMemory } from './TodayMemory';
import { StewardInvitationsCard } from './StewardInvitationsCard';
import { StatePill } from './StatePill';
import { AlertIcon, ActivityIcon, ClockIcon, FileIcon, RepeatIcon, SparkIcon } from './today-icons';

const RECENT_DAYS = 7;

type CardCtx = { token: string; addressee: Address; onCanceled: (runRef: string) => void };

function ItemRow({ item, ctx, cta }: { item: TodayItem; ctx?: CardCtx; cta?: string }) {
  const href = item.href ?? (item.askSeed ? `/ask?seed=${encodeURIComponent(item.askSeed)}` : undefined);
  const side = (
    <>
      {item.state && <StatePill state={item.state} {...(item.native ? { native: item.native } : {})} compact />}
      {item.at && <span className="ui-row-time" title={new Date(item.at).toLocaleString()}>{relativeLabel(item.at)}</span>}
      {item.runRef && ctx && <RunControls token={ctx.token} addressee={ctx.addressee} runRef={item.runRef} compact {...(item.unsettled ? { unsettled: true } : {})} onCanceled={() => ctx.onCanceled(item.runRef!)} />}
      {cta && href && !item.runRef && <a className="ui-btn ui-btn--secondary ui-btn--sm" href={href}>{cta}</a>}
    </>
  );
  // a row with a control on it is not itself a link (a button inside an anchor is two clicks fighting): the title links
  return item.runRef || cta
    ? <Row title={item.title} meta={item.detail} side={side} {...(href ? { titleHref: href } : {})} testId="today-card" />
    : <Row title={item.title} meta={item.detail} side={side} {...(href ? { href } : {})} testId="today-card" />;
}

function stateOf(loading: boolean, failed: string | undefined, count: number): PanelState {
  if (loading) return 'loading';
  if (failed) return 'unknown';
  return count ? 'ready' : 'empty';
}

/** Which agent Today is ABOUT: the person's own, one of their other names, or the workspace's org / service. */
function addresseeOf(scope: WorkspaceScope, self: string | null | undefined): string | null {
  if (scope.kind === 'person') return self ? self.toLowerCase() : null;
  return workspaceAgent(scope, self ?? '') || null;
}

type TodayProps = { scope: WorkspaceScope; children?: ReactNode };

export function TodayView(props: TodayProps) {
  const { reserved, session } = useSession();
  // Keep the layout and all supported links. A reserved session cannot
  // mount hooks that read workspaces, invite stewards or run the harness.
  if (reserved) return props.scope.kind === 'person' ? <><ReservedEstateMember session={reserved} summary /><TodayPanels scope={props.scope} /></> : null;
  return session ? <ConnectedToday {...props} /> : null;
}

function ConnectedToday({ scope, children }: TodayProps) {
  const activity = useActivity(scope);
  return <TodayPanels scope={scope} activity={activity}>{children}</TodayPanels>;
}

function useActivity(scope: WorkspaceScope) {
  const { session, agentAddress } = useSession();
  const addressee = addresseeOf(scope, agentAddress);
  // An ORG's Today reads that organization's work and no other's; a SERVICE has no work surface, so it reads none.
  const { bundles } = useMyWork(scope.kind === 'service' ? null : session, agentAddress, scope.kind === 'org' ? { only: scope.org } : undefined);
  // A SERVICE's Library lives in its own vault and is read over the stewardship delegation, as its Records and
  // Library pages read it — so "New in the library" counts what those pages show. No fetch for any other scope.
  const heldAgents = useManagedAgents(scope.kind === 'service' ? (session?.token ?? null) : null, 'any');
  const held: HeldLibrarySource | undefined = useMemo(() => {
    if (scope.kind !== 'service') return undefined;
    const svc = heldAgents.agents.find((a) => a.agent.toLowerCase() === scope.agent.toLowerCase());
    return { loaded: heldAgents.loaded, delegation: (svc?.stewardshipDelegation as DelegationWire | undefined) ?? null };
  }, [scope, heldAgents.agents, heldAgents.loaded]);
  const { parked, triggers, vocabulary, artifacts, records, failed, pending, dropRun } = useTodayReads(session?.token, addressee, scope.kind === 'person' ? 'person' : 'other', held);
  const workLoading = scope.kind !== 'service' && bundles === null;

  // ASSEMBLE FROM WHATEVER HAS LOADED — never hold the whole page on the slowest read (owner, 2026-10-02: "populate
  // what is expected first so the page looks complete and then work the rest"). This used to return null until the
  // runs read (`parked`) answered, so a block whose OWN read was already in (the schedule, the Library, the playbook
  // vocabulary, the run records) still sat blank — or briefly showed "empty" — until runs landed. Now each block is
  // assembled from its own inputs and its panel shows a skeleton (its `pending` flag) only while ITS read is out:
  // the fast blocks populate immediately and the page looks complete; the decision/active blocks fill when runs lands.
  const today: Today = useMemo(() => {
    const mine = scope.kind === 'org' ? (bundles ?? []).filter((b) => b.org.toLowerCase().endsWith(scope.org.toLowerCase())) : scope.kind === 'service' ? [] : (bundles ?? []);
    return assembleToday({ now: Date.now(), parked: parked ?? [], bundles: mine, artifacts, triggers, vocabulary, records, recentDays: RECENT_DAYS });
  }, [parked, bundles, artifacts, triggers, vocabulary, records, scope]);

  const ctx: CardCtx | undefined = addressee ? { token: session?.token ?? '', addressee: addressee as Address, onCanceled: dropRun } : undefined;
  return { today, ctx, addressee, pending, failed, workLoading };
}

// A section can remain useful even if its activity feed is unavailable.
// Keep navigation to personal records outside the disabled group. Never
// show a placeholder as an empty, successful or failed activity read.
function ActivityPanel({ unavailable, disabledAction, ...props }: ComponentProps<typeof Panel> & {
  unavailable?: string | false; disabledAction?: string;
}) {
  if (!unavailable) return <Panel {...props} />;
  return (
    <Panel title={props.title} icon={props.icon} testId={props.testId} aside={props.aside} state="ready">
      <div className="ui-empty home-unavailable" role="group" aria-disabled="true" aria-label={unavailable}>
        <div className="ui-empty-icon">{props.icon}</div>
        <div className="ui-empty-title">{unavailable}</div>
        {disabledAction && <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm home-unavailable"
          disabled aria-disabled="true" title={unavailable}>{disabledAction}</button>}
      </div>
    </Panel>
  );
}

function TodayPanels({ scope, activity, children }: TodayProps & { activity?: ReturnType<typeof useActivity> }) {
  const { today, ctx, addressee, pending, failed, workLoading } = activity ?? {};
  const libraryHref = workspaceHref(scope, 'library');
  const playbookHref = workspaceHref(scope, 'playbook');
  // "In motion" counts the scoped agent's running/queued goals. A person and an org have a Work page for them
  // (`MyWorkView` / the org's endeavors); a PERSONA or a SERVICE has no Work surface (the nav omits it — "a persona
  // belongs to no organizations yet"), so its runs live on Activities. Pointing at `work` for those gave a 404 on
  // `/as/<sa>/work` (reported live 2026-10-03). Send each scope where the page actually exists.
  const workHref = scope.kind === 'persona' || scope.kind === 'service' ? workspaceHref(scope, 'activities') : workspaceHref(scope, 'work');
  const workOpensActivity = scope.kind === 'persona' || scope.kind === 'service';

  const decisions = today?.decisions ?? []; const active = today?.active ?? []; const arts = today?.artifacts ?? []; const exceptions = today?.exceptions ?? [];
  const decisionsState = stateOf(!!(pending?.runs || workLoading), failed?.runs, decisions.length);
  const activeState = stateOf(!!(pending?.runs || workLoading), failed?.runs, active.length);
  const artifactsState = stateOf(!!pending?.artifacts, failed?.artifacts, arts.length);
  const exceptionsState = stateOf(!!pending?.triggers, failed?.triggers, exceptions.length);
  const nextState: PanelState = pending?.vocabulary || pending?.runs ? 'loading' : today?.next ? 'ready' : 'empty';
  const cost = today?.cost;

  return (
    <div className="today" data-testid="today">
      {!activity ? <div className="home-unavailable" role="group" aria-disabled="true" aria-label="Activity counts require account deployment">
        <Stats>
          {['Needs you', 'In motion', 'New in the Library', 'Routine exceptions'].map(label =>
            <Stat key={label} label={label} value="—" hint="Requires deployment" />)}
        </Stats>
      </div> : <Stats>
        <Stat label="Needs you" value={decisions.length} loading={decisionsState === 'loading'} tone={decisions.length ? 'warn' : undefined} hint={decisions.length ? 'decisions waiting for your signature' : 'nothing waiting on you'} href="#today-decisions" />
        <Stat label="In motion" value={active.length} loading={activeState === 'loading'} hint={active.length ? 'goals running or queued' : 'nothing running'} href={workHref} />
        <Stat label="New in the Library" value={arts.length} loading={artifactsState === 'loading'} hint={`last ${RECENT_DAYS} days`} href={libraryHref} />
        <Stat label="Routine exceptions" value={exceptions.length} loading={exceptionsState === 'loading'} tone={exceptions.length ? 'danger' : 'ok'} hint={exceptions.length ? 'a routine did not go through' : 'every routine went through'} href={playbookHref} />
      </Stats>}

      {/* An invitation to steward an agent is waiting on YOU, so it sits with what needs you. Nothing when there is none. */}
      {activity && scope.kind === 'person' && <StewardInvitationsCard />}
      <div id="today-decisions" />
      <ActivityPanel unavailable={!activity && 'Run approvals require account deployment.'}
        title="Needs your decision" icon={<AlertIcon />} count={decisions.length} state={decisionsState} rows={2} testId="today-needs-your-decision"
        empty={{ icon: <AlertIcon />, title: 'Nothing is waiting on you', hint: 'When a run needs your signature or an answer, it appears here first.' }}
        unknown={{ read: `your unfinished asks could not be read (${failed?.runs})`, partial: decisions.length > 0 }}>
        <List>{decisions.map((it) => <ItemRow key={it.id} item={it} {...(ctx ? { ctx } : {})} cta="Decide" />)}</List>
      </ActivityPanel>

      <ActivityPanel unavailable={!activity && 'Running goals requires account deployment.'} disabledAction="Ask your agent"
        title="Active goals" icon={<ActivityIcon />} count={active.length} state={activeState} rows={3} testId="today-active-goals" aside={<a href={workHref}>{workOpensActivity ? 'Open activity →' : 'Open Work →'}</a>}
        empty={{ icon: <ActivityIcon />, title: 'Nothing in motion', hint: 'Ask for something, or take on a piece of work.', action: <a className="ui-btn ui-btn--secondary ui-btn--sm" href="/ask">Ask your agent</a> }}
        unknown={{ read: `your unfinished asks could not be read (${failed?.runs})`, partial: active.length > 0 }}>
        <List>{active.map((it) => <ItemRow key={it.id} item={it} {...(ctx ? { ctx } : {})} />)}</List>
      </ActivityPanel>

      {/* YOUR calendar and YOUR memory, and only on your own Today. A persona has a vault of its own but it
          is not a second diary: these read the connected person's, and showing them under another of your
          names would say that name owns them. */}
      {scope.kind === 'person' && (activity ? <>
        {addressee && <TodayCalendar person={addressee as Address} />}
        <TodayMemory />
      </> : <>
        <ActivityPanel title="Today on your calendar" icon={<ClockIcon />} state="ready" testId="today-calendar"
          unavailable="Connecting a calendar requires account deployment." disabledAction="Connect Google Calendar" />
        <ActivityPanel title="What your agent knows about you" icon={<SparkIcon />} state="ready" testId="today-memory"
          aside={<a href="/memory">Open Memory →</a>} unavailable="Learning from conversations requires account deployment."
          disabledAction="Tell it something" />
      </>)}

      <ActivityPanel unavailable={!activity && 'Artifacts from agent runs require account deployment.'}
        title="Recent artifacts" icon={<FileIcon />} count={arts.length} state={artifactsState} rows={2} testId="today-recent-artifacts" aside={<a href={libraryHref}>Open the Library →</a>}
        empty={{ icon: <FileIcon />, title: `Nothing new in the last ${RECENT_DAYS} days`, hint: 'Artifacts your runs produce land in the Library and show here.' }}
        unknown={{ read: `the Library could not be read (${failed?.artifacts})`, partial: arts.length > 0 }}>
        <List>{arts.map((it) => <ItemRow key={it.id} item={it} />)}</List>
      </ActivityPanel>

      <ActivityPanel unavailable={!activity && 'Scheduling routines requires account deployment.'}
        title="Routine exceptions" icon={<RepeatIcon />} count={exceptions.length} state={exceptionsState} rows={2} testId="today-routine-exceptions" aside={<a href={playbookHref}>Playbook →</a>}
        empty={{ icon: <RepeatIcon />, title: 'Every routine went through', hint: 'A routine whose last firing failed or parked shows here.' }}
        unknown={{ read: `the schedule could not be read (${failed?.triggers})`, partial: exceptions.length > 0 }}>
        <List>{exceptions.map((it) => <ItemRow key={it.id} item={it} />)}</List>
      </ActivityPanel>

      <ActivityPanel unavailable={!activity && 'Suggestions from active playbooks require account deployment.'} disabledAction="Choose a playbook"
        title="Next" icon={<SparkIcon />} state={nextState} rows={1} testId="today-next"
        aside={activity && <span data-testid="today-cost">{cost
          ? <>last {cost.days} days · {cost.runs} run{cost.runs === 1 ? '' : 's'} · {cost.vaultCalls} vault call{cost.vaultCalls === 1 ? '' : 's'} · {cost.doRequests} serving request{cost.doRequests === 1 ? '' : 's'}</>
          : failed?.records ? <span style={{ color: 'var(--st-warn-fg)' }}>cost unknown — the records could not be read ({failed?.records})</span> : <>no run in the last {RECENT_DAYS} days carries a bill</>}</span>}
        empty={{ icon: <SparkIcon />, title: 'Nothing to suggest yet', hint: 'A playbook gives your agent something to offer.', action: <a className="ui-btn ui-btn--secondary ui-btn--sm" href={playbookHref}>Choose a playbook</a> }}>
        {today?.next && <List><ItemRow item={today.next} cta="Start" /></List>}
      </ActivityPanel>
      {children}
    </div>
  );
}
