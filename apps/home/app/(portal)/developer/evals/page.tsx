'use client';
// Developer tools → Evals → Overview (owner, 2026-10-01: "Evals is not clear at all"). Before any number: what an eval is
// here, and one row per page saying the question it answers, where its numbers come from, and how to read them. Old
// `?tab=` links are sent to the page that tab became.
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { SectionShell } from '../../../../src/components/portal/SectionShell';
import { DatabaseIcon, BotIcon, ShieldIcon, CodeIcon, CheckIcon } from '../../../../src/components/shared/Icons';
import { List, Row } from '../../../../src/ui';
import { Panel } from '../../../../src/ui/panel';

const TAB_PAGES: Record<string, string> = { skills: '/developer/evals/skills', acts: '/developer/evals/acts', techniques: '/developer/evals/techniques', gates: '/developer/evals/gates', run: '/developer/evals/run' };

export default function EvalsOverviewPage() {
  const router = useRouter();
  // Preserve the remaining comparison parameters when forwarding an old tab link.
  useEffect(() => { try {
    const u = new URL(window.location.href); const t = u.searchParams.get('tab');
    if (t && TAB_PAGES[t]) { u.searchParams.delete('tab'); const q = u.searchParams.toString(); router.replace(`${TAB_PAGES[t]!}${q ? `?${q}` : ''}`); }
  } catch { /* no URL */ } }, [router]);
  return (
    <SectionShell title="Evals" description="Browse examples of agent evaluation and review the available evidence.">
      <Panel title="What an eval is here" icon={<CheckIcon size={18} />} state="ready" testId="evals-overview-what">
        <div className="ui-panel-body">
          <p style={{ margin: '0 0 var(--sp-2)' }}>An evaluation checks an agent’s response against the expected result for a task.</p>
          <p style={{ margin: 0 }}>This build includes illustrative reports and authored cases. It does not run comparisons or publish deployment history.</p>
        </div>
      </Panel>
      <Panel title="The five pages" icon={<DatabaseIcon size={18} />} state="ready" testId="evals-overview-pages">
        <List>
          <Row href="/developer/evals/skills" title="Capability selection" meta="Explore a fictional report showing how an agent selected a capability or declined a request." side={<DatabaseIcon size={16} />} />
          <Row href="/developer/evals/acts" title="Acts" meta="Review example requests, the intended actions and the authority each action needs." side={<BotIcon size={16} />} />
          <Row href="/developer/evals/techniques" title="Techniques" meta="Inspect two example plans for comparing agent behavior." side={<CheckIcon size={16} />} />
          <Row href="/developer/evals/gates" title="Live gates" meta="Check whether nightly results have been published." side={<ShieldIcon size={16} />} />
          <Row href="/developer/evals/run" title="Comparison availability" meta="See which experiment features are available in this build." side={<CodeIcon size={16} />} />
        </List>
      </Panel>
    </SectionShell>
  );
}
