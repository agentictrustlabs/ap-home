// A client can ask a question and use the two fixed lookup shortcuts. Only a
// Home session can author a plan, resume a parked run or confirm an action.
const lookup = new Set(['discovery.agents.find', 'discovery.agent.inspect']);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function appAskAllowed(body: unknown): boolean {
  if (!record(body)) return false;
  if (['session', 'supplied', 'presented', 'standingApprovals', 'variant', 'faithCollaboration'].some(k => k in body)) return false;
  if (!('plan' in body)) return true;
  if (!record(body.plan) || Object.keys(body.plan).some(k => k !== 'steps')) return false;
  const steps = body.plan.steps;
  if (!Array.isArray(steps) || steps.length !== 1) return false;
  const step = steps[0];
  if (!record(step) || typeof step.toolId !== 'string' || !lookup.has(step.toolId) ||
      Object.keys(step).some(k => k !== 'toolId' && k !== 'args') || !record(step.args)) return false;
  const allowed = step.toolId === 'discovery.agent.inspect' ? ['agent'] : ['intent', 'capability', 'language', 'limit'];
  return Object.entries(step.args).every(([key, value]) => allowed.includes(key) &&
    (key === 'limit' ? Number.isSafeInteger(value) : typeof value === 'string'));
}

/** The read-only collaboration a granted app may ask for; its own role list decides which reads it holds. */
export const FAITH_COLLABORATION_GRANT = 'faith-collaboration';

/**
 * The one thing beyond a question that THIS app may ask of THIS person's own agent, or null.
 *
 * `APP_STEPS` is the estate's declaration: the app's own key → the steps it was registered for. The person's permission
 * names that key and is verified before this is asked, so the list narrows what the permission reaches; it never adds a
 * person or a key. One step, on the person's own agent, with plain arguments and nothing pre-approved. Any other shape is
 * judged by `appAskAllowed`.
 *
 * `library.file.save@seed-bible` is a step held to one folder of the person's Library, the folder their consent sheet
 * named. The ask must name that folder or one under it, and it never makes a document public: that is decided at the
 * Home. A document id in a save is dropped from the step (`confineToFolder`), because an id can name a document anywhere
 * in the Library, and a save without one lands on the document already at that path.
 */
export function appGrantedStep(body: unknown, app: { delegate: string; person: string }, declared: string | undefined): string | null {
  if (!declared || !record(body)) return null;
  let map: unknown;
  try { map = JSON.parse(declared); } catch { return null; }
  const list = record(map) ? Object.entries(map).find(([key]) => key.toLowerCase() === app.delegate.toLowerCase())?.[1] : null;
  if (!Array.isArray(list)) return null;
  const open = ['method', 'nonce', 'addressee', 'message', 'rowsOnly', 'background'];
  if ('faithCollaboration' in body)
    return list.includes(FAITH_COLLABORATION_GRANT) && Object.keys(body).every(k => open.includes(k) || k === 'faithCollaboration') ? FAITH_COLLABORATION_GRANT : null;
  if (!Object.keys(body).every(k => open.includes(k) || k === 'plan') || String(body.addressee ?? '').toLowerCase() !== app.person.toLowerCase()) return null;
  if (!record(body.plan) || Object.keys(body.plan).some(k => k !== 'steps') || !Array.isArray(body.plan.steps) || body.plan.steps.length !== 1) return null;
  const step: unknown = body.plan.steps[0];
  if (!record(step) || Object.keys(step).some(k => !['id', 'toolId', 'args'].includes(k)) || typeof step.toolId !== 'string' ||
      step.toolId === FAITH_COLLABORATION_GRANT || !record(step.args) || !Object.values(step.args).every(v => typeof v === 'string' || Number.isSafeInteger(v))) return null;
  // A `background` read is left out of the person's list of what their agent did, so only a read may say it.
  if ('background' in body && (body.background !== true || !/\.(read|list)$/.test(step.toolId))) return null;
  const tool = step.toolId, args = step.args;
  if (list.includes(tool)) return tool;

  const folders = list.filter((s): s is string => typeof s === 'string' && s.startsWith(`${tool}@`)).map(s => s.slice(tool.length + 1));
  return folders.some(f => within(args.folder, f)) && (!('accessPolicy' in args) || args.accessPolicy === 'private') ? tool : null;
}

const within = (folder: unknown, root: string): boolean =>
  !!root && typeof folder === 'string' && (folder === root || folder.startsWith(`${root}/`)) && !folder.split('/').some(p => p === '' || p === '.' || p === '..');

/** Take the document id out of a save an app was admitted for by folder: the path it named decides the document. */
export function confineToFolder(body: unknown, step: string): void {
  if (step !== 'library.file.save' || !record(body) || !record(body.plan) || !Array.isArray(body.plan.steps)) return;
  for (const s of body.plan.steps) if (record(s) && record(s.args)) delete s.args.id;
}

export function appMayInvoke(tool: string, allowed: ReadonlySet<string>, executor?: unknown): boolean {
  return !executor && allowed.has(tool);
}
