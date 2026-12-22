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

export function appMayInvoke(tool: string, allowed: ReadonlySet<string>, executor?: unknown): boolean {
  return !executor && allowed.has(tool);
}
