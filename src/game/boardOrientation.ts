import { parseInviteMatchIndex } from "@mons/shared/rematches";
import type { BoardRenderer } from "./board";
import * as MonsRules from "mons-rules";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type {
  HistoricalMatchPair,
  RematchSeriesDescriptor,
  RematchSeriesMatchDescriptor,
} from "../connection/connectionModels";
export type RematchSeriesNavigatorItem = {
  matchId: string;
  index: number;
  whiteScore: number | null;
  blackScore: number | null;
  isPendingResponse: boolean;
  isActiveMatch: boolean;
  isSelected: boolean;
  playerIsWhite: boolean;
};

interface BoardInputDependencies {
  Board: Pick<
    BoardRenderer,
    | "hideItemSelectionOrConfirmationOverlay"
    | "removeHighlights"
    | "setBoardMetadataDisplaySwapped"
  >;
  session: GameSessionState;
}

export function createBoardInput(deps: BoardInputDependencies) {
  const { Board, session } = deps;
  function nextBoardRenderSession(): number {
    return session.beginBoardRender(Board.setBoardMetadataDisplaySwapped);
  }

  function isBoardRenderSessionActive(sessionId: number): boolean {
    return sessionId === session.boardRenderSessionId;
  }

  function clearBoardViewInputs() {
    session.currentInputs = [];
    Board.removeHighlights();
    Board.hideItemSelectionOrConfirmationOverlay();
  }
  return {
    clearBoardViewInputs,
    isBoardRenderSessionActive,
    nextBoardRenderSession,
  };
}

type BoardInputPolicyDependencies = {
  session: GameSessionState;
  connection: Pick<GameConnectionPort, "isAwaitingMatchResult">;
  game: MonsRules.Game;
  playerSideColor: MonsRules.Color;
  isTransitionInProgress(): boolean;
};

export function createBoardInputPolicy(deps: BoardInputPolicyDependencies) {
  const { session, connection } = deps;
  function canHandleLiveBoardInput(): boolean {
    return (
      session.boardView.isLivePosition &&
      (!session.isReconnect || session.didConnect) &&
      (!session.isOnlineGame || !connection.isAwaitingMatchResult()) &&
      !deps.isTransitionInProgress()
    );
  }

  function canHandleUndo(): boolean {
    if (
      !canHandleLiveBoardInput() ||
      session.isWatchOnly ||
      session.isGameOver
    ) {
      return false;
    }
    const color =
      session.isOnlineGame || session.isGameWithBot
        ? deps.playerSideColor
        : deps.game.activeColor;
    return deps.game.canTakeback(color);
  }

  return { canHandleLiveBoardInput, canHandleUndo };
}

type BoardOrientationDependencies = BoardInputPolicyDependencies & {
  Board: Pick<
    BoardRenderer,
    "isFlipped" | "setBoardFlipped" | "setBoardMetadataDisplaySwapped"
  >;
  connection: Pick<
    GameConnectionPort,
    | "getRematchSeriesDescriptor"
    | "getHostColorForMatch"
    | "getPlayerColorForMatch"
  >;
  rematchViewing: Pick<
    ReturnType<typeof import("./rematchViewing").createRematchViewing>,
    | "ensureLocalSeries"
    | "getLocalSeriesDescriptor"
    | "getLocalSnapshot"
    | "getScore"
    | "getConfirmedScore"
  >;
  getViewedMatchPlayerColor(
    matchId: string,
    pair: HistoricalMatchPair,
    playerUid: string,
  ): "white" | "black" | null;
  isCreateInviteRoute(): boolean;
};

export function createBoardOrientation(deps: BoardOrientationDependencies) {
  const { Board, connection, rematchViewing, session } = deps;
  function clearHistoryFlip(): boolean {
    const baseBoardFlipped = session.boardView.flipOrigin;
    if (baseBoardFlipped === null) return false;
    session.boardView.flipOrigin = null;
    Board.setBoardMetadataDisplaySwapped(false);
    Board.setBoardFlipped(baseBoardFlipped);
    return true;
  }

  function canTrackLocalRematchSeries(): boolean {
    return (
      session.isGameWithBot ||
      (session.mode === "local" && deps.isCreateInviteRoute())
    );
  }

  function ensureLocalRematchSeriesInitialized() {
    if (canTrackLocalRematchSeries()) {
      rematchViewing.ensureLocalSeries();
    }
  }

  function getLocalRematchSeriesDescriptor(): RematchSeriesDescriptor | null {
    if (!canTrackLocalRematchSeries()) {
      return null;
    }
    rematchViewing.ensureLocalSeries();
    return rematchViewing.getLocalSeriesDescriptor();
  }

  function getActiveRematchSeriesDescriptor(): RematchSeriesDescriptor | null {
    if (session.isOnlineGame) {
      return connection.getRematchSeriesDescriptor();
    }
    return getLocalRematchSeriesDescriptor();
  }

  function baseBoardShouldBeFlipped(): boolean {
    return deps.playerSideColor === MonsRules.Color.Black;
  }

  function activeBoardShouldBeFlipped(): boolean {
    return session.boardView.flipOrigin !== null
      ? !baseBoardShouldBeFlipped()
      : baseBoardShouldBeFlipped();
  }

  function liveBoardIndex(descriptor: RematchSeriesDescriptor) {
    return (
      parseInviteMatchIndex(
        descriptor.inviteId,
        session.boardView.liveMatchId,
      ) ?? descriptor.activeMatchIndex
    );
  }

  function liveSeriesFlipped(): boolean {
    const { liveMatchId, livePlayers } = session.boardView;
    if (!session.isOnlineGame || !liveMatchId || !livePlayers)
      return baseBoardShouldBeFlipped();
    const color = connection.getPlayerColorForMatch(
      liveMatchId,
      livePlayers.player,
    );
    return (color ?? deps.playerSideColor) === MonsRules.Color.Black;
  }

  function hostColorDiffers(matchId: string, color?: MonsRules.Color) {
    if (!color) return false;
    const expected = connection.getHostColorForMatch(matchId);
    return expected !== null && expected !== color;
  }

  function seatsReversed(matchId: string) {
    const { archive, liveMatchId, livePlayers } = session.boardView;
    if (matchId === liveMatchId && livePlayers && matchId !== archive?.matchId)
      return liveSeriesFlipped() !== baseBoardShouldBeFlipped();
    if (matchId === archive?.matchId) {
      const score = rematchViewing.getConfirmedScore(matchId);
      return hostColorDiffers(
        matchId,
        score ? score.hostColor : archive.recoveredHostColor,
      );
    }
    return hostColorDiffers(
      matchId,
      rematchViewing.getScore(matchId)?.hostColor,
    );
  }

  function roundIsFlipped(
    match: RematchSeriesMatchDescriptor,
    baseIndex: number,
    baseFlipped: boolean,
  ) {
    const alternate = Math.abs(match.index - baseIndex) % 2 === 1;
    return alternate !== seatsReversed(match.matchId)
      ? !baseFlipped
      : baseFlipped;
  }

  function getViewedMatchBoardFlipped(
    matchId: string,
    pair: HistoricalMatchPair,
    playerUid: string,
  ): boolean {
    const localSnapshot = rematchViewing.getLocalSnapshot(matchId);
    if (localSnapshot) {
      return localSnapshot.boardFlipped;
    }
    if (session.isOnlineGame) {
      const color = deps.getViewedMatchPlayerColor(matchId, pair, playerUid);
      if (color) return color === "black";
    }
    const descriptor = getActiveRematchSeriesDescriptor();
    const target = descriptor?.matches.find((item) => item.matchId === matchId);
    const liveIndex = descriptor && liveBoardIndex(descriptor);
    if (target && liveIndex !== null)
      return roundIsFlipped(target, liveIndex, liveSeriesFlipped());
    return activeBoardShouldBeFlipped();
  }

  function getRematchSeriesNavigatorItems(): RematchSeriesNavigatorItem[] {
    const descriptor = getActiveRematchSeriesDescriptor();
    if (!descriptor || !descriptor.hasSeries) {
      return [];
    }
    const { archive, liveMatchId } = session.boardView;
    const targetMatchId = session.rematchTargetId(descriptor);
    const boardMatchId = session.isOnlineGame
      ? liveMatchId
      : descriptor.activeMatchId;
    const selectedMatchId =
      archive?.matchId ?? boardMatchId ?? descriptor.activeMatchId;
    const archiveIndex =
      session.isOnlineGame && archive
        ? parseInviteMatchIndex(descriptor.inviteId, archive.matchId)
        : null;
    const baseIndex = archiveIndex ?? liveBoardIndex(descriptor) ?? 0;
    const baseFlipped =
      archiveIndex === null || !archive
        ? liveSeriesFlipped()
        : (session.boardView.flipOrigin ?? Board.isFlipped) !==
          hostColorDiffers(archive.matchId, archive.recoveredHostColor);

    function scoresForMatch({
      matchId,
      isPendingResponse,
    }: RematchSeriesMatchDescriptor) {
      if (matchId === archive?.matchId)
        return rematchViewing.getConfirmedScore(matchId) ?? archive.game.scores;
      if (matchId !== targetMatchId && !isPendingResponse) {
        const snapshot = rematchViewing.getLocalSnapshot(matchId);
        if (snapshot)
          return { white: snapshot.whiteScore, black: snapshot.blackScore };
        const cached = rematchViewing.getScore(matchId);
        if (cached) return cached;
      }
      return matchId === boardMatchId ? deps.game.scores : null;
    }

    return descriptor.matches.map((match) => {
      const scores = scoresForMatch(match);
      return {
        ...match,
        whiteScore: scores?.white ?? null,
        blackScore: scores?.black ?? null,
        isSelected: selectedMatchId === match.matchId,
        playerIsWhite: !roundIsFlipped(match, baseIndex, baseFlipped),
      };
    });
  }

  return {
    activeBoardShouldBeFlipped,
    baseBoardShouldBeFlipped,
    ...createBoardInputPolicy(deps),
    canTrackLocalRematchSeries,
    clearHistoryFlip,
    ensureLocalRematchSeriesInitialized,
    getActiveRematchSeriesDescriptor,
    getLocalRematchSeriesDescriptor,
    getRematchSeriesNavigatorItems,
    getViewedMatchBoardFlipped,
  };
}
