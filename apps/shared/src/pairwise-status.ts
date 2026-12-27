// Spec 442 §4.1 / 450 M10. A public, read-only A2A capability on the estate's existing
// Home and edge. The pseudonym grants no authority. No caller-chosen question, logs or storage.
import {
  pairwiseAskerCardExtension, pairwiseSubjectAsk, routedAskOf, subjectAskMessage, SUBJECT_ANSWER_ARTIFACT,
} from '@agenticprimitives/a2a';

export const STATUS_PATH = '/a2a/pairwise-status';
export const CARD_PATH = STATUS_PATH + '/card';
export const statusQuestion = () => ({ goal: 'status', capability: 'estate.status', args: {} });

export function statusCard(origin: string) {
  const url = origin + STATUS_PATH;
  return {
    name: 'Estate status', description: 'Public service availability', version: '1.0',
    supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { extensions: [pairwiseAskerCardExtension(url)] },
  };
}

export async function observation(audience: string, subject: string, hop: string) {
  const bytes = new TextEncoder().encode(JSON.stringify([audience, subject, hop]));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
}

// Check the entire wire shape, even metadata outside the extension. Rebuild from only the
// permitted fields with the same published package as the sender. Never reflect submitted data.
export function inspectStatus(body: string, audience: string) {
  if (body.length > 4096) return null;
  try {
    const rpc = JSON.parse(body);
    const message = rpc.params.message;
    const profile = routedAskOf(message);
    if (!profile || !('pairwise' in profile)) return null;
    const { asker, correlation } = profile.pairwise;
    const { operationId, intentDigest } = correlation;
    if (asker.audience !== audience || !/^hop_[a-f0-9]{32}$/.test(operationId)
        || !/^0x[a-f0-9]{64}$/.test(intentDigest) || !/^0x[a-f0-9]{64}$/.test(message.messageId)) return null;
    const clean = subjectAskMessage(pairwiseSubjectAsk({
      request: statusQuestion(), asker: { pairwise: asker.pairwise, audience },
      correlation: { operationId, runRef: operationId, stepRef: 'hop', intentDigest },
    }));
    const expected = { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { ...clean, messageId: message.messageId } } };
    if (JSON.stringify(expected) !== body) return null;
    return { subject: asker.pairwise, hop: operationId, digest: intentDigest, messageId: String(message.messageId) };
  } catch { return null; }
}

export async function serveStatus(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const refuse = (status = 400) => new Response(null, { status });
  if (url.search || url.protocol !== 'https:') return refuse();
  if (url.pathname === CARD_PATH && req.method === 'GET') return Response.json(statusCard(url.origin));
  if (url.pathname !== STATUS_PATH || req.method !== 'POST') return refuse(405);
  if (['authorization', 'cookie', 'a2a-session', 'baggage', 'tracestate'].some(k => req.headers.has(k))) return refuse();
  // Platforms can attach their own trace id at ingress. Check outgoing trace headers before fetch.
  const size = Number(req.headers.get('content-length'));
  if (!Number.isSafeInteger(size) || size < 1 || size > 4096) return refuse(413);
  const seen = inspectStatus(await req.text(), url.href);
  if (!seen) return refuse();
  const receipt = await observation(url.href, seen.subject, seen.hop);
  return Response.json({ jsonrpc: '2.0', id: 1, result: { task: {
    id: crypto.randomUUID(), contextId: crypto.randomUUID(), status: { state: 'TASK_STATE_COMPLETED' },
    artifacts: [{ name: SUBJECT_ANSWER_ARTIFACT, parts: [{ data: { online: true, receipt } }] }],
  } } }, { headers: { 'cache-control': 'no-store' } });
}
