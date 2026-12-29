// The Worker form of mailbox-gateway.ts: the challenge by service binding, the caller's digest by var.
import { mailboxGateway, type MailboxGatewayTarget } from './mailbox-gateway.js';

export default {
  fetch: (request: Request, env: { MAILBOX_CHALLENGE: MailboxGatewayTarget; CALLER_SHA256: string }): Promise<Response> =>
    mailboxGateway({ target: env.MAILBOX_CHALLENGE, tokenSha256: env.CALLER_SHA256 })(request),
};
