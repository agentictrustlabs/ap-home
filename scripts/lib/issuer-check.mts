// THE `issuer` STEP'S CHECK (spec 461 §8.2 step 7, §8.3's first three lines) — what a stranger's software would check,
// done by the build from public surfaces and its own chain reads:
//   1. the DID document the Home serves at /a/<address>/did.json is the one the chain produces
//      (registry-kit `verifyIssuerDidDocument` against the chain view this build reads itself — never the runtime's);
//   2. every status list the Home serves is signed by ITS facet, within its 48 hours, and ≥ 131,072 entries
//      (verifiable-credentials `verifyStatusListJwt`, privacy-credentials `checkTokenStatus`).
// It returns findings; estate-oneclick/issuer.mts `issuerOutcome` turns them into the step's state.
import { verifyIssuerDidDocument, issuerDidWeb, issuerDidDocumentUrl, type IssuerDidChainView } from '@agenticprimitives/registry-kit';
import { decodeStatusList, verifyStatusListJwt } from '@agenticprimitives/verifiable-credentials';
import { checkTokenStatus } from '@agenticprimitives/privacy-credentials';
import { createPublicClient, http } from 'viem';
import { classifiedSignatureVerifier } from '../../apps/shared/src/classified-signature.ts';
import { STATUS_PURPOSES, facetLiveness, issuerDidChainView, issuerDidHost, statusListUrl, type EstateIssuerV1 } from '../../apps/shared/src/estate-issuer.ts';
import type { IssuerCheck } from '../estate-oneclick/issuer.mts';
import { CHAIN_POLL_MS } from './chain-poll.mts';

export type FetchText = (url: string) => Promise<{ status: number; text: string; mediaType: string }>;

// Health can move to a new version before Home sees its public document.
// Only retry that document's 404 during rollout. Check signatures and lists normally.
export async function readAfterIssuerDeploy(
  url: string, read: FetchText = readIssuerResource,
  wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
) {
  let result = await read(url);
  if (!new URL(url).pathname.endsWith('/did.json')) return result;
  for (const delay of [2000, 4000, 8000, 16000]) {
    if (result.status !== 404) break;
    await wait(delay);
    result = await read(url);
  }
  return result;
}

/** Public issuer artifacts only. A login page or a redirected document is not an issuer. */
export async function readIssuerResource(url: string, read: typeof fetch = fetch) {
  const res = await read(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
  if (res.redirected || (res.status >= 300 && res.status < 400)) throw Error('Issuer resource redirect refused');
  const mediaType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const cap = 1024 * 1024;
  const reader = res.body?.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', size = 0;
  if (reader) {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > cap) throw Error('Issuer resource exceeds one MiB');
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  return { status: res.status, text, mediaType };
}

export function verifyPublishedDid(doc: unknown, view: IssuerDidChainView, expectedIssuerDid: string) {
  // Enforce the pin here too while installed registry-kit releases are transitioning.
  if ((doc as { id?: unknown } | null)?.id !== expectedIssuerDid)
    return { ok: false as const, reason: 'document_mismatch', detail: 'The DID differs from the approved Home and issuer.' };
  const pinned = { ...view, expectedIssuerDid };
  return verifyIssuerDidDocument(doc, pinned);
}

export async function checkIssuerPublication(input: {
  issuer: EstateIssuerV1;
  homeOrigin: string;
  rpcUrl: string;
  usv?: string;
  fetchText: FetchText;
  callerBlocked?: string;
  nowMs?: number;
}): Promise<IssuerCheck> {
  const { issuer, homeOrigin } = input;
  const now = input.nowMs ?? Date.now();
  // A list the Home signs on its first read begins after this check started: each list is judged at the moment it
  // was read, or a fresh one reads as outside its window.
  const nowAt = () => input.nowMs ?? Date.now();
  const origin = new URL(homeOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== homeOrigin || /^\d+\.\d+\.\d+\.\d+$/.test(origin.hostname))
    throw Error('Issuer publication requires the approved HTTPS Home origin');
  const did = issuerDidWeb(issuerDidHost(homeOrigin), issuer.agent);
  const chain = { id: issuer.chainId, name: 'estate-chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [input.rpcUrl] } } } as const;
  const pc = createPublicClient({ pollingInterval: CHAIN_POLL_MS, chain, transport: http(input.rpcUrl) });
  const live = await facetLiveness(issuer, { client: pc as never, signatures: classifiedSignatureVerifier(pc as never, { usv: input.usv }), nowMs: now });

  let document: IssuerCheck['document'];
  const served = await input.fetchText(issuerDidDocumentUrl(did));
  if (served.status !== 200) document = { ok: false, reason: `the Home answered ${served.status}: ${served.text.slice(0, 160)}` };
  else if (!['application/did+json', 'application/did+ld+json', 'application/json'].includes(served.mediaType))
    document = { ok: false, reason: 'Unexpected DID document media type' };
  else {
    let doc: unknown;
    try { doc = JSON.parse(served.text); } catch { doc = null; }
    const v = verifyPublishedDid(doc, issuerDidChainView(issuer, live, homeOrigin), did);
    document = v.ok ? { ok: true } : { ok: false, reason: `${v.reason}: ${v.detail}` };
    const dead = live.filter((l) => !l.live);
    if (v.ok && dead.length) document = { ok: false, reason: `facets not live on chain: ${dead.map((l) => `${l.keyId} (${l.live ? '' : l.reason})`).join(', ')}` };
  }

  const lists: IssuerCheck['lists'] = [];
  for (const f of issuer.facets) {
    const facet = f.document.facet;
    for (const purpose of STATUS_PURPOSES[f.suite]) {
      const url = statusListUrl(homeOrigin, facet.keyId, purpose, 0);
      const r = await input.fetchText(url);
      if (r.status !== 200) {
        let reason = `the Home answered ${r.status}`;
        try { const j = JSON.parse(r.text) as { error?: string; reason?: string }; reason = [j.error, j.reason].filter(Boolean).join(': ') || reason; } catch { /* not JSON */ }
        lists.push({ url, ok: false, reason });
        continue;
      }
      if (r.mediaType !== (purpose === 'token' ? 'application/statuslist+jwt' : 'application/vc+jwt')) {
        lists.push({ url, ok: false, reason: 'Unexpected status list media type' });
        continue;
      }
      if (purpose === 'token') {
        const token = () => checkTokenStatus({ idx: 0, uri: url }, r.text, { facet, nowSeconds: Math.floor(nowAt() / 1000) });
        let t = await token();
        // As for the lists below: a token signed this second by a clock a little ahead is judged once more.
        if (!t.ok && t.reason === 'status_list_expired' && input.nowMs === undefined) { await new Promise((done) => setTimeout(done, 3000)); t = await token(); }
        lists.push(t.ok ? { url, ok: true, entries: 131_072 } : { url, ok: false, reason: `${t.reason}: ${t.detail}` });
        continue;
      }
      const verify = () => verifyStatusListJwt(r.text, { facet: facet as never, kid: `${did}#${facet.keyId}`, issuerDid: did, listUrl: url, nowMs: nowAt() });
      let v = await verify();
      // A list signed this second by a host whose clock is a little ahead of this one has not begun yet by ours, and
      // the verifier allows no skew. Judge it once more a few seconds on; a list truly past its window still fails.
      if (!v.ok && v.reason === 'status_list_expired' && input.nowMs === undefined) { await new Promise((done) => setTimeout(done, 3000)); v = await verify(); }
      if (!v.ok) { lists.push({ url, ok: false, reason: `${v.reason}: ${v.detail}` }); continue; }
      lists.push({ url, ok: true, entries: (await decodeStatusList(v.list.credentialSubject.encodedList)).length * 8 });
    }
  }
  return { did, document, lists, ...(input.callerBlocked ? { callerBlocked: input.callerBlocked } : {}) };
}
