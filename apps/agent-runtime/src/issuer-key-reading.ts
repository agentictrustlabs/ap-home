// THE ISSUER-KEY READING, BOUND TO THIS RUNTIME (Ring 0 spec 466 §11.4 V3; the reading itself is
// @ap-home/shared/issuer-key-reading). One reading per request and per key facet: every credential a request
// verifies with the same key shares it, and a key facet the request does not use is not read.
//
// The head is the town chain's verified final head (`TOWN_FINALITY`, the binding the issuer agent's sender already
// uses); the reads go to this Worker's own reader (`RPC_URL`), pinned to that head's hash. A runtime with no finality
// service bound has no reading: the key is "not live", and nothing is read at `latest` in its place.
import type { Address } from 'viem';
import type { EstateIssuerV1, FacetLiveness } from '@ap-home/shared/estate-issuer';
import { headOfPort, issuerKeyReading, jsonRpcBatch, type BatchRpc, type VerifiedHeadSource } from '@ap-home/shared/issuer-key-reading';
import { finalitySource, jsonRpc, pinnedChainPort, type Finality } from '@ap-home/shared/verified-chain';

export interface IssuerKeyReadingEnv {
  RPC_URL?: string;
  TOWN_FINALITY?: Finality;
  TOWN_FINALITY_URL?: string;
  /** The chain deployment the finality service must name. Optional: absent, any epoch it names is taken. */
  TOWN_EPOCH?: string;
  UNIVERSAL_SIGNATURE_VALIDATOR?: string;
}

export interface IssuerKeyReadingPorts { head: VerifiedHeadSource; batch: BatchRpc; usv?: Address | string | null }

/** The ports from this Worker's settings. Throws when the reader or the finality service is not bound. */
export function issuerKeyReadingPorts(env: IssuerKeyReadingEnv, chainId: number): IssuerKeyReadingPorts {
  const rpc = env.RPC_URL?.trim();
  if (!rpc) throw Error('chain_reader_invalid');
  const port = pinnedChainPort({ chainId, rpc: jsonRpc(rpc), finality: finalitySource({ binding: env.TOWN_FINALITY, url: env.TOWN_FINALITY_URL }),
    ...(env.TOWN_EPOCH?.trim() ? { epoch: env.TOWN_EPOCH.trim() } : {}) });
  return { head: headOfPort(port), batch: jsonRpcBatch(rpc), usv: env.UNIVERSAL_SIGNATURE_VALIDATOR };
}

/**
 * `liveFacet(keyId)` for ONE request. The first question about a key starts its reading; every later question about
 * that key in this request gets the same answer. Nothing outlives the request: the next request reads again.
 * `ports` is called at most once, and a throw from it (nothing bound) is "not live" for every key.
 */
export function requestIssuerKeyReadings(issuer: EstateIssuerV1, ports: () => IssuerKeyReadingPorts, now: () => number = Date.now,
  report: (line: { kind: 'issuer_key_reading'; live: boolean; reads: number; batches: number; ms: number }) => void = (line) => console.log(JSON.stringify(line))) {
  const asked = new Map<string, Promise<FacetLiveness | undefined>>();
  let bound: IssuerKeyReadingPorts | Error | undefined;
  return (keyId: string): Promise<FacetLiveness | undefined> => {
    let reading = asked.get(keyId);
    if (!reading) {
      reading = (async () => {
        if (bound === undefined) { try { bound = ports(); } catch (e) { bound = e instanceof Error ? e : Error('chain_reader_invalid'); } }
        if (bound instanceof Error) return issuer.facets.some((f) => f.document.facet.keyId === keyId)
          ? { keyId, live: false as const, reason: 'unreadable: ' + bound.message.slice(0, 80) } : undefined;
        const started = now();
        const out = await issuerKeyReading(issuer, keyId, { ...bound, nowMs: started });
        // Counts and a duration only: no key, no agent, no block.
        if (out.liveness) report({ kind: 'issuer_key_reading', live: out.liveness.live, reads: out.reads, batches: out.batches, ms: now() - started });
        return out.liveness;
      })();
      asked.set(keyId, reading);
    }
    return reading;
  };
}
