import { GameSessionState } from "../../src/game/gameSessionState.ts";

export function createTestSession() {
  return new GameSessionState({
    mode: "home",
    path: "",
    autojoin: false,
    inviteId: null,
    snapshotId: null,
    eventId: null,
  });
}
