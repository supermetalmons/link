import type { Point } from "./geometry";
import { INITIAL_DUDE_FACING_LEFT } from "./layout";

export type WalkTarget = Point & {
  facingLeft: boolean;
  onArrive(): void;
};

export const walkSpeed = (height: number) =>
  Math.max(60, Math.min(220, height * 0.45));

export function createWalk(
  from: Point,
  to: Point,
  size: { w: number; h: number },
  start: number,
  mode: "start" | "drag",
) {
  const dx = (to.x - from.x) * size.w;
  const dy = (to.y - from.y) * size.h;
  const distance = Math.sqrt(dx * dx + dy * dy);
  const duration = Math.max(200, (distance / walkSpeed(size.h)) * 1000);
  return { from, to, start, duration, mode };
}

export function sampleWalk(
  { from, to, start, duration }: ReturnType<typeof createWalk>,
  now: number,
  easing: "easeOut" | "linear" = "easeOut",
) {
  const progress = Math.min(1, (now - start) / duration);
  const t = easing === "linear" ? progress : 1 - Math.pow(1 - progress, 3);
  return {
    position: {
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
    },
    done: progress === 1,
  };
}

export function finishWalk(
  { to, mode }: ReturnType<typeof createWalk>,
  initial: Point | null,
  targetRef: { current: WalkTarget | null },
  face: (left: boolean) => void,
): boolean {
  const target = targetRef.current;
  const destination = target ?? (mode === "start" ? initial : null);
  if (
    !destination ||
    Math.hypot(to.x - destination.x, to.y - destination.y) >= 0.012
  )
    return false;

  face(target?.facingLeft ?? INITIAL_DUDE_FACING_LEFT);
  if (!target) return false;
  targetRef.current = null;
  try {
    target.onArrive();
  } catch {}
  return true;
}
