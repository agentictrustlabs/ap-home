// Audit H-5 review (spec 448 rule 5): an unattended run's words may be a third party's from its first step, and no person
// is present to confirm what leaves. Every tool that declares outbound is refused on such a run — the registry search
// (`discovery.agents.find`, which sends the run's words to the registry) included — except the organization consulting
// its own members as itself, which its invoker holds to the organization's word and each member's opt-in.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { unattendedOutboundRefusal } from '../src/harness-run.js';
import { DISCOVERY_FIND_TOOL, ENGAGEMENT_INVOKE_TOOL } from '../src/enterprise-tools.js';
import { ENGAGEMENT_PROBE_TOOL } from '../src/engagement-probe.js';
import { MEMBER_CONSULT_TOOL } from '../src/member-consult.js';
import { WEB_TOOLS } from '../src/web-read.js';

describe('an unattended run sends nothing out (audit H-5 review, P4-3)', () => {
  it('discovery.agents.find declares outbound', () => { expect(DISCOVERY_FIND_TOOL.outbound).toBeTruthy(); });
  it('every outbound tool is refused unattended and runs attended; the member consult is the named exception', () => {
    for (const t of [DISCOVERY_FIND_TOOL, ENGAGEMENT_INVOKE_TOOL, ENGAGEMENT_PROBE_TOOL, ...WEB_TOOLS]) {
      expect(unattendedOutboundRefusal(true, t, t.id)?.refused, t.id).toMatch(/not available to an unattended run/);
      expect(unattendedOutboundRefusal(false, t, t.id), t.id).toBeNull();
    }
    expect(unattendedOutboundRefusal(true, MEMBER_CONSULT_TOOL, MEMBER_CONSULT_TOOL.id)).toBeNull();
    expect(unattendedOutboundRefusal(true, { outbound: undefined }, 'person.memory.read')).toBeNull();
  });
});

describe('a peer\'s words supplied into a resume mark the run untrusted from its first step (audit H-5 review)', () => {
  it('the resume carries an untrusted result the loop counts, under a ref no plan step uses', async () => {
    const { resumeMarkedUntrusted } = await import('../src/index.js');
    const plan = { steps: [{ toolId: 'x', args: {}, id: 's0' }] };
    const r = resumeMarkedUntrusted(undefined, plan as never)!;
    expect(r.plan).toBe(plan);
    expect(r.completed.some((c) => (c.result as { untrusted?: boolean })?.untrusted === true && !plan.steps.some((st) => st.id === c.stepRef))).toBe(true);
    expect(resumeMarkedUntrusted(undefined, undefined)).toBeNull();
  });
});
