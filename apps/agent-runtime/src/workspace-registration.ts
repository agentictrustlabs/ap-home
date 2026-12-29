// A workspace registration authorizes only the listed operations. Keep the
// organization's role and work checks separate from the workspace's playbook.
import { z } from 'zod';
import { APP_WORK_OPS } from './app-work.js';

const playbook = 'channels.workspacePlaybook.read';
export const membershipConsent = 'workspace.member.consent';
const operations = new Set(['org.membership.role', playbook, membershipConsent, ...APP_WORK_OPS]);
const address = z.string().regex(/^0x(?!0{40}$)[0-9a-f]{40}$/);
const registration = z.strictObject({
  issuer: z.url({ protocol: /^https$/ }).refine(v => new URL(v).origin === v),
  chain: z.string().regex(/^[1-9][0-9]*$/),
  clientId: z.string().min(1).refine(v => v.trim() === v),
  governor: address,
  workspace: address,
  scopes: z.array(z.string().refine(s => operations.has(s))).min(1)
    .refine(scopes => new Set(scopes).size === scopes.length),
}).refine(r => r.governor !== r.workspace);

type Estate = { BROKER_ISS?: string; CHAIN_ID: string };

export function workspacePermissions(registry: unknown) {
  const parsed = z.array(registration).safeParse(registry);
  return (env: Estate, clientId: string | null, principal: string, op: string, workspace?: string): boolean => {
    if (!parsed.success || !clientId || !operations.has(op)) return false;
    const matches = parsed.data.filter(row => row.issuer === env.BROKER_ISS && row.chain === env.CHAIN_ID &&
      row.clientId === clientId && (op === playbook ? row.workspace : row.governor) === principal);
    // Never combine partial or conflicting approvals for the same target.
    return matches.length === 1 && matches[0]!.scopes.includes(op) &&
      (op !== membershipConsent || matches[0]!.workspace === workspace);
  };
}
