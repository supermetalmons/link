import type { BoardRenderer } from "./board";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type { Aura } from "@mons/shared/appearance";

interface MatchAppearanceDependencies {
  Board: Pick<BoardRenderer, "updateEmojiAndAuraIfNeeded"> & {
    playerSideMetadata: { uid: string };
    opponentSideMetadata: { uid: string };
  };
  connection: Pick<GameConnectionPort, "getActiveMatchId"> & {
    getMatchPresentation(
      matchId: string,
      actorUid: string,
    ): { emojiId: number; aura: Aura } | null;
  };
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    "getSelection"
  >;
  session: GameSessionState;
}

export function createMatchAppearance(deps: MatchAppearanceDependencies) {
  const { Board, connection, rematchViewing, session } = deps;
  function getDisplayedMatchPresentation(actorUid: string): {
    emojiId: number;
    aura: Aura;
  } | null {
    if (!actorUid) return null;
    const selection = rematchViewing.getSelection();
    const matchId =
      session.boardViewMode === "historicalView"
        ? selection?.matchId
        : connection.getActiveMatchId();
    if (!matchId) return null;
    if (session.boardViewMode !== "historicalView") {
      return connection.getMatchPresentation(matchId, actorUid);
    }
    if (!session.isOnlineGame || !selection) return null;
    const { pair } = selection;
    const match =
      actorUid === pair.hostPlayerId
        ? pair.hostMatch
        : actorUid === pair.guestPlayerId
          ? pair.guestMatch
          : null;
    return match
      ? { emojiId: match.emojiId, aura: match.aura ?? "none" }
      : null;
  }

  function refreshDisplayedMatchPresentation(): void {
    for (const [isOpponentSide, metadata] of [
      [false, Board.playerSideMetadata],
      [true, Board.opponentSideMetadata],
    ] as const) {
      const presentation = getDisplayedMatchPresentation(metadata.uid);
      if (presentation) {
        Board.updateEmojiAndAuraIfNeeded(
          presentation.emojiId,
          presentation.aura,
          isOpponentSide,
        );
      }
    }
  }

  function didReceiveMatchPresentationUpdate(
    matchId: string,
    actorUid: string,
  ): void {
    const displayedMatchId =
      session.boardViewMode === "historicalView"
        ? rematchViewing.getSelection()?.matchId
        : connection.getActiveMatchId();
    if (
      session.boardViewMode === "historicalView" ||
      !displayedMatchId ||
      matchId !== displayedMatchId
    )
      return;
    const isOpponentSide = actorUid === Board.opponentSideMetadata.uid;
    if (!isOpponentSide && actorUid !== Board.playerSideMetadata.uid) return;
    const presentation = getDisplayedMatchPresentation(actorUid);
    if (!presentation) return;
    Board.updateEmojiAndAuraIfNeeded(
      presentation.emojiId,
      presentation.aura,
      isOpponentSide,
    );
  }
  return {
    didReceiveMatchPresentationUpdate,
    getDisplayedMatchPresentation,
    refreshDisplayedMatchPresentation,
  };
}
