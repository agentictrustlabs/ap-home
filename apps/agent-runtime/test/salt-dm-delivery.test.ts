// Exercise the real A2A task and recipient DO over isolated task storage and a synthetic personal vault.
import { it, expect, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { A2aTaskDO } from '../src/a2a-task-do.js';
import { observedActReads } from './helpers/observed-chain.js';
import { InteractionsDO, REQUIRED_SCOPES } from '../src/interactions-do.js';
import { realChainEnv } from './helpers/audit-store.js';
import { deliverOutbound } from '../src/outbound-delivery.js';
import { buildOutboundMessage, directConversationId } from '@agenticprimitives/fabric/messaging';
import { wrapSessionSignature, skillSelector } from '@agenticprimitives/a2a';
import {
  buildCaveat,
  buildVaultRecordScopeCaveat,
  encodeAllowedMethodsTerms,
  encodeAllowedTargetsTerms,
  encodeTimestampTerms,
  ROOT_AUTHORITY,
} from '@agenticprimitives/delegation';
import type { Address, Hex } from '@agenticprimitives/types';

const alice = '0xab4c069972ca8f520aae43b54fa19217e61ec53e';
const bob = '0x06d962575269690c9eceea1543b9f15fb9cad602';
const address = (n: string) => ('0x' + n.repeat(20)) as Address;
const signer = privateKeyToAccount(('0x' + '77'.repeat(32)) as Hex);
function memory() {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    async get(k: string) {
      return structuredClone(map.get(k));
    },
    async put(k: string, v: unknown) {
      map.set(k, structuredClone(v));
    },
    async delete(k: string) {
      map.delete(k);
    },
    async list(opts?: { prefix?: string }) {
      return new Map([...map].filter(([k]) => k.startsWith(opts?.prefix ?? '')));
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(t: number) {
      alarm = t;
    },
    async deleteAlarm() {
      alarm = null;
    },
  };
}

it.each([true, false])('confirms A2A recipient alarm after submission, recipient delivery enabled = %s', async (enabled) => {
  const audit = await realChainEnv();
  const service = address('19');
  const env = {
    ...audit.env,
    CHAIN_ID: '34348',
    RPC_URL: 'https://test.invalid',
    DELEGATION_MANAGER: address('24'),
    INTERACTIONS_SERVICE_SA: service,
    TIMESTAMP_ENFORCER: address('03'),
    ALLOWED_TARGETS_ENFORCER: address('11'),
    ALLOWED_METHODS_ENFORCER: address('1b'),
    INTERACTIONS: {
      idFromName: (name: string) => name,
      get: (id: string) => {
        expect(id).toBe(bob);
        return inbox;
      },
    },
  };
  const window = buildCaveat(env.TIMESTAMP_ENFORCER, encodeTimestampTerms(0, Math.floor(Date.now() / 1000) + 3600));
  const caveats = [
    window,
    buildCaveat(env.ALLOWED_TARGETS_ENFORCER, encodeAllowedTargetsTerms([bob])),
    buildCaveat(env.ALLOWED_METHODS_ENFORCER, encodeAllowedMethodsTerms([skillSelector('messaging.deliver')])),
  ];
  const base = { delegator: alice as Address, authority: ROOT_AUTHORITY, caveats, signature: ('0x' + 'ab'.repeat(65)) as Hex };
  const transportGrant = { ...base, delegate: alice, salt: '153' };
  const wire = { ...base, delegate: signer.address, salt: '154' };
  const scope = buildVaultRecordScopeCaveat([
    { server: 'demo-mcp', resources: [...REQUIRED_SCOPES], ops: ['read', 'write'] },
  ] as never);
  const grant = { ...base, delegator: bob, delegate: service, salt: '155', caveats: [scope, window] };
  const storage = memory();
  await storage.put('state', { grant, ...(enabled && { deliveryGrant: { ...grant, salt: '156' } }) });
  const vault = new Map<string, unknown>();
  const inbox = new InteractionsDO({ storage, id: { name: bob }, waitUntil() {} } as never, env as never, {
    async erc1271() {
      return true;
    },
    async isRevoked() {
      return false;
    },
    async isCustodian() {
      return false;
    },
    async vaultTool(_g, toolName, args) {
      const a = args as { recordType?: string; resource?: string; data?: unknown };
      const key = String(a.recordType ?? a.resource);
      if (String(toolName).startsWith('set')) {
        vault.set(key, a.data);
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true, data: vault.get(key) ?? null });
    },
  });
  const tasks = memory();
  const task = new A2aTaskDO({ storage: tasks, waitUntil() {} } as never, env as never, {
    authorityReads: observedActReads({ isValidSig: () => true }),
  });
  const bodyText = 'A test message';
  const built = await buildOutboundMessage({
    from: ('eip155:34348:' + alice) as never,
    to: ('eip155:34348:' + bob) as never,
    bodyText,
    conversationId: await directConversationId(alice, bob),
  });
  if (!built.ok) throw Error(built.error);
  vi.stubGlobal('fetch', async () => {
    throw Error('No network in this test');
  });
  try {
    const methods: string[] = [];
    const delivery = deliverOutbound({
      personSA: alice,
      recipientSA: bob,
      chainId: 34348,
      transportGrant,
      payload: { envelope: built.envelope as never, bodyText, conversation: built.descriptor },
      signAsPerson: async (hash) => wrapSessionSignature(wire as never, await signer.sign({ hash })),
      transport: {
        async rpc(_addr: Address, rpc: { method: string }) {
          methods.push(rpc.method);
          const reply = await task.fetch(
            new Request('https://test.invalid/a2a?agent=' + bob, {
              method: 'POST',
              body: JSON.stringify(rpc.method === 'GetTask' ? { rpc, principal: { agent: alice } } : rpc),
            }),
          );
          const answer = await reply.json();
          if (rpc.method === 'SendMessage') {
            expect((answer as { result: { task: { status: { state: string } } } }).result.task.status.state).toBe(
              'TASK_STATE_SUBMITTED',
            );
            await task.alarm();
          }
          return answer;
        },
      } as never,
    });
    if (!enabled) {
      await expect(delivery).rejects.toMatchObject({ state: 'failed', recipientError: expect.stringContaining('no delivery grant') });
      expect(methods).toEqual(['SendMessage', 'GetTask']);
      expect(vault.size).toBe(0);
      return;
    }
    const result = await delivery;
    expect(methods).toEqual(['SendMessage', 'GetTask']);
    expect(result.state).toBe('completed');
    const record = (await tasks.get('task:' + result.taskId)) as { task: { state: string }; error?: string };
    expect(record.task.state, record.error).toBe('completed');
    expect(vault.get('inbox.data')).toMatchObject({ envelopes: [built.envelope] });
    expect(vault.get(built.envelope.body.resource)).toMatchObject({ b64: btoa(bodyText) });
  } finally {
    vi.unstubAllGlobals();
  }
});
