// THE `issuer` STEP'S CHECK (spec 461 §8.2 step 7, §8.3's first three lines) — what a stranger's software would check,
// done by the build from public surfaces and its own chain reads:
//   1. the DID document the Home serves at /a/<address>/did.json is the one the chain produces
//      (registry-kit `verifyIssuerDidDocument` against the chain view this build reads itself — never the runtime's);
//   2. every status list the Home serves is signed by ITS facet, within its 48 hours, and ≥ 131,072 entries
//      (verifiable-credentials `verifyStatusListJwt`, privacy-credentials `checkTokenStatus`).
// It returns findings; estate-oneclick/issuer.mts `issuerOutcome` turns them into the step's state.
import { verifyIssuerDidDocument, issuerDidWeb } from '@agenticprimitives/registry-kit';
import { decodeStatusList, verifyStatusListJwt } from '@agenticprimitives/verifiable-credentials';
import { checkTokenStatus } from '@agenticprimitives/privacy-credentials';
import { createPublicClient, http } from 'viem';
import { classifiedSignatureVerifier } from '../../apps/shared/src/classified-signature.ts';
import { STATUS_PURPOSES, facetLiveness, issuerDidChainView, issuerDidHost, statusListUrl, type EstateIssuerV1 } from '../../apps/shared/src/estate-issuer.ts';
import type { IssuerCheck } from '../estate-oneclick/issuer.mts';

export type FetchText = (url: string) => Promise<{ status: number; text: string }>;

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
  const did = issuerDidWeb(issuerDidHost(homeOrigin), issuer.agent);
  const chain = { id: issuer.chainId, name: 'estate-chain', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [input.rpcUrl] } } } as const;
  const pc = createPublicClient({ chain, transport: http(input.rpcUrl) });
  const live = await facetLiveness(issuer, { client: pc as never, signatures: classifiedSignatureVerifier(pc as never, { usv: input.usv }), nowMs: now });

  let document: IssuerCheck['document'];
  const served = await input.fetchText(`${new URL(homeOrigin).origin}/a/${issuer.agent.toLowerCase()}/did.json`);
  if (served.status !== 200) document = { ok: false, reason: `the Home answered ${served.status}: ${served.text.slice(0, 160)}` };
  else {
    let doc: unknown;
    try { doc = JSON.parse(served.text); } catch { doc = null; }
    const v = verifyIssuerDidDocument(doc, issuerDidChainView(issuer, live, homeOrigin));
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
      if (purpose === 'token') {
        const t = await checkTokenStatus({ idx: 0, uri: url }, r.text, { facet, nowSeconds: Math.floor(now / 1000) });
        lists.push(t.ok ? { url, ok: true, entries: 131_072 } : { url, ok: false, reason: `${t.reason}: ${t.detail}` });
        continue;
      }
      const v = await verifyStatusListJwt(r.text, { facet: facet as never, kid: `${did}#${facet.keyId}`, issuerDid: did, listUrl: url, nowMs: now });
      if (!v.ok) { lists.push({ url, ok: false, reason: `${v.reason}: ${v.detail}` }); continue; }
      lists.push({ url, ok: true, entries: (await decodeStatusList(v.list.credentialSubject.encodedList)).length * 8 });
    }
  }
  return { did, document, lists, ...(input.callerBlocked ? { callerBlocked: input.callerBlocked } : {}) };
}
