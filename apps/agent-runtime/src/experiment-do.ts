// Migration-compatible class for existing experiment namespaces. No runner is linked in this build.
// Retain the internal marker boundary and leave all prior objects untouched.
import { isInternalCall, type InternalMarkerEnv } from './internal-marker.js';

export function experimentsAvailable(): boolean { return false; }

export function experimentsUnavailable(): Response {
  return Response.json({ ok: false, error: 'experiments_unavailable' }, { status: 503 });
}

export class ExperimentDO {
  constructor(_state: DurableObjectState, private env: InternalMarkerEnv) {}

  async fetch(request: Request): Promise<Response> {
    if (!isInternalCall(request, this.env)) return Response.json({ ok: false, error: 'internal only' }, { status: 403 });
    return experimentsUnavailable();
  }

  async alarm(): Promise<void> {
    // An alarm set by an earlier deployment cannot access saved sessions or launch another case.
    console.warn('Experiment alarm received while the runner is unavailable.');
  }
}
