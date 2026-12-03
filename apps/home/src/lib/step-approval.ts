// THE STEP'S APPROVAL, BESIDE THE MANDATE, AS THE BROWSER BUILDS IT (aims-w2 H12 point 7; spec 448 §0).
//
// A high-risk act on her own authority needs her mandate AND her approval of the step. The runtime offers what the
// approval binds (`stepApproval` on `authority_required`); the Home computes the approval's digest ITSELF, under the
// mandate digest it computed, so her one operation approves both and the resume finds the approval already given.
//
// The ONE definition is Ring 0's: orchestration `approvalBindingFor` / `approvalDigest`, wrapped by harness
// `approvalsToSignWithMandate`. Neither package has a browser-safe entry the Home can load (the harness root carries
// Worker-only code; orchestration is not a Home dependency), so this file restates the mandate-anchored binding field
// for field — `{schema:'ap.approval.v1', mandateRef, runRef:'mandate:<ref>', stepRef, planDigest, toolId, capabilityId,
// argsDigest, obligationKind, obligationIndex, approver}`, SHA-256 over RFC 8785 JSON — and
// `step-approval.test.ts` holds it byte-equal to `approvalsToSignWithMandate` for every shape. Remove when Ring 0
// publishes a browser-safe subpath (named in the fix report).
//
// What the digest can be is fixed HERE, not by the runtime: it is a SHA-256 over a JSON document tagged
// `ap.approval.v1` naming THIS mandate. A runtime cannot steer it into a delegation hash or an operation hash, and an
// approval of it is useless under any other mandate.
import type { Hex } from 'viem';

/** What the runtime offers (runtime `StepApprovalWithMandateV1`). */
export interface StepApprovalOffer {
  approver: string;
  stepRef: string; toolId: string; capabilityId: string;
  args: Record<string, unknown>;
  obligations: Array<{ kind: string }>;
}

const jcsString = (s: string): string => {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (n < 0xdc00 || n > 0xdfff) throw new Error('lone surrogate in a string');
      out += s[i]! + s[i + 1]!; i++; continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) throw new Error('lone surrogate in a string');
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += '\\\\';
    else if (c < 0x20) out += c === 0x08 ? '\\b' : c === 0x09 ? '\\t' : c === 0x0a ? '\\n' : c === 0x0c ? '\\f' : c === 0x0d ? '\\r' : `\\u${c.toString(16).padStart(4, '0')}`;
    else out += s[i];
  }
  return `${out}"`;
};

/** RFC 8785 canonical JSON, bigints as decimal strings — orchestration's `canonicalJson` (keys by UTF-16 code unit). */
export function canonicalJson(v: unknown, depth = 0): string {
  if (v === undefined) return 'null';
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean': return v ? 'true' : 'false';
    case 'string': return jcsString(v);
    case 'bigint': return `"${v.toString()}"`;
    case 'number': if (!Number.isFinite(v)) throw new Error('non-finite number'); return Object.is(v, -0) ? '0' : String(v);
    case 'object': break;
    default: throw new Error(`${typeof v} is not JSON`);
  }
  if (depth >= 256) throw new Error('nesting too deep');
  if (Array.isArray(v)) {
    return `[${v.map((x, i) => { if (!(i in v) || x === undefined) throw new Error('not JSON'); return canonicalJson(x, depth + 1); }).join(',')}]`;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) throw new Error('not a plain object');
  const rec = v as Record<string, unknown>;
  const keys = Object.keys(rec).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.filter((k) => rec[k] !== undefined).map((k) => `${jcsString(k)}:${canonicalJson(rec[k], depth + 1)}`).join(',')}}`;
}

const sha256Hex = async (s: string): Promise<string> => {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

/** The offer, shape-checked and held to the delegator: an approved hash in HER operation answers only for her. */
export function stepApprovalOf(reply: { delegator: string; stepRef: string; capability: string; stepApproval?: unknown }): StepApprovalOffer | null {
  const o = reply.stepApproval as StepApprovalOffer | undefined;
  if (!o) return null;
  const ok = typeof o === 'object' && typeof o.approver === 'string' && /^0x[0-9a-fA-F]{40}$/.test(o.approver)
    && o.approver.toLowerCase() === reply.delegator.toLowerCase()
    && typeof o.stepRef === 'string' && o.stepRef === reply.stepRef
    && typeof o.toolId === 'string' && o.toolId.length > 0
    && typeof o.capabilityId === 'string' && o.capabilityId === reply.capability
    && !!o.args && typeof o.args === 'object' && !Array.isArray(o.args)
    && Array.isArray(o.obligations) && o.obligations.length > 0 && o.obligations.every((x) => x && x.kind === 'second-party-approval');
  if (!ok) throw new Error('the agent asked for an approval of this step that is not hers to give here — nothing was signed');
  return o;
}

/** The digests of her approval of this step under the mandate `mandateRef`, one per obligation, in the loop's order. */
export async function stepApprovalDigests(offer: StepApprovalOffer, mandateRef: Hex, planDigest: string): Promise<Hex[]> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(mandateRef)) throw new Error('the mandate digest is required — an approval names the mandate it is for');
  if (typeof planDigest !== 'string' || !planDigest) throw new Error('the mandate is not bound to a checked plan — no approval is bound to it');
  const m = mandateRef.toLowerCase();
  const argsDigest = `sha256-jcs-v1:${await sha256Hex(canonicalJson(offer.args))}`;
  const out: Hex[] = [];
  for (let i = 0; i < offer.obligations.length; i++) {
    const binding = {
      mandateRef: m, runRef: `mandate:${m}`, stepRef: offer.stepRef, planDigest,
      toolId: offer.toolId, capabilityId: offer.capabilityId, argsDigest,
      obligationKind: offer.obligations[i]!.kind, obligationIndex: i, approver: offer.approver.toLowerCase(),
    };
    out.push(`0x${await sha256Hex(canonicalJson({ schema: 'ap.approval.v1', ...binding }))}` as Hex);
  }
  return out;
}

/** The words the card and the voice say for it. */
export const stepApprovalWords = (capabilityWords: string): string =>
  `your own approval of this step (${capabilityWords}) — a high-risk act needs it, and it counts only under this authority`;
