// Ring 0 spec 472. THE SAME DOOR, for a person whose account is not deployed.
//
// An app they allowed asks their agent exactly as it would ask a deployed person's: `POST /harness/ask`, one supplied
// `library.*` step. What the estate registered the app for (`APP_STEPS`) decides the step and the folder, as for anyone.
// The step runs the ordinary Library code. Only two things differ: the app signs the ask with its own key instead of
// presenting a delegation, and the records come from the vault's binding for undeployed accounts, which checks the
// permission itself in the statement that opens them. No other tool runs here and no model is asked.
//
// The account is not a deployed agent yet, so there is no durable run and no `runRef`: the vault's own audit has the access.
import { APP_ASK_SCHEME, appAsk, appAskDigest, type AppAsk, type AppLibraryReply, type AppRefusal, type PersonAppLibrary } from '@ap-home/shared/app-access';
import { privateSignInHomeOf } from '@ap-home/shared/private-agent';
import type { InvokeContext } from '@agenticprimitives/orchestration';
import { requestBodyHash } from '@agenticprimitives/a2a/standard';
import { recoverAddress } from 'viem';
import { appGrantedStep, confineToFolder } from './app-ask-policy.js';
import { LIBRARY_FILES_LIST, LIBRARY_FILE_READ, LIBRARY_FILE_SAVE, isEntry, libraryInvoker, type LibraryEntry, type LibraryToolDeps } from './library-tools.js';

const MAX = 160 * 1024, TEXT_MAX = 60_000;
const STATUS: Record<AppRefusal, number> = { not_allowed: 403, deployed: 409, conflict: 409, full: 409, busy: 429, unavailable: 503 };
const LIBRARY = new Set<string>([LIBRARY_FILES_LIST, LIBRARY_FILE_READ, LIBRARY_FILE_SAVE]);
class Refused extends Error { constructor(readonly why: AppRefusal) { super(why); } }
type Env = { APP_VAULT?: PersonAppLibrary; APP_STEPS?: string; ESTATE_ID?: string; CHAIN_ID?: string };
type Body = { addressee?: string; message?: string; plan?: { steps?: Array<{ toolId: string; args: Record<string, unknown> }> } };

const json = (status: number, body: object) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const refuse = (why: AppRefusal) => json(STATUS[why], { ok: false, error: why });

/** The Library's own ports over one app's folder. A document waits for its index entry, so the two are saved together.
 *  The Library reads some records leniently (a failed read as "none"). `failed` keeps what the vault really said. */
export function appFolder(vault: PersonAppLibrary, ask: AppAsk, id?: string): LibraryToolDeps & { failed(): Refused | null } {
  let refusal: Refused | null = null;
  const did = (r: AppLibraryReply) => { if ('refused' in r) throw refusal = new Refused(r.refused); return r; };
  const asked = (q: Parameters<PersonAppLibrary['library']>[0]) => vault.library(q).catch(() => { throw refusal = new Refused('unavailable'); }).then(did);
  let view: Promise<Extract<AppLibraryReply, { op: 'read' }>> | undefined, document: Record<string, unknown> | undefined;
  const docs = new Map<string, unknown>();
  const read = (ids: string[]) => asked({ ask, command: { op: 'read', ids } }).then(r => {
    if (r.op !== 'read') throw new Refused('unavailable');
    for (const i of ids) docs.set(i, r.documents[i] ?? null);
    return r;
  });
  const index = () => view ??= read(id ? [id] : []);
  const get = async (owner: string, type: string): Promise<unknown> => {
    if (owner !== ask.owner) throw new Refused('not_allowed');
    if (type === 'content.catalog') return structuredClone((await index()).entries);
    if (type === 'content.catalog.root') return null; // paged only once deployed; the vault refuses one that is
    const doc = type.startsWith('content.artifact.') ? type.slice(17) : null;
    if (!doc) throw new Refused('not_allowed');
    await index();
    if (!docs.has(doc)) await read([doc]);
    return docs.get(doc);
  };
  return {
    failed: () => refusal,
    readSubjectRecord: get,
    // A failure is thrown, never an empty Library.
    readSubjectRecordStatus: async (owner, type) => ({ ok: true, data: await get(owner, type) }),
    writeSubjectRecord: async (owner, type, record) => {
      if (owner !== ask.owner) throw new Refused('not_allowed');
      if (type.startsWith('content.artifact.') && !document) { document = record as Record<string, unknown>; return { ok: true }; }
      const entry = type === 'content.catalog' && document ? (record as LibraryEntry[]).find(e => isEntry(e) && e.id === document!.id) : undefined;
      if (!entry || !document) throw new Refused('not_allowed');
      await asked({ ask, command: { op: 'save', base: (await index()).base, entry: { ...entry }, document } });
      return { ok: true };
    },
  };
}

/** Null when the request does not use this scheme: every other caller goes on to the ordinary checks. */
export async function appLibraryAsk(headers: Headers, raw: string, env: Env, claim: (owner: string, digest: string, expiresAtMs: number) => Promise<boolean>): Promise<Response | null> {
  const [scheme, token, extra] = (headers.get('authorization') ?? '').split(' ');
  if (scheme !== APP_ASK_SCHEME) return null;
  try {
    if (extra !== undefined || headers.has('cookie') || headers.has('origin')) return refuse('not_allowed');
    if (!token || token.length > 2048 || raw.length > MAX) return json(413, { ok: false, error: 'invalid_request' });
    const parsed = appAsk.safeParse(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(token.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)))));
    const home = privateSignInHomeOf(env), vault = env.APP_VAULT;
    if (!parsed.success) return json(400, { ok: false, error: 'invalid_request' });
    if (!home || !vault) return refuse('unavailable');
    const ask = parsed.data, { signature, ...terms } = ask, digest = appAskDigest(terms);
    if (ask.iss !== home.iss || ask.chainId !== home.chainId || ask.bodyHash !== requestBodyHash(raw).toLowerCase() || Math.abs(Date.now() / 1000 - ask.at) > 60) return refuse('not_allowed');
    const app = await recoverAddress({ hash: digest, signature });
    const body = JSON.parse(raw) as Body, step = appGrantedStep(body, { delegate: app, person: ask.owner }, env.APP_STEPS);
    if (!step || !LIBRARY.has(step)) return json(403, { ok: false, error: 'not_available_before_deployment' });
    confineToFolder(body, step);
    // Each signed ask is good once, at this person's own agent.
    if (!await claim(ask.owner, digest, (ask.at + 120) * 1000)) return refuse('not_allowed');
    const { args } = body.plan!.steps![0]!;
    if (typeof args.text === 'string' && args.text.length > TEXT_MAX) return json(413, { ok: false, error: 'invalid_request' });
    const run = async () => {
      const deps = appFolder(vault, ask, step === LIBRARY_FILE_READ && typeof args.id === 'string' ? args.id : undefined);
      const out = await libraryInvoker(deps, ask.owner, ask.owner)(
        step, { ...args }, { step: { toolId: step, args }, index: 0, intent: { goal: body.message ?? '' } } as unknown as InvokeContext);
      const failed = deps.failed();
      if (failed) throw failed;
      return out;
    };
    let result: unknown;
    // Another of this person's saves moved the index in between. Theirs is kept and this one goes on top of it.
    for (let tries = 1; ; tries++) {
      try { result = await run(); break; } catch (e) { if (!(e instanceof Refused) || e.why !== 'conflict' || tries === 4) throw e; }
    }
    return json(200, { ok: true, reply: { kind: 'done', results: [{ toolId: step, result }] } });
  } catch (e) { return refuse(e instanceof Refused ? e.why : 'unavailable'); }
}
