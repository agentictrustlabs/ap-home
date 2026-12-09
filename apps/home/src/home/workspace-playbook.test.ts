import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { definitionDigest, validateAgentHarnessDefinition } from '@agenticprimitives/capability-claims';

import { approveWorkspacePlaybook } from './workspace-playbook';

const WS = '0x00000000000000000000000000000000000000B1' as const;
const base = JSON.parse(readFileSync(new URL('../../../../.agentic/definitions/agentic-trust/household-steward.json', import.meta.url), 'utf8'));
const definition = { ...base, archetypeId: 'skill:archetypes/pilot-agent', applicableAgentTypes: ['workspace'] };
const digest = definitionDigest(definition).toLowerCase();

function world(over: { definition?: unknown; reportedDigest?: string; storeAs?: unknown; service?: number } = {}) {
  let record: unknown = null;
  const calls: Array<{ url: string; auth?: string; action?: string }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, auth, action: body?.action });
    if (url.startsWith('https://registry.test')) return Response.json({ definition: over.definition ?? definition, digest: over.reportedDigest ?? digest });
    if (url === '/connect/channels') {
      if (auth !== 'Bearer home-session') return Response.json({ error: 'owner_only' }, { status: 403 });
      if (body.communityId !== WS.toLowerCase()) return Response.json({ error: 'wrong agent' }, { status: 400 });
      if (body.action === 'archetypeAssignmentPut') record = over.storeAs ?? body.record;
      return Response.json({ ok: true, record });
    }
    return Response.json(over.service && over.service !== 200 ? { error: 'not assigned' } : { ok: true }, { status: over.service ?? 200 });
  }) as typeof fetch;
  const run = (homeToken = 'home-session') => approveWorkspacePlaybook({
    homeToken, idToken: 'app-token', workspace: WS, registry: 'https://registry.test',
    config: { context: 'pilot', archetype: 'pilot-agent' }, a2aBase: 'https://svc.test/', fetch: f,
  });
  return { run, calls };
}

describe('the workspace-playbook ceremony', () => {
  it('uses a definition that validates', () => expect(validateAgentHarnessDefinition(definition).ok).toBe(true));

  it('writes the compiled playbook with the Home session, reads it back, then tells the service with the app token', async () => {
    const w = world();
    expect(await w.run()).toEqual({ ok: true, archetypeId: 'skill:archetypes/pilot-agent', digest, serviceApproved: true });
    expect(w.calls.map((c) => c.action ?? c.url)).toEqual([
      'https://registry.test/context/contexts/pilot/archetypes/pilot-agent/definition',
      'archetypeAssignmentPut', 'archetypeAssignmentGet', 'https://svc.test/admin/playbook',
    ]);
    expect(w.calls[3]!.auth).toBe('Bearer app-token');
  });

  it('writes nothing when the registry returns another archetype, a non-workspace playbook or a wrong digest', async () => {
    for (const over of [
      { definition: { ...definition, archetypeId: 'skill:archetypes/other' } },
      { definition: { ...definition, applicableAgentTypes: ['person'] } },
      { reportedDigest: '0x' + '00'.repeat(32) },
    ]) {
      const w = world(over);
      expect((await w.run()).ok).toBe(false);
      expect(w.calls.some((c) => c.action === 'archetypeAssignmentPut')).toBe(false);
    }
  });

  it('fails when the vault refuses the write or holds something else afterwards', async () => {
    expect(await world().run('app-token')).toEqual({ ok: false, error: 'owner_only' });
    const other = world({ storeAs: { definitionDigest: digest, definition: { ...definition, archetypeVersion: '9.9.9' } } });
    expect((await other.run()).ok).toBe(false);
    expect(other.calls.some((c) => c.url.startsWith('https://svc.test'))).toBe(false);
  });

  it('reports an assignment the service did not confirm', async () => {
    expect(await world({ service: 409 }).run()).toEqual({ ok: true, archetypeId: 'skill:archetypes/pilot-agent', digest, serviceApproved: false, serviceNote: 'not assigned' });
  });
});
