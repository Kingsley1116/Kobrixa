/** A process-wide monotonic timestamp shared by main and Node worker threads. */
export function hrtimeMilliseconds(): number {
  const ns = process.hrtime.bigint();
  return Number(ns / 1000000n) + Number(ns % 1000000n) / 1000000;
}

export type PersistenceClockKind = "node-performance" | "hrtime";

export const nodePerformanceMilliseconds = () => performance.now();

export function persistenceClock(kind: PersistenceClockKind) {
  return kind === "hrtime" ? hrtimeMilliseconds : nodePerformanceMilliseconds;
}

export function assertPersistenceClock(kind?: PersistenceClockKind, now?: () => number) {
  if (kind !== undefined && now !== undefined && now !== persistenceClock(kind))
    throw new Error("clock-domain-mismatch");
}

/** Transfer a remaining budget, never an absolute timestamp, across clock domains. */
export function deadlineForClock(deadline: number, from: () => number, to: () => number) {
  if (from === to) return deadline;
  const start = to();
  return start + Math.max(0, deadline - from());
}
