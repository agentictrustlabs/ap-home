// THE WORKSPACE-PLAYBOOK CEREMONY — a relying app's steward approves, at the Home, the playbook their workspace runs.
//
// The app asks (`delegation_template=workspace-playbook`, `grant_org=<workspace agent>`); the steward reads one screen
// and approves. Nothing in the request chooses the behaviour: the CONTEXT and ARCHETYPE are curated on the app's
// registration (`workspacePlaybookConfig`), and the definition is the one the Skills registry COMPILED for them.
//
//   1. read the compiled definition, validate it and re-derive its digest (the registry's digest is never trusted);
//   2. write `ap.archetype-assignment.v1` into the workspace agent's own vault with the steward's HOME session —
//      the owner's own operation (interactions-do: an app authenticated as them may not perform it);
//   3. read it back, digest for digest;
//   4. tell the app's service (`POST <a2aBase>/admin/playbook`, the steward's app token) so it can approve the digest
//      for its endpoint. The service reads the vault itself; this call carries no definition.
//
// Assigning a playbook grants no authority (BehaviourPlaybook.tsx): it is behaviour, re-hashed at every run.
import { validateAgentHarnessDefinition, definitionDigest, type AgentHarnessDefinitionV1 } from '@agenticprimitives/capability-claims';
import type { Address } from '@agenticprimitives/types';

export interface WorkspacePlaybookConfig { context: string; archetype: string }

export type PlaybookResult =
  | { ok: true; archetypeId: string; digest: string; serviceApproved: boolean; serviceNote?: string }
  | { ok: false; error: string };

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The compiled definition for the app's curated context and archetype, validated, with its re-derived digest. */
export async function compiledWorkspacePlaybook(
  registry: string, cfg: WorkspacePlaybookConfig, f: typeof fetch = fetch,
): Promise<{ definition: AgentHarnessDefinitionV1; digest: string }> {
  if (!ID.test(cfg.context) || !ID.test(cfg.archetype)) throw new Error('this app’s playbook registration is not valid');
  const r = await f(`${registry.replace(/\/$/, '')}/context/contexts/${cfg.context}/archetypes/${cfg.archetype}/definition`);
  const body = (r.ok ? await r.json().catch(() => null) : null) as { definition?: AgentHarnessDefinitionV1; digest?: string } | null;
  if (!body?.definition) throw new Error(`the Skills registry has no compiled ${cfg.archetype} playbook in ${cfg.context}`);
  const check = validateAgentHarnessDefinition(body.definition);
  if (!check.ok) throw new Error(`the published playbook is not a valid definition: ${check.errors[0]}`);
  const digest = definitionDigest(body.definition).toLowerCase();
  if (body.digest && body.digest.toLowerCase() !== digest) throw new Error('the Skills registry reported a digest that does not match its definition');
  if (body.definition.archetypeId !== `skill:archetypes/${cfg.archetype}`) throw new Error(`the Skills registry returned ${body.definition.archetypeId}, not ${cfg.archetype}`);
  if (!body.definition.applicableAgentTypes.includes('workspace')) throw new Error(`${cfg.archetype} is not a workspace playbook`);
  return { definition: body.definition, digest };
}

export async function approveWorkspacePlaybook(opts: {
  /** The steward's own Home session: the only bearer the vault accepts for this write. */
  homeToken: string;
  /** The steward's token for the relying app, which its service accepts. */
  idToken: string;
  workspace: Address;
  registry: string;
  config: WorkspacePlaybookConfig;
  a2aBase?: string;
  /** Home's own origin for `/connect/channels`; '' in the browser. */
  homeBase?: string;
  fetch?: typeof fetch;
  onStep?: (s: string) => void;
}): Promise<PlaybookResult> {
  const f = opts.fetch ?? fetch;
  const agent = opts.workspace.toLowerCase();
  const channels = async (body: Record<string, unknown>) => {
    const r = await f(`${opts.homeBase ?? ''}/connect/channels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.homeToken}` },
      body: JSON.stringify({ ...body, communityId: agent }),
    });
    const b = (await r.json().catch(() => ({}))) as { ok?: boolean; record?: { definitionDigest?: string; definition?: AgentHarnessDefinitionV1 } | null; error?: string };
    if (!r.ok || b.ok !== true) throw new Error(b.error ?? `the workspace vault answered ${r.status}`);
    return b;
  };
  try {
    opts.onStep?.('Reading the published playbook…');
    const { definition, digest } = await compiledWorkspacePlaybook(opts.registry, opts.config, f);
    opts.onStep?.('Writing it to the workspace vault…');
    await channels({
      action: 'archetypeAssignmentPut',
      record: { type: 'ap.archetype-assignment.v1', archetypeId: definition.archetypeId, archetypeVersion: definition.archetypeVersion, definitionDigest: digest, definition },
    });
    const back = (await channels({ action: 'archetypeAssignmentGet' })).record;
    if (!back?.definition || String(back.definitionDigest).toLowerCase() !== digest || definitionDigest(back.definition).toLowerCase() !== digest)
      return { ok: false, error: 'the workspace vault returned a different playbook than the one approved' };
    if (!opts.a2aBase) return { ok: true, archetypeId: definition.archetypeId, digest, serviceApproved: false };
    opts.onStep?.('Telling the workspace endpoint…');
    const s = await f(`${opts.a2aBase.replace(/\/$/, '')}/admin/playbook`, { method: 'POST', headers: { authorization: `Bearer ${opts.idToken}` } })
      .then(async (r) => ({ ok: r.ok, body: (await r.json().catch(() => ({}))) as { error?: string } }))
      .catch(() => ({ ok: false, body: { error: 'the endpoint could not be reached' } }));
    return { ok: true, archetypeId: definition.archetypeId, digest, serviceApproved: s.ok, ...(s.ok ? {} : { serviceNote: s.body.error ?? 'the endpoint did not confirm' }) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'could not assign the playbook' };
  }
}
