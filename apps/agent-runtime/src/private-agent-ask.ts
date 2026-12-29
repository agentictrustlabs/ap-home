// The private person runtime is the only caller. No generic vault read,
// browser session secret, model action, or public Ask path is exposed here.
import type { Hex } from 'viem';
import { accountDigest as digest } from '@agenticprimitives/verifiable-credentials/account';
import { checkedPrivateRecordReply } from '@ap-home/shared/private-agent';
import {
  checkedPersonReply, personAskAssignmentReply, personAskAssignmentRequest, personAskProposal,
  type PersonCommand, type PersonReply,
} from '@ap-home/shared/person-access';
import type { PrivateAgentPorts } from './private-agent-gate.js';
import type { privateAgentLedger } from './private-agent-ledger.js';

type Ask = Extract<PersonCommand, { op: 'ask.begin' | 'ask.stage' | 'ask.consume' | 'ask.current' }>;
type Scope = {
  iss: string; chainId: number; owner: Hex; sessionId: Hex; account: Hex; enrollment: Hex; expires: number;
  now(): number; current(): boolean;
  vault: PrivateAgentPorts['vault']; reader: PrivateAgentPorts['reader']; ledger: ReturnType<typeof privateAgentLedger>;
};

export const askRequestRef = (sessionId: Hex, requestId: string) => digest({ sessionId, requestId });

export async function privateAgentAsk(s: Scope, cmd: Ask): Promise<PersonReply | null> {
  const { owner, enrollment, sessionId, account, expires, iss, chainId, ledger, vault, now } = s;
  const pin = [sessionId, account, enrollment] as const;
  const current = () => s.current() && now() < expires;
  const recheck = async () => current() && await s.reader.state(owner) === 'undeployed' && current();
  // load() already checked the enrollment, session pin and current deployment.
  if (!current()) return null;
  if (cmd.op === 'ask.current') return { op: cmd.op, expires };
  const request = askRequestRef(sessionId, cmd.requestId);
  if (cmd.op === 'ask.stage') {
    const created = now();
    const proposal = personAskProposal.parse({
      profile: 'ap-person-ask-proposal-v1', owner, iss, chainId, enrollment, sessionId,
      requestId: cmd.requestId, proposalId: cmd.proposalId, playbookDigest: cmd.playbookDigest,
      created, expires: Math.min(created + 300, expires), record: cmd.record,
    });
    const key = digest({ sessionId, proposalId: cmd.proposalId });
    const sealed = digest(proposal);
    if (!ledger.reserveProposal(...pin, request, key, proposal.expires) ||
        await vault.put(owner, sealed, proposal) !== true || !await recheck() ||
        !ledger.sealProposal(...pin, request, key, sealed)) return null;
    return { op: cmd.op, proposalId: cmd.proposalId };
  }
  if (!vault.assignment) return null;
  // Separate internal entitlement for this request. Vault resolves the exact
  // assignment from the same owner and enrollment, including confirmed absence.
  const entitlement = personAskAssignmentRequest.parse({ owner, enrollment, sessionId, requestId: cmd.requestId, expires });
  if (cmd.op === 'ask.begin') {
    const { assignment } = personAskAssignmentReply.parse(await vault.assignment(entitlement));
    if (!current()) return null;
    let note: { title: string; body: string } | undefined;
    if (cmd.noteId !== undefined) {
      if (!vault.personal) return null;
      const get = { action: 'get', kind: 'note', id: cmd.noteId } as const;
      const result = checkedPrivateRecordReply(get, await vault.personal(owner, enrollment, expires, get));
      if (!result || result.action !== 'get') return null;
      note = { title: result.record.title, body: result.record.body };
    }
    const response = checkedPersonReply(cmd, { op: cmd.op, expires, assignment, ...(note && { note }) });
    if (!response || !await recheck() || !ledger.readyAsk(...pin, request, digest({ sessionId, assignment }))) return null;
    return response;
  }
  if (cmd.requestId === cmd.proposalId) return null;
  const key = digest({ sessionId, proposalId: cmd.proposalId });
  const saved = ledger.consumeProposal(...pin, key);
  if (!saved || typeof saved.sealed !== 'string' || !/^0x[0-9a-f]{64}$/.test(saved.sealed)) return null;
  const proposal = personAskProposal.parse(await vault.read(owner, saved.sealed as Hex));
  if (digest(proposal) !== saved.sealed || proposal.owner !== owner || proposal.iss !== iss ||
      proposal.chainId !== chainId || proposal.enrollment !== enrollment || proposal.sessionId !== sessionId ||
      askRequestRef(sessionId, proposal.requestId) !== saved.request || proposal.proposalId !== cmd.proposalId ||
      proposal.expires !== saved.deadline || proposal.expires > expires || proposal.created > now() ||
      proposal.expires <= now() || !current()) return null;
  // A proposal cannot move to a different assignment, even in the same session.
  // The runtime independently checks the resolved playbook digest before saving.
  const { assignment } = personAskAssignmentReply.parse(await vault.assignment(entitlement));
  if (digest({ sessionId, assignment }) !== saved.assignment || !await recheck() || proposal.expires <= now()) return null;
  return checkedPersonReply(cmd, { op: cmd.op, record: proposal.record, playbookDigest: proposal.playbookDigest, assignment });
}
