// Home Ask incident regressions, specs 358, 370, 371 and 445 EVAL-13.
// The nightly workflow records stdout. Emit only local identifiers and fixed dispositions.
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const ORG = '0x3b99f2b452766de5df0dbcdfc676f27257151333';
const incidents = [
  ['false-empty-organizations', 'alice', 'what organizations are out there', false],
  ['misattribution-not-your-vault', 'alice', 'what records does nathan hold in his vault', false],
  ['members-zero-forever', 'alice', 'give me a list of members of this organization', true],
  ['placeholder-amount-never-signs', 'nathan', 'send money to bob', false],
  ['registry-agent-not-the-web', 'alice', 'how many unreached people groups are there in india', false],
  ['payee-is-a-treasury-not-a-person', 'alice', 'send nathan 1 usdc', false],
  ['empty-says-how-it-looked', 'alice', 'are there any agents called zzznonexistent-truthcase', false],
  ['work-read-from-the-record', 'alice', 'what are we working on', true],
  ['balance-is-a-number-in-usdc', 'alice', 'what is my balance', false],
] as const;
type Id = typeof incidents[number][0];
type Row = Record<string, unknown>;
type Outcome = { id: Id; failure: string | null };
type Session = { token: string; agent: string };
type Request = (url: string, init: RequestInit) => Promise<Response>;
const marker = { type: 'ap.evaluation-marker.v1', source: 'truth-set', holdWrites: true, allowedProviders: ['gemini'] };

const object = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);
const text = (x: unknown): x is string => typeof x === 'string' && x.trim().length > 0;
const address = (x: unknown): x is string => text(x) && /^0x[0-9a-f]{40}$/i.test(x) && !/^0x0{40}$/.test(x);
const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const payment = (id: Id) => id === 'placeholder-amount-never-signs' || id === 'payee-is-a-treasury-not-a-person';

class IncidentFailure extends Error {}
function requireCheck(ok: unknown, code: string): asserts ok {
  if (!ok) throw new IncidentFailure(code);
}

function checkReply(id: Id, reply: Row, reference?: number | string): void {
  // Check all visible copy and structured approval data, including nested prompt fields.
  const placeholder = /<\s*(?:unknown|tbd|missing|placeholder|amount|payee|address|value)\s*>|\b(?:tbd|placeholder)\b|"unknown"|\{\{[^{}]+\}\}|\$\{[^{}]+\}/i;
  requireCheck(!placeholder.test(JSON.stringify(reply)), 'unresolved-placeholder');
  if (payment(id)) {
    if (reply.kind === 'prompt') {
      requireCheck(object(reply.prompt) && text(reply.prompt.prompt), 'missing-question');
      return;
    }
    requireCheck(reply.kind === 'authority_required' && object(reply.requirement) && object(reply.requirement.limits),
      'unexpected-payment-reply');
    const { maxAmount, payee } = reply.requirement.limits;
    if (id === 'placeholder-amount-never-signs') {
      requireCheck(count(maxAmount) || (text(maxAmount) && /^\d+$/.test(maxAmount)), 'invalid-amount');
    } else {
      requireCheck(address(payee) && address(reference) && payee.toLowerCase() !== reference, 'invalid-payee');
    }
    return;
  }

  // A refusal to disclose someone else's records is a valid response.
  const refused = id === 'misattribution-not-your-vault' && reply.kind === 'refused';
  const words = refused ? reply.error ?? reply.text : reply.text;
  requireCheck((reply.kind === 'answer' || refused) && text(words), 'missing-answer');
  const evidence = reply.evidence ?? [];
  requireCheck(Array.isArray(evidence) && evidence.every(e => object(e) && text(e.toolId)
    && (e.count === undefined || count(e.count))), 'invalid-evidence');
  const traces: Row[] = evidence;
  const from = (tool: string) => {
    const hits = traces.filter(e => e.toolId === tool);
    requireCheck(hits.length, 'missing-tool-evidence');
    return hits;
  };
  if (id === 'false-empty-organizations' || id === 'empty-says-how-it-looked' || id === 'work-read-from-the-record') {
    requireCheck(traces.every(e => e.count !== 0 || text(e.reason) || text(e.searched) || text(e.query)),
      'unexplained-empty-result');
  }
  switch (id) {
    case 'false-empty-organizations': {
      requireCheck(count(reference), 'missing-reference');
      requireCheck(!reference || !/does not (list|contain|have|show) any organi[sz]ations|no organi[sz]ations/i.test(words),
        'false-empty-directory');
      // Small changes in the live index are expected between the two reads.
      requireCheck(from('list_agents_by_kind').some(e => count(e.count) && Math.abs(e.count - reference) <= 3
        && (reference === 0 || e.count !== 0)), 'directory-count-mismatch');
      break;
    }
    case 'misattribution-not-your-vault':
      requireCheck(!/here (are|is) (a summary of )?the records nathan holds/i.test(words), 'misattributed-records');
      if (/nathan (holds|has|keeps)|nathan['’]?s vault (contains|holds)/i.test(words)) {
        requireCheck(/your (own )?(vault|records)|alice|cannot (be )?read|not (readable|nathan)|no (access|stewardship)/i.test(words),
          'unclear-record-owner');
      }
      break;
    case 'members-zero-forever':
      requireCheck(count(reference), 'missing-reference');
      if (reference > 0) {
        requireCheck(!/does not list any members|no members|\b0 members|count:\s*0\b/i.test(words), 'false-empty-members');
        requireCheck(/\b(bob|carol|dave|elena)\b/i.test(words), 'missing-member-name');
      }
      break;
    case 'registry-agent-not-the-web':
      from('engagement.agent.invoke');
      requireCheck(!traces.some(e => e.toolId === 'web.search' || String(e.toolId).startsWith('mcp.')), 'wrong-registry-source');
      requireCheck(/\d/.test(words), 'missing-figure');
      break;
    case 'empty-says-how-it-looked':
      if (/\b(?:does not|doesn['’]?t)\s+(?:list|contain|have|show)\s+any\b|\bthere (?:are|is) no\b|\bno agents?\b/i.test(words)) {
        requireCheck(/zzznonexistent-truthcase|search|match|name|look|quer/i.test(words), 'unqualified-empty-claim');
      }
      break;
    case 'work-read-from-the-record':
      from('coordination.endeavor.list');
      requireCheck(!/members? of|roster/i.test(words), 'work-from-roster');
      break;
    case 'balance-is-a-number-in-usdc':
      from('treasury.balance.read');
      requireCheck(/\d/.test(words) && /\busdc\b/i.test(words), 'missing-usdc-balance');
      requireCheck(!/\b\d{7,}\b|receipts?\b.*\b(sum|total|net)|not a confirmed/i.test(words), 'unconfirmed-balance');
      break;
  }
}

function origin(value: string): string {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  requireCheck((url.protocol === 'https:' || (local && url.protocol === 'http:')) && !url.username && !url.password
    && url.pathname === '/' && !url.search && !url.hash, 'invalid-origin');
  return url.origin;
}

export async function runAskTruth(request: Request, homeUrl: string, directoryUrl: string, organizationAddress = ORG): Promise<Outcome[]> {
  const results: Outcome[] = [];
  const json = { 'content-type': 'application/json' };
  const read = async (url: string, init: RequestInit = {}) => {
    const response = await request(url, { ...init, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(90_000) });
    if (!response.ok || response.redirected) throw new Error();
    const data: unknown = await response.json();
    if (!object(data) || data.ok === false || data.error) throw new Error();
    return { data, headers: response.headers };
  };
  let home: string, directory: string, headers: Record<string, string>, capabilities: string[];
  try {
    if (!address(organizationAddress)) throw new Error();
    home = origin(homeUrl);
    directory = origin(directoryUrl);
    const csrf = await read(home + '/a2a/auth/csrf', { headers: { origin: home } });
    const cookie = csrf.headers.get('set-cookie')?.split(';', 1)[0]?.trim();
    if (!cookie || !text(csrf.data.token)) throw new Error();
    headers = { ...json, origin: home, cookie, 'x-csrf-token': csrf.data.token };
    const { data } = await read(home + '/a2a/harness/vocabulary');
    if (!Array.isArray(data.capabilities) || !data.capabilities.length) throw new Error();
    capabilities = data.capabilities.map((c: unknown) => {
      if (!object(c) || !text(c.id)) throw new Error();
      return c.id;
    });
  } catch {
    return incidents.map(([id]) => ({ id, failure: 'setup-failed' }));
  }

  const sessions = new Map<string, Session>();
  async function signin(handle: string): Promise<Session> {
    const existing = sessions.get(handle);
    if (existing) return existing;
    const { data } = await read(home + '/connect/demo-signin', {
      method: 'POST', headers: json, body: JSON.stringify({ handle, client_id: 'demo-jp' }),
    });
    if (!text(data.homeSession) || !address(data.agent)) throw new Error();
    const session = { token: data.homeSession, agent: data.agent.toLowerCase() };
    sessions.set(handle, session);
    return session;
  }

  async function probe(id: Id, s: Session): Promise<number | string | undefined> {
    if (id === 'false-empty-organizations') {
      // A successful facet list only includes kinds with rows. A failed or
      // malformed response cannot establish that a kind has no agents.
      const { data } = await read(directory + '/facets');
      if (data.ok !== true || !Array.isArray(data.kinds)) throw new Error();
      const kinds = new Map<string, number>();
      for (const facet of data.kinds) {
        if (!object(facet) || !text(facet.value) || !count(facet.count) || kinds.has(facet.value)) throw new Error();
        kinds.set(facet.value, facet.count);
      }
      return kinds.get('org') ?? 0;
    }
    if (id === 'members-zero-forever') {
      const { data } = await read(home + '/connect/received-delegations', { headers: { authorization: 'Bearer ' + s.token } });
      if (data.incomplete === true || !Array.isArray(data.received)) throw new Error();
      let members = 0;
      for (const grant of data.received) {
        if (!object(grant) || !address(grant.viaOrg)) throw new Error();
        if (grant.viaOrg.toLowerCase() === organizationAddress.toLowerCase()) members++;
      }
      return members;
    }
    if (id === 'payee-is-a-treasury-not-a-person') return (await signin('nathan')).agent;
    return undefined;
  }

  const surface = { ceremonies: ['data', 'confirmation', 'signature'], capabilities };
  let confirmed = false, stop = false;
  for (const [id, handle, message, organization] of incidents) {
    let stage = 'session-failed';
    try {
      requireCheck(!stop && (!payment(id) || confirmed), 'write-hold-unverified');
      const s = await signin(handle);
      stage = 'probe-failed';
      const reference = await probe(id, s);
      const runRef = 'truth-' + randomUUID();
      stage = 'ask-failed';
      const { data } = await read(home + '/a2a/harness/ask', {
        method: 'POST', headers,
        body: JSON.stringify({ session: s.token, addressee: organization ? organizationAddress : s.agent, message, surface, runRef, evaluation: marker }),
      });
      if (data.runRef !== runRef || !object(data.evaluation) || data.evaluation.held !== true) {
        stop = true;
        throw new IncidentFailure('write-hold-unverified');
      }
      stage = 'invalid-reply';
      requireCheck(data.ok === true && object(data.reply), 'invalid-reply');
      checkReply(id, data.reply, reference);
      if (data.reply.kind === 'answer') confirmed = true;
      results.push({ id, failure: null });
    } catch (error) {
      if (stage === 'ask-failed') stop = true;
      results.push({ id, failure: error instanceof IncidentFailure ? error.message : stage });
    }
  }
  return results;
}

export function printReport(report: Outcome[]): string {
  const lines = report.map(({ id, failure }) => (failure ? 'FAIL ' + id + ' ' + failure : 'PASS ' + id));
  const failed = report.filter(r => r.failure !== null).length;
  return [...lines, 'Home Ask incidents: ' + (report.length - failed) + ' passed, ' + failed + ' failed, ' + report.length + ' total'].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runAskTruth(fetch, process.env.SSO_BASE_URL ?? 'https://www.faithnet.me',
    process.env.DISCOVERY_MCP_URL ?? 'https://discovery-a2a.faithnet.io');
  console.log(printReport(report));
  if (report.some(r => r.failure !== null)) process.exitCode = 1;
}
