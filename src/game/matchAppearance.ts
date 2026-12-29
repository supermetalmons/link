import type { BoardRenderer } from "./board";
import type { BoardPlayers } from "./boardView";
import type { HistoricalMatchPair } from "../connection/connectionModels";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type { PlayerMetadata } from "../utils/playerMetadata";
import type { Aura } from "@mons/shared/appearance";

export function playersForBoard(
  pair: HistoricalMatchPair,
  playerColor: "white" | "black",
  playerUid: string | null = null,
): BoardPlayers | null {
  const { hostPlayerId, guestPlayerId, hostMatch, guestMatch } = pair;
  if (!guestPlayerId) return null;
  if (!playerUid) {
    if (hostMatch)
      playerUid =
        hostMatch.color === playerColor ? hostPlayerId : guestPlayerId;
    else if (guestMatch)
      playerUid =
        guestMatch.color === playerColor ? guestPlayerId : hostPlayerId;
  }
  if (playerUid === hostPlayerId)
    return { player: hostPlayerId, opponent: guestPlayerId };
  if (playerUid === guestPlayerId)
    return { player: guestPlayerId, opponent: hostPlayerId };
  return null;
}

type DisplayedPlayer = Pick<PlayerMetadata, "uid" | "emojiId" | "aura">;

interface MatchAppearanceDependencies {
  Board: Pick<BoardRenderer, "updateEmojiAndAuraIfNeeded"> & {
    playerSideMetadata: DisplayedPlayer;
    opponentSideMetadata: DisplayedPlayer;
  };
  connection: Pick<GameConnectionPort, "getActiveMatchId"> & {
    getMatchPresentation(
      matchId: string,
      actorUid: string,
    ): { emojiId: number; aura: Aura } | null;
  };
  session: GameSessionState;
}

export function createMatchAppearance(deps: MatchAppearanceDependencies) {
  const { Board, connection, session } = deps;
  const presentationMatchId = () =>
    session.boardView.displayedMatchId ?? connection.getActiveMatchId();

  function getDisplayedMatchPresentation(actorUid: string): {
    emojiId: number;
    aura: Aura;
  } | null {
    if (!actorUid) return null;
    const selection = session.boardView.archive;
    if (!selection) {
      const matchId = presentationMatchId();
      if (!matchId) return null;
      const presentation = connection.getMatchPresentation(matchId, actorUid);
      if (presentation || matchId === connection.getActiveMatchId())
        return presentation;
      const metadata =
        actorUid === Board.playerSideMetadata.uid
          ? Board.playerSideMetadata
          : Board.opponentSideMetadata;
      return metadata.uid === actorUid && metadata.emojiId !== null
        ? { emojiId: metadata.emojiId, aura: metadata.aura }
        : null;
    }
    if (!session.isOnlineGame) return null;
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
    if (session.boardView.archive || matchId !== presentationMatchId()) return;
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
