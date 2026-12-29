import type { BoardView, ViewedRematch } from "./boardView";
import type { GameConnectionPort } from "./gameConnectionPort";
import * as MonsRules from "mons-rules";
import type {
  HistoricalMatchPair,
  RematchSeriesDescriptor,
} from "../connection/connectionModels";
import type { StoredGameVariant } from "./gameVariants";
import {
  createRematchHistory,
  HISTORICAL_MATCH_RETRY_DELAY_MS,
  rematchScoresDiffer,
  type RematchHistoryScore,
} from "./rematchHistory";

export type { ViewedRematch } from "./boardView";

export type RematchSelectionRequest = {
  readonly isCurrent: () => boolean;
};

export type LocalRematchSnapshot = {
  matchId: string;
  index: number;
  gameVariant: StoredGameVariant;
  gameModel: MonsRules.Game;
  fen: string;
  whiteScore: number;
  blackScore: number;
  boardFlipped: boolean;
  resignedColor: "white" | "black" | null;
};

type LocalMatchSnapshotInput = Pick<
  LocalRematchSnapshot,
  "gameVariant" | "gameModel" | "boardFlipped" | "resignedColor"
>;

type RematchViewingDependencies = {
  boardView: BoardView;
  loadMatchPair: (matchId: string) => Promise<HistoricalMatchPair | null>;
  loadScores: GameConnectionPort["loadHistoricalMatchScores"];
  onArchiveScoreChanged: () => void;
  buildArchivedRound: (pair: HistoricalMatchPair) => ViewedRematch | null;
  countRecordedMoves: (pair: HistoricalMatchPair) => number;
  createSessionGuard: () => () => boolean;
  setTimeout: (callback: () => void, delay: number) => number;
  clearTimeout: (timeoutId: number) => void;
  wait: (delay: number) => Promise<void>;
  now?: () => number;
};

const createLocalRematchSeries = () => {
  let nextSeriesId = 1;
  let inviteId: string | null = null;
  let activeMatchId: string | null = null;
  const matchIds: string[] = [];
  const snapshots = new Map<string, LocalRematchSnapshot>();

  const ensure = (): void => {
    if (inviteId && activeMatchId && matchIds.length > 0) return;
    inviteId = `local-${nextSeriesId++}`;
    activeMatchId = inviteId;
    matchIds.length = 0;
    matchIds.push(activeMatchId);
  };

  const descriptor = (): RematchSeriesDescriptor | null => {
    if (!inviteId || !activeMatchId || matchIds.length === 0) return null;
    return {
      inviteId,
      activeMatchId,
      activeMatchIndex: matchIds.length - 1,
      latestApprovedMatchId: activeMatchId,
      hasSeries: matchIds.length > 1,
      matches: matchIds.map((matchId, index) => ({
        index,
        matchId,
        isActiveMatch: matchId === activeMatchId,
        isPendingResponse: false,
      })),
    };
  };

  const snapshot = (input: LocalMatchSnapshotInput): LocalRematchSnapshot => {
    ensure();
    const matchId = activeMatchId!;
    const value = {
      ...input,
      matchId,
      index: matchIds.indexOf(matchId),
      fen: input.gameModel.toFen(),
      whiteScore: input.gameModel.scores[MonsRules.Color.White],
      blackScore: input.gameModel.scores[MonsRules.Color.Black],
    };
    snapshots.set(matchId, value);
    return value;
  };

  return {
    ensure,
    descriptor,
    snapshot,
    getSnapshot: (matchId: string) => snapshots.get(matchId) ?? null,
    advance: (): string => {
      ensure();
      activeMatchId = `${inviteId}${matchIds.length}`;
      matchIds.push(activeMatchId);
      return activeMatchId;
    },
    reset: (): void => {
      inviteId = null;
      activeMatchId = null;
      matchIds.length = 0;
      snapshots.clear();
    },
  };
};

const buildLocalHistoricalPair = (
  snapshot: LocalRematchSnapshot,
  localPlayerUid: string | null,
): HistoricalMatchPair => ({
  matchId: snapshot.matchId,
  hostPlayerId: localPlayerUid || "local",
  guestPlayerId: null,
  hostMatch: {
    schemaVersion: 1,
    version: 1,
    color: snapshot.resignedColor ?? "white",
    emojiId: 0,
    aura: "none",
    gameVariant: snapshot.gameVariant,
    fen: snapshot.fen,
    status: snapshot.resignedColor ? "surrendered" : "active",
    flatMovesString: "",
    timer: { state: "idle" },
  },
  guestMatch: null,
});

const mergeHistoricalMatchPresentation = (
  pair: HistoricalMatchPair,
  archivedPair: HistoricalMatchPair,
): HistoricalMatchPair => {
  const merged = { ...pair };
  for (const side of ["hostMatch", "guestMatch"] as const) {
    const match = pair[side];
    const actorUid =
      side === "hostMatch" ? pair.hostPlayerId : pair.guestPlayerId;
    const appearance =
      actorUid === archivedPair.hostPlayerId
        ? archivedPair.hostMatch
        : actorUid === archivedPair.guestPlayerId
          ? archivedPair.guestMatch
          : null;
    if (match && appearance) {
      merged[side] = {
        ...match,
        emojiId: appearance.emojiId,
        aura: appearance.aura,
      };
    }
  }
  return merged;
};

const moveHistoryEntitiesCount = (game: MonsRules.Game): number => {
  try {
    return game.trackingEntries.length;
  } catch {
    return 0;
  }
};

function archiveScore({
  game,
  recoveredHostColor,
}: ViewedRematch): RematchHistoryScore {
  return recoveredHostColor
    ? { ...game.scores, hostColor: recoveredHostColor }
    : game.scores;
}

export const createRematchViewing = (
  dependencies: RematchViewingDependencies,
) => {
  const { boardView } = dependencies;
  let requestGeneration = 0;
  let displayedGeneration = 0;
  const localSeries = createLocalRematchSeries();
  const archives = new WeakMap<HistoricalMatchPair, ViewedRematch>();
  const archiveFor = (pair: HistoricalMatchPair) => {
    const cached = archives.get(pair);
    if (cached) return cached;
    const archive = dependencies.buildArchivedRound(pair);
    if (archive) archives.set(pair, archive);
    return archive;
  };
  const history = createRematchHistory({
    ...dependencies,
    getSelectedScore(matchId) {
      const { archive } = boardView;
      return archive?.matchId === matchId ? archiveScore(archive) : undefined;
    },
    scoreFromPair(pair) {
      const archive = archiveFor(pair);
      return archive && archiveScore(archive);
    },
  });

  const cancelPendingSelection = (): void => {
    requestGeneration += 1;
  };

  const clearSelection = (): void => {
    cancelPendingSelection();
    displayedGeneration += 1;
    if (boardView.archive) boardView.showLive();
  };

  const beginSelection = (
    isRenderCurrent: () => boolean,
  ): RematchSelectionRequest => {
    const generation = ++requestGeneration;
    const isSessionCurrent = dependencies.createSessionGuard();
    return {
      isCurrent: () =>
        generation === requestGeneration &&
        isSessionCurrent() &&
        isRenderCurrent(),
    };
  };

  function reconcileArchive(
    original: ViewedRematch,
    refreshed: ViewedRematch,
    wasProvisional: boolean,
  ): ViewedRematch {
    const { game, pair } = refreshed;
    if (
      rematchScoresDiffer(archiveScore(original), archiveScore(refreshed)) ||
      original.game.toFen() !== game.toFen() ||
      original.game.winner !== game.winner ||
      original.game.turnNumber !== game.turnNumber ||
      moveHistoryEntitiesCount(original.game) !==
        moveHistoryEntitiesCount(game) ||
      dependencies.countRecordedMoves(original.pair) !==
        dependencies.countRecordedMoves(pair)
    )
      return refreshed;
    for (const side of ["hostMatch", "guestMatch"] as const) {
      const before = original.pair[side];
      const after = pair[side];
      if (
        before?.flatMovesString !== after?.flatMovesString ||
        (before?.status !== after?.status &&
          (wasProvisional || after?.status === "surrendered")) ||
        (before?.timer.state !== after?.timer.state &&
          (wasProvisional || after?.timer.state === "finished")) ||
        (wasProvisional && before?.color !== after?.color)
      )
        return refreshed;
    }
    return {
      ...original,
      pair: mergeHistoricalMatchPresentation(original.pair, pair),
    };
  }

  const loadSelection = async (
    request: RematchSelectionRequest,
    matchId: string,
    source: { online: boolean; localPlayerUid: string | null },
  ): Promise<ViewedRematch | null> => {
    if (!request.isCurrent()) return null;
    if (!source.online) {
      const snapshot = localSeries.getSnapshot(matchId);
      return snapshot
        ? {
            matchId,
            pair: buildLocalHistoricalPair(snapshot, source.localPlayerUid),
            game: snapshot.gameModel,
          }
        : null;
    }
    const coolingDown = history.hasRecentMiss(matchId);
    let short: ViewedRematch | undefined;
    // A selection can retry a miss and a concurrent score correction once each.
    for (let attempt = 0; attempt < 3 && request.isCurrent(); attempt++) {
      const provisional = history.isProvisional(matchId);
      const pair = await history.load(matchId, { forceRefresh: attempt > 0 });
      if (!request.isCurrent()) return null;
      const archive = pair && archiveFor(pair);
      const score = history.getConfirmedScore(matchId);
      if (
        archive &&
        (!score || !rematchScoresDiffer(archiveScore(archive), score))
      ) {
        if (short && archive !== short)
          return reconcileArchive(short, archive, provisional);
        const count = moveHistoryEntitiesCount(archive.game);
        if (
          attempt ||
          count > 1 ||
          dependencies.countRecordedMoves(archive.pair) <= count
        )
          return archive;
        short = archive;
      } else if (coolingDown || (attempt && history.hasRecentMiss(matchId))) {
        return null;
      }
      if (pair) await dependencies.wait(HISTORICAL_MATCH_RETRY_DELAY_MS);
    }
    return null;
  };

  const snapshotLocalMatch = (
    input: LocalMatchSnapshotInput,
  ): LocalRematchSnapshot => {
    const snapshot = localSeries.snapshot(input);
    history.setScore(snapshot.matchId, {
      white: snapshot.whiteScore,
      black: snapshot.blackScore,
    });
    return snapshot;
  };

  return {
    getSelection: () => boardView.archive,
    beginSelection,
    cancelPendingSelection,
    loadSelection,
    commitSelection: (
      request: RematchSelectionRequest,
      nextSelection: ViewedRematch,
      pinnedForMatchId: string | null = null,
    ): boolean => {
      if (!request.isCurrent()) return false;
      displayedGeneration += 1;
      boardView.showArchive(nextSelection, pinnedForMatchId);
      return true;
    },
    getCachedSelection: (matchId: string): ViewedRematch | null => {
      const pair = history.getCachedPair(matchId);
      return pair ? archiveFor(pair) : null;
    },
    clearSelection,
    refreshSelectedArchive: (
      isDisplayed: () => boolean,
      onRefresh: (gameplayChanged: boolean) => void,
      onError: (error: unknown) => void,
    ): void => {
      const selection = boardView.archive;
      if (!selection) return;
      const { matchId } = selection;
      const generation = displayedGeneration;
      history.refreshArchive(matchId, {
        isCurrent: () =>
          generation === displayedGeneration &&
          boardView.archive === selection &&
          isDisplayed(),
        onRefresh: (pair) => {
          const refreshed = archiveFor(pair);
          if (!refreshed) return;
          const next = reconcileArchive(selection, refreshed, true);
          boardView.refreshArchive(next);
          onRefresh(next === refreshed);
        },
        onError,
      });
    },
    seedProvisional: history.seedProvisional,
    getScore: history.getScore,
    getConfirmedScore: history.getConfirmedScore,
    scoreRetryDelay: history.scoreRetryDelay,
    setScore: history.setScore,
    prefetchScores: history.prefetchScores,
    ensureLocalSeries: localSeries.ensure,
    getLocalSeriesDescriptor: localSeries.descriptor,
    getLocalSnapshot: localSeries.getSnapshot,
    resetLocalSeries: localSeries.reset,
    advanceLocalSeries: (input: LocalMatchSnapshotInput): void => {
      snapshotLocalMatch(input);
      history.deleteScore(localSeries.advance());
    },
    reset: (): void => {
      clearSelection();
      history.reset();
      localSeries.reset();
    },
  };
};
