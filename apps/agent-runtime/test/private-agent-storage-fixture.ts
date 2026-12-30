// The resource independently checks two real signatures and the current ledger.
// Disposable local controllers replace the KMS. The Vault suite additionally
// drives this scenario through encrypted storage and the actual AKCS adapter.
import type { DatabaseSync } from 'node:sqlite';
import { keccak256, parseErc6492Signature, recoverMessageAddress, toHex, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { PersonCommand } from '@ap-home/shared/person-access';
import type { PrivateAgentAction } from '@ap-home/shared/private-agent';
import { appAccess, type AppPermission } from '@ap-home/shared/app-access';
import { createPrivateAgentGate, type PrivateAgentPorts } from '../src/private-agent-gate.js';
import { privateAgentStorage } from '../src/private-agent-storage.js';
import { privateCustodyPort, messageFor, settings as ap1, type AccountService } from '../src/private-agent-ap1.js';
import { pinnedEpoch } from '../src/private-agent-reader.js';
import { testMembershipSql } from './organization-member-sql.js';

const random = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const owner = '0x1111111111111111111111111111111111111111', actor = '0x2222222222222222222222222222222222222222';
export const displayName = 'Maya • editorial team';

export { ap1 as settings };
export function fixture(db: DatabaseSync, realVault?: PrivateAgentPorts['vault'], workspace?: PrivateAgentPorts['workspace'],
  apps?: string, settings = ap1) {
  const sql = testMembershipSql(() => db);
  const state = { vaultDown: false, deployed: false, tamper: '', interrupt: undefined as undefined | (() => void), offset: 0 };
  const now = () => Math.floor(Date.now() / 1000) + state.offset;
  const keys = new Map([owner, actor].map(id => [id as Hex, privateKeyToAccount(generatePrivateKey())]));
  const subjects = new Map([owner, actor].map(id => [random().slice(2), id as Hex]));
  const key = (s: Parameters<AccountService['initialSigner']>[0]) =>
    keys.get(subjects.get('hash' in s ? s.hash : s.sub)!)!;
  const service: AccountService = {
    async initialSigner(s) { return key(s).address.toLowerCase() as Hex; },
    async approve(s, op) { return key(s).signMessage({ message: { raw: messageFor(s, op, now(), settings) } }); },
    async state(id) { return state.deployed && id === actor ? 'deployed' : 'undeployed'; },
    async describe({ address, controller }) {
      const data = keys.get(address)!.address.toLowerCase() as Hex;
      if (controller.kind !== 'key' || controller.signer !== data) return null;
      return { address, chainId: settings.chainId, factory: settings.factory, factoryCalldata: data,
        initializationDigest: keccak256(data) };
    },
    async verifyAt(input) {
      return await service.verify(input) && !state.deployed ?
        { block: 120, checkedAt: now(), epoch: pinnedEpoch(settings.chainId)! } : null;
    },
    async verify({ plan, wrapper, digest }) {
      const v = parseErc6492Signature(wrapper);
      const signer = await recoverMessageAddress({ signature: v.signature, message: { raw: digest } });
      state.interrupt?.();
      return v.address?.toLowerCase() === settings.factory && v.data === plan.factoryCalldata &&
        signer.toLowerCase() === plan.factoryCalldata;
    },
  };
  const rows = new Map<string, object>(), permitted = new Map<string, AppPermission>();
  const vault: PrivateAgentPorts['vault'] = {
    async put(account, id, data) {
      if (rows.has(account + id)) return false;
      rows.set(account + id, structuredClone(data));
      return true;
    },
    async read(account, id) {
      const data = structuredClone(rows.get(account + id));
      if (data && 'displayName' in data && state.tamper) return { ...data, [state.tamper]: '0x1234' };
      return data;
    },
    // The vault's own list of app permissions (Ring 0 spec 472), as the real one keeps it: one per person and app.
    async permitApp(account, ref) {
      const p = appAccess.safeParse(rows.get(account + ref)).data;
      if (!p || state.vaultDown) return false;
      permitted.set(account + p.grant.client_id, { client_id: p.grant.client_id, ref, app: p.grant.app, enrollment: p.grant.enrollment, expires: p.grant.expires });
      return true;
    },
    async permittedApps(account) {
      if (state.vaultDown) throw Error('down');
      return [...permitted].filter(([k, r]) => k.startsWith(account) && r.expires > now()).map(([, r]) => r);
    },
    async stopApp(account, client) { if (state.vaultDown) throw Error('down'); permitted.delete(account + client); },
  };
  const storage = privateAgentStorage({ PRIVATE_AGENT_VAULT: realVault ?? vault }, sql, settings, service, now);
  const gate = createPrivateAgentGate({ ...settings, reader: service, custodian: privateCustodyPort(service, settings),
    ...storage, sql, now, ...(workspace && { workspace }), ...(apps && { apps }) });
  async function person(agent: Hex, method: 'email' | 'google' = 'email') {
    const scope = { iss: settings.issuer, aud: settings.audience, chainId: settings.chainId, agent };
    const hash = [...subjects].find(([, account]) => account === agent)![0];
    const proof = method === 'google'
      ? { kind: 'google', iss: 'https://accounts.google.com', sub: hash, rotation: 0, nonce: random() } as const
      : { kind: 'email', hash, rotation: 0, nonce: random() } as const;
    const opened = await gate.open({ ...scope, proof });
    if (!opened) throw Error('test private login failed');
    const input = { iss: scope.iss, chainId: scope.chainId, agent, session: opened.session };
    return {
      input, proof,
      act: (command: PrivateAgentAction) => gate.act({ ...input, command }),
      interact: (command: PersonCommand) => gate.interact({ ...input, command }),
    };
  }
  async function open(agent: Hex) {
    return (await person(agent)).act;
  }
  async function issue() {
    const member = await open(owner), recipient = await open(actor);
    const released = await member({ action: 'delegate', delegate: actor, displayName, confirm: true });
    if (released?.action !== 'delegate') throw Error('test private grant failed');
    const { grant, expires } = released.record;
    return { member, q: { grant, expires, owner, actor } as const, read: () => recipient({ action: 'read', owner, grant }) };
  }
  return { state, issue, resource: storage.resource, open, person, service, gate, owner, actor, rows, vault, permitted } as const;
}
