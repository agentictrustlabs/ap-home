// Audit CR-3 (spec 448 rule 2), the A2aTaskDO half: the vault-token mint exercises a grant only for the verified caller
// that issued it. The task's MCP seam forwards the principal the A2A gate verified (`ctx.principal`) and refuses a call
// that names none; the vault port's delegated branch, which nothing calls and which carries no caller, is not offered.
import { describe, it, expect } from 'vitest';
process.env.A2A_SESSION_SECRET ??= 'ab'.repeat(32);
import { a2aMcpSeam } from '../src/a2a-task-do.js';

const ALICE = '0x' + 'a'.repeat(40);
const delegation = { delegator: ALICE, delegate: '0x' + 'b'.repeat(40), authority: '0x' + 'f'.repeat(64), caveats: [], salt: 1n, signature: '0x' } as never;

describe('the A2A task MCP seam names its verified caller (audit CR-3)', () => {
  it('forwards ctx.principal as the caller of the vault-token mint', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const seam = a2aMcpSeam({} as never, (async (a: Record<string, unknown>) => { seen.push(a); return new Response(JSON.stringify({ ok: true, data: 1 })); }) as never);
    await seam.callTool({ tool: 'get_vault_record', toolArgs: { recordType: 'x' }, delegation, caller: ALICE } as never);
    expect(seen[0]?.caller).toBe(ALICE);
  });
  it('refuses a call that names no caller, before anything is minted', async () => {
    let called = false;
    const seam = a2aMcpSeam({} as never, (async () => { called = true; return new Response('{}'); }) as never);
    await expect(seam.callTool({ tool: 'get_vault_record', toolArgs: {}, delegation } as never)).rejects.toThrow(/no verified caller/);
    expect(called).toBe(false);
  });
});
