// Restore the pilot's R2 audit chain from a checkpoint and match one fresh A2A decision to its original D1 row.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const source = 'https://ws-pilot-a2a-faithnet.richardpedersen3.workers.dev';
const home = 'https://www.faithnet.me';
const subject = 'eip155:34348:0x13b7d9e9c2243417b75290149fcbaa2b2abc3baa';
const expectedActor = '0x3d5d90c8f34cdb2af7fbf056b9a131e201421bd3'; // registered development nonmember
const bucket = 'faithnet-ws-pilot-audit';
const prefix = 'workspace-audit/v1/';
const cwd = fileURLToPath(new URL('../apps/agent-runtime/', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'faithnet-workspace-restore-'));
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function wrangler(args: string[]) {
  return execFileSync(process.execPath, [join(cwd, 'node_modules/wrangler/bin/wrangler.js'), ...args, '--remote', '--env', 'faithnet'], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000,
  });
}
function getObject(path: string): Buffer {
  const file = join(tmp, 'object');
  rmSync(file, { force: true });
  wrangler(['r2', 'object', 'get', bucket + '/' + prefix + path, '--file', file]);
  return readFileSync(file);
}

try {
  const identity = await (await fetch(source + '/health', { redirect: 'error' })).json();
  assert.deepEqual(identity.workspaceIdentity, { agentId: subject, identifier: 'wimse://faithnet.io/agent/eip155/34348/' + subject.split(':')[2] });
  const signIn = await fetch(home + '/connect/demo-signin', { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: 'alice', client_id: 'ws-pilot', delegation_template: 'site-login' }) });
  assert.equal(signIn.status, 200);
  const { id_token } = await signIn.json();
  if (typeof id_token !== 'string') throw new Error('fixture session unavailable');
  const since = Date.now();
  const denied = await fetch(source + '/a2a', { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + id_token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: crypto.randomUUID(), role: 'ROLE_USER',
      parts: [{ data: { capability: 'pilot.notes.list', args: {} } }] } } }) });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error?.data?.code, 'notMember');
  const id = denied.headers.get('x-workspace-audit-id');
  if (!id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error('expected a server-issued correlation UUID');
  const collection = JSON.parse(wrangler(['d1', 'execute', 'ws-pilot-mcp-faithnet', '--json', '--command',
    "SELECT s.seq, e.id, e.task_id, e.actor, e.tool, e.grant_digest, e.state, e.reason, e.at FROM workspace_audit_sequence s JOIN workspace_tool_events e ON e.id = s.event_id WHERE e.id = '" + id + "'"]));
  assert.equal(collection[0]?.success, true);
  assert.equal(collection[0].results.length, 1);
  const row = collection[0].results[0];
  assert.deepEqual(row, { seq: row.seq, id, task_id: id, actor: expectedActor, tool: null, grant_digest: null, state: 'denied', reason: 'admission_notMember', at: row.at });
  assert.ok(Number.isSafeInteger(row.seq) && row.seq > 0 && Date.parse(row.at) >= since - 10_000 && Date.parse(row.at) <= Date.now() + 10_000);
  // The cron runs every five minutes. An unavailable or stale head cannot satisfy the gate.
  let head;
  const until = Date.now() + 8 * 60_000;
  while (Date.now() < until) {
    let bytes: Buffer | undefined;
    try { bytes = getObject('head.json'); } catch { /* The first archive may still be pending. */ }
    if (bytes) {
      head = JSON.parse(bytes.toString());
      assert.ok(head.format === 'workspace-audit/v1' && head.subject === subject && Number.isSafeInteger(head.through) && /^[a-f0-9]{64}$/.test(head.digest));
      if (head.through >= row.seq) break;
    }
    await wait(15_000);
  }
  if (!head || head.through < row.seq) throw new Error('the scheduled archive did not include the recorded refusal before the deadline');
  let through = head.through, digest = head.digest, pages = 0, found = 0;
  const completed = new Map<string, number>();
  let verifiedReads = 0, verifiedHighImpact = 0;
  while (through > 0) {
    const bytes = getObject('pages/' + digest + '.json');
    assert.equal(hash(bytes), digest);
    const page = JSON.parse(bytes.toString());
    assert.ok(page.format === head.format && page.subject === subject && Number.isSafeInteger(page.after) && page.after >= 0);
    assert.ok(Array.isArray(page.events) && page.events.length > 0 && page.events.length <= 100 && page.after + page.events.length === through);
    // Restore newest first so a completed operation can be matched to its earlier authorization across page boundaries.
    for (let i = page.events.length - 1; i >= 0; i--) {
      const event = page.events[i];
      assert.equal(event.seq, page.after + i + 1);
      if (event.id === id) { assert.deepEqual(event, row); found++; }
      if ((event.tool === 'pilot.notes.list' || event.tool === 'pilot.notes.clear') &&
          /^0x[a-f0-9]{40}$/.test(event.actor) && /^0x[a-f0-9]{64}$/.test(event.grant_digest)) {
        const key = JSON.stringify([event.task_id, event.actor, event.tool, event.grant_digest]);
        if (event.state === 'completed' && event.reason === 'tool_returned') completed.set(key, event.seq);
        if (event.state === 'authorized' && (completed.get(key) ?? 0) > event.seq) {
          if (event.tool === 'pilot.notes.list' && event.reason === 'workspace_grant') verifiedReads++;
          if (event.tool === 'pilot.notes.clear' && event.reason === 'signed_approval') verifiedHighImpact++;
          completed.delete(key);
        }
      }
    }
    through = page.after;
    if (through === 0) assert.equal(page.previous, null);
    else assert.match(page.previous, /^[a-f0-9]{64}$/);
    digest = page.previous;
    pages++;
  }
  assert.equal(found, 1);
  console.log('subject ' + subject + '\ncheckpoint sha256:' + head.digest + '\nthrough ' + head.through + '\nrestoredPages ' + pages + '\ncorrelation ' + id + '\nsequence ' + row.seq);
  console.log('completedAuthorizedReads ' + verifiedReads + '\ncompletedSignedHighImpact ' + verifiedHighImpact);
  console.log('✓ verify-faithnet-workspace-archive · signed-in refusal matched D1 and a complete digest-verified R2 restoration');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
