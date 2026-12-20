export function requireMoveProtocolV2(env: Env): boolean {
  return env.MOVE_PROTOCOL === "v2" || env.MOVE_PROTOCOL === "v2-snapshots";
}
