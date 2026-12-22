import { sendSubjectAskOverWire, subjectAsk } from '@agenticprimitives/a2a';
import { CARD_PATH, STATUS_PATH, inspectStatus, observation, statusQuestion } from '@ap-home/shared/pairwise-status';
import { pairwiseSubjectPort } from './subject-hop-credential';

const refuse = () => new Error('pairwise status exchange refused');

/** No bearer or actual session is placed in the profile. A local marker exercises the
 * credential-removal path. Only two origins from the deployment can ever be reached. */
export async function queryPairwiseStatus(
  deps: Parameters<typeof pairwiseSubjectPort>[0], person: `0x${string}`,
  home: string | undefined, edge: string | undefined, send: typeof fetch = fetch,
) {
  if (!home || !edge || home === edge || [home, edge].some(s => new URL(s).origin !== s || !s.startsWith('https://'))) throw refuse();
  const subjectFor = pairwiseSubjectPort(deps, person);
  const observed = new Set<string>();
  const receipts: string[] = [];
  const nonce = crypto.randomUUID();
  const profile = subjectAsk({
    request: statusQuestion(),
    asker: { agent: person, credential: { kind: 'home-session', token: 'local-marker-' + nonce } },
    correlation: { operationId: nonce, runRef: nonce, stepRef: 'status', intentDigest: '0x' + 'a'.repeat(64) },
  });
  for (const origin of [home, edge, home]) {
    const audience = origin + STATUS_PATH;
    const cardUrl = origin + CARD_PATH;
    let expected = '', derived = '';
    const outcome = await sendSubjectAskOverWire({
      cardUrl, profile, traceparent: '00-' + nonce.replaceAll('-', '') + '-123456789abcdef0-01',
      pairwiseSubjectFor: async aud => {
        if (aud !== audience) throw refuse();
        derived = await subjectFor(aud);
        return derived;
      },
      fetch: async (url, init) => {
        const headers = new Headers(init.headers);
        headers.forEach((_, key) => { if (!['accept', 'content-type', 'a2a-version'].includes(key)) throw refuse(); });
        if (init.method === 'POST' && url === audience && typeof init.body === 'string') {
          const seen = inspectStatus(init.body, audience);
          if (!seen || !derived || seen.subject !== derived || init.body.includes(nonce)
            || init.body.toLowerCase().includes(person.toLowerCase())) throw refuse();
          for (const field of Object.values(seen)) {
            if (observed.has(field)) throw refuse();
            observed.add(field);
          }
          expected = await observation(audience, seen.subject, seen.hop);
        } else if (init.method !== 'GET' || url !== cardUrl || init.body) throw refuse();
        // workerd accepts only manual or follow. Refuse redirects before any second request.
        const response = await send(url, { ...init, redirect: 'manual' });
        if (response.status >= 300 && response.status < 400) throw refuse();
        return response;
      },
    });
    if (!outcome.ok || !expected || outcome.envelope.online !== true || outcome.envelope.receipt !== expected) throw refuse();
    receipts.push(expected);
  }
  return { origins: [home, edge, home], receipts };
}
