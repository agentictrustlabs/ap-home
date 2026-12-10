// TELL THE INVITED PERSON. A steward invitation is a record at Home; recording it reaches nobody. This sends the
// invitee one message from the inviting steward's own agent (the ordinary messaging path, so it lands in their Home
// inbox like any other message). It never decides the invitation: a failure here is reported, and the invitation stands.
import type { Address } from '@agenticprimitives/types';
import type { Via } from '../home/onboarding';
import { approveMessagingContact, COMMUNITY_MESSAGING_VALIDITY_SECONDS } from './messaging-ceremony';
import { sendMessage } from './messaging-send';
import { stewardInvitationNotice } from './household-steward-invitation';

export async function notifyStewardInvitee(input: {
  person: Address; invitee: Address; via: Via; token: string;
  name?: string; kind?: string; brand: string; appUrl?: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    // One approval covers this new counterparty (a prompt on a wallet Home; none extra on passkey or KMS).
    await approveMessagingContact({ person: input.person, recipient: input.invitee.toLowerCase() as Address, via: input.via, token: input.token, validitySeconds: COMMUNITY_MESSAGING_VALIDITY_SECONDS });
    const notice = stewardInvitationNotice({ name: input.name, kind: input.kind, home: window.location.origin, brand: input.brand, appUrl: input.appUrl });
    await sendMessage({ person: input.person, recipient: input.invitee, subject: notice.subject, bodyText: notice.bodyText });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
