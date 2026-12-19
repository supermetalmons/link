import { ProfileWritesDisabledFailure } from "./authErrors.ts";
import {
  MatchStateD1Failure,
  readMatchStateControl,
  type MatchStateControl,
} from "./matchStateD1.ts";

export function assertDurableMatchState(
  control: MatchStateControl,
  expectedEpoch?: number,
): void {
  if (
    control.backend !== "durable" ||
    (expectedEpoch !== undefined && control.epoch !== expectedEpoch)
  ) {
    throw new MatchStateD1Failure("durable-authority-required");
  }
}

export function assertMoveWritesAllowed(
  control: MatchStateControl | undefined,
  expectedRevision?: number,
): void {
  if (
    control?.moveRevision === undefined ||
    (expectedRevision !== undefined &&
      control.moveRevision !== expectedRevision)
  ) {
    throw new ProfileWritesDisabledFailure();
  }
}

export async function requireActiveDurableMatchState(
  db: D1Database,
  expectedEpoch?: number,
  forMove = false,
): Promise<MatchStateControl> {
  const control = await readMatchStateControl(db, forMove);
  assertDurableMatchState(control, expectedEpoch);
  if (control.state !== "active") {
    throw new MatchStateD1Failure("writes-disabled");
  }
  return control;
}
