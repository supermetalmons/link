export type TimerInstant = Readonly<{ wallMs: number; monotonicMs: number }>;

export type TimerTiming =
  { startedAt: TimerInstant } | { deadline: TimerInstant };

export const readTimerClock = (): TimerInstant => ({
  wallMs: Date.now(),
  monotonicMs: performance.now(),
});

export const elapsedTimerMs = (start: TimerInstant, now: TimerInstant) =>
  Math.max(0, now.wallMs - start.wallMs, now.monotonicMs - start.monotonicMs);

export const remainingTimerMs = (deadline: TimerInstant, now: TimerInstant) =>
  Math.max(
    0,
    Math.min(
      deadline.wallMs - now.wallMs,
      deadline.monotonicMs - now.monotonicMs,
    ),
  );
