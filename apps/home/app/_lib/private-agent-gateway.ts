// The private agent gate over HTTPS, for a Home that is not a Worker (agent-runtime src/private-agent-gateway.ts).
// Both settings, or neither: half of a configuration is an error. An answer that is not the gate's own throws, and
// sign-in fails: an outage must never read as "no private account", which would deploy a reserved person's account.
import type { PrivateAgentGate } from '@ap-home/shared/private-agent';

export function privateAgentGatewayBinding(url: string | undefined, token: string | undefined, send: typeof fetch = fetch): PrivateAgentGate | undefined {
  if (!url && !token) return undefined;
  if (!url || !token || !/^https:\/\/[a-z0-9.-]+$/.test(url) || !/^[A-Za-z0-9_-]{32,128}$/.test(token))
    throw new Error('PRIVATE_AGENT_GATE_URL and PRIVATE_AGENT_GATE_TOKEN are set together, as an https origin and its token');
  const ask = async (act: string, input: unknown): Promise<never> => {
    const res = await send(`${url}/v1/private-agent/${act}`, {
      method: 'POST', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(input),
    });
    const body = res.status === 200 ? ((await res.json()) as { answer?: unknown } | null) : null;
    if (!body || typeof body !== 'object' || !('answer' in body)) throw new Error(`the private agent gate did not answer (HTTP ${res.status})`);
    return body.answer as never;
  };
  return { workspace: (q) => ask('workspace', q), apps: (q) => ask('apps', q), open: (q) => ask('open', q), state: (q) => ask('state', q), act: (q) => ask('act', q), archive: (q) => ask('archive', q) };
}
