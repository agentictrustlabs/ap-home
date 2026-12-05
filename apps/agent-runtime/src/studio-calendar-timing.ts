import { runMarks } from '@agenticprimitives/orchestration';

const stages = [
  'routeMs', 'sessionMs', 'standingMs', 'organizationMs', 'custodyMs', 'objectMs',
  'vaultBatchMs', 'tokenMs', 'macMs', 'mcpMs', 'projectionMs', 'businessMs',
] as const;
type Stage = typeof stages[number];
type Durations = Partial<Record<Stage, number>>;

// Request-local only. A receipt carries bounded elapsed durations, omitting absolute
// timestamps, identities, operation parameters and any fields supplied by the caller.
export class CalendarTiming {
  private readonly marks;
  constructor(now: () => number = () => performance.now()) {
    this.marks = runMarks(now);
  }
  time<T>(stage: Stage, work: () => Promise<T>): Promise<T> {
    return this.marks.time(stage, work);
  }
  receipt(inner?: unknown): Durations {
    const out: Durations = {};
    for (const stage of stages) {
      const value = inner && typeof inner === 'object' ? (inner as Durations)[stage] : undefined;
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
        out[stage] = Math.min(120_000, Math.round(value));
    }
    for (const { name, startMs, endMs } of this.marks.list) {
      const stage = name as Stage;
      const elapsed = endMs - startMs;
      if (Number.isFinite(elapsed))
        out[stage] = Math.min(120_000, (out[stage] ?? 0) + Math.max(0, Math.round(elapsed)));
    }
    return out;
  }
}
export function calendarTime<T>(timing: CalendarTiming | undefined, stage: Stage, work: () => Promise<T>): Promise<T> {
  return timing ? timing.time(stage, work) : work();
}
