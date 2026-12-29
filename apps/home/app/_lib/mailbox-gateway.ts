// The mailbox challenge over HTTPS, for a Home that is not a Worker (agent-runtime src/evidence/mailbox-gateway.ts).
// Both settings, or neither: half of a configuration is an error, never a quiet return to the code in this store.
// An answer that is not the service's own throws, and the caller fails the sign-in (server/_lib/mailbox-challenge.ts).
import type { MailboxChallengeBinding } from '../../server/_lib/mailbox-challenge';

export function mailboxGatewayBinding(url: string | undefined, token: string | undefined, send: typeof fetch = fetch): MailboxChallengeBinding | undefined {
  if (!url && !token) return undefined;
  if (!url || !token || !/^https:\/\/[a-z0-9.-]+$/.test(url) || !/^[A-Za-z0-9_-]{32,128}$/.test(token))
    throw new Error('MAILBOX_CHALLENGE_URL and MAILBOX_CHALLENGE_TOKEN are set together, as an https origin and its token');
  const ask = async (act: string, input: unknown): Promise<never> => {
    const res = await send(`${url}/v1/mailbox/${act}`, {
      method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(input),
    });
    const body = res.status === 200 ? ((await res.json()) as { ok?: unknown } | null) : null;
    if (typeof body?.ok !== 'boolean') throw new Error(`the mailbox challenge did not answer (HTTP ${res.status})`);
    return body as never;
  };
  return { start: (i) => ask('start', i), check: (i) => ask('check', i), bind: (i) => ask('bind', i) };
}
