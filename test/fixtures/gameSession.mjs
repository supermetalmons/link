import { Game } from "mons-rules";
import { GameSessionState } from "../../src/game/gameSessionState.ts";
import { canonicalMatch } from "./canonicalData.mjs";

export const testProblem = {
  id: "old-problem",
  icon: "",
  label: "Lesson",
  fen: "old",
  description: "",
};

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

/** @param {GameSessionState} session */
export function showTestArchive(session) {
  const game = new Game();
  const fen = game.toFen();
  session.boardView.showArchive({
    matchId: "previous",
    game,
    pair: {
      matchId: "previous",
      hostPlayerId: "host",
      guestPlayerId: "guest",
      hostMatch: canonicalMatch({ color: "white", fen, status: "surrendered" }),
      guestMatch: canonicalMatch({ color: "black", fen }),
    },
  });
}
