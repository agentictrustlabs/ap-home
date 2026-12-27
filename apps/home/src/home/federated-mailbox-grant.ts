// Called only by the separate, explicit approval in the email credential card.
// The sign-in ceremony neither produces this wire nor sees the private mailbox.
import type { Address } from '@agenticprimitives/types';
import { issueVaultRecordScopeDelegation, toWire } from '../lib/delegation';
import { INTERACTIONS_SERVICE_SA, MCP_SERVER_ID } from '../lib/inbox-delivery';
import { resolveVia, signHashFor } from './onboarding';

export async function mailboxGrant(agent: Address, token: string, via: string, credential?: string) {
  // An estate must explicitly configure the delegate before asking for a signature.
  const configured = process.env.NEXT_PUBLIC_INTERACTIONS_SERVICE_SA?.trim().toLowerCase();
  if (!INTERACTIONS_SERVICE_SA || configured !== INTERACTIONS_SERVICE_SA.toLowerCase() ||
      !/^0x[a-f0-9]{40}$/i.test(configured) || /^0x0{39}[01]$/i.test(configured) ||
      configured === agent.toLowerCase() || !MCP_SERVER_ID || MCP_SERVER_ID.includes('*'))
    throw Error('mailbox_service_unavailable');
  const sign = await signHashFor(resolveVia(credential, via),agent,{token});
  return toWire(await issueVaultRecordScopeDelegation(agent, INTERACTIONS_SERVICE_SA, [{
    server:MCP_SERVER_ID, resources:['vault:credential.federated:mailbox'], ops:['read','write'],
  }], sign, 75 * 60));
}
