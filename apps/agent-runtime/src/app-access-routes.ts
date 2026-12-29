// Spec 471 step 2. The runtime's two doors to a reserved person's app records. Neither decides: the first carries an
// app-signed request to the private gate, the second carries what the runtime verified about a deployed account.
// Never log a request, a record or its name.
import { appCarryRequest, appRecordRequest, type AppRecordReply, type ReservedAppRecords } from '@ap-home/shared/app-access';
import { privateSignInHomeOf } from '@ap-home/shared/private-agent';

const MAX = 64 * 1024;
const STATUS: Record<Extract<AppRecordReply, { refused: string }>['refused'], number> = {
  not_allowed: 403, deployed: 409, conflict: 409, full: 409, busy: 429, unavailable: 503,
};
const json = (status: number, body: object) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const answer = (r: AppRecordReply | null | undefined) => !r ? json(503, { ok: false, error: 'unavailable' })
  : 'refused' in r ? json(STATUS[r.refused], { ok: false, error: r.refused }) : json(200, { ok: true, ...r });

export async function boundedText(request: Request): Promise<string | null> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX) return null;
  const stream = request.body?.getReader();
  if (!stream) return null;
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await stream.read();
    if (done) break;
    size += value.length;
    if (size > MAX) { void stream.cancel(); return null; }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(all); } catch { return null; }
}
const parsed = (raw: string | null): unknown => { try { return JSON.parse(raw ?? ''); } catch { return null; } };

export async function appRecords(request: Request, gate: Partial<ReservedAppRecords> | undefined): Promise<Response> {
  if (request.headers.has('cookie') || request.headers.has('authorization') || request.headers.has('origin')) return answer({ refused: 'not_allowed' });
  const q = appRecordRequest.safeParse(parsed(await boundedText(request)));
  if (!q.success) return json(400, { ok: false, error: 'invalid_request' });
  if (!gate?.appRecord) return answer(null);
  try { return answer(await gate.appRecord(q.data)); } catch { return answer(null); }
}

/** `who` is verified: the deployed person, and the app key their delegation names. The body can choose neither. */
export async function appCarry(raw: string, who: { owner: string; app: string },
  env: { PERSON_ACCESS?: Partial<ReservedAppRecords>; ESTATE_ID?: string; CHAIN_ID?: string }): Promise<Response> {
  const home = privateSignInHomeOf(env), body = parsed(raw) as { client_id?: unknown; command?: unknown } | null;
  if (!home || !env.PERSON_ACCESS?.appCarry) return answer(null);
  const q = appCarryRequest.safeParse({ iss: home.iss, chainId: home.chainId, owner: who.owner.toLowerCase(), app: who.app.toLowerCase(),
    client_id: body?.client_id, command: body?.command });
  if (!q.success) return json(400, { ok: false, error: 'invalid_request' });
  try { return answer(await env.PERSON_ACCESS.appCarry(q.data)); } catch { return answer(null); }
}
