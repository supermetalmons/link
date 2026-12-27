import { countMoveHistory } from "@mons/shared/game-sessions";
import type { BoardRenderer } from "./board";
import type * as MonsRules from "mons-rules";
import type { CompletedMove } from "./moveEffects";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type { InitialGameHydration } from "./matchHydration";
import type {
  HistoricalMatchPair,
  LiveMatchUpdate,
  Match,
} from "../connection/connectionModels";

import { createRemoteMoveSyncController } from "./remoteMoveSyncController";

export function createMatchReplay(deps: {
  getGame(): MonsRules.Game;
  connection: Pick<GameConnectionPort, "getActiveMatchId">;
  session: GameSessionState;
  getSessionGuard(): () => boolean;
  onReplayOutput(output: CompletedMove): void;
}) {
  return createRemoteMoveSyncController({
    getGame: deps.getGame,
    getActiveMatchId: () => deps.connection.getActiveMatchId(),
    createSessionGuard: deps.getSessionGuard,
    isGameOver: () => deps.session.isGameOver,
    onReplayOutput: deps.onReplayOutput,
  });
}

type MatchUpdatesDependencies = Pick<
  typeof import("../ui/controls/bottomControlsPort"),
  | "setAutomatchVisible"
  | "setAutomoveActionEnabled"
  | "setAutomoveActionVisible"
  | "setBotGameOptionVisible"
  | "setInviteLinkActionVisible"
  | "setNavigationListButtonVisible"
  | "showMoveHistoryButton"
> & {
  Board: Pick<
    BoardRenderer,
    | "setupPlayerId"
    | "stopMonsBoardAsDisplayAnimations"
    | "updateEmojiAndAuraIfNeeded"
  >;
  connection: Pick<GameConnectionPort, "getActiveMatchId">;
  matchTimers: Pick<
    ReturnType<
      typeof import("./matchTimerController").createMatchTimerController
    >,
    "setStash" | "update"
  >;
  remoteMoveSync: Pick<
    ReturnType<typeof createRemoteMoveSyncController>,
    | "drain"
    | "getSurrenderedMatchWhenDrained"
    | "hasPendingMoves"
    | "remember"
    | "setProcessedCount"
  >;
  session: GameSessionState;
  game: MonsRules.Game;
  playerSideColor: MonsRules.Color;
  applyWagerState(): void;
  batchGameControlsUpdates<T>(work: () => T): T;
  clearBoardViewInputs(): void;
  didConnectTo(
    match: Match,
    matchId: string,
    hydration: InitialGameHydration,
    presentPlayers: () => void,
  ): void;
  ensureBoardViewInvariants(source: string): void;
  getSessionGuard(): () => boolean;
  handleResignStatus(
    onConnect: boolean,
    sender: MonsRules.Color | "self",
    shouldRenderLiveBoard?: boolean,
  ): void;
  markMainGameContentReady(canPlay: boolean): void;
  playConnectionSound(): void;
  prepareInitialGameHydration(
    match: Match,
    pair: HistoricalMatchPair,
  ): InitialGameHydration | null;
  prepareLiveBoardView(mode: "activeLive" | "waitingLive"): void;
  syncOnlineRematchControls(): void;
  triggerMoveHistoryPopupReload(): void;
  updateUndoButtonBasedOnGameState(): void;
};

type ObservedPlayer = { uid: string; match: Match };

export function createMatchUpdates(deps: MatchUpdatesDependencies) {
  const { Board, connection, matchTimers, remoteMoveSync, session } = deps;

  function presentPlayers(players: ObservedPlayer[], current: () => boolean) {
    for (const { uid, match } of players) {
      if (!current()) return;
      const opponent = !session.isWatchOnly || match.color === "black";
      Board.setupPlayerId(uid, opponent);
      Board.updateEmojiAndAuraIfNeeded(match.emojiId, match.aura, opponent);
    }
    if (current()) deps.applyWagerState();
  }

  function connect(
    pair: HistoricalMatchPair,
    observed: ObservedPlayer[],
    current: () => boolean,
  ): boolean {
    const first = observed[0];
    if (!first) return false;
    const { matchId } = pair;
    const hydration = deps.prepareInitialGameHydration(first.match, pair);
    if (!hydration) return false;
    session.isWaitingForInviteToGetAccepted = false;
    session.resetReconnectRequest();
    if (session.boardViewMode !== "historicalView") {
      Board.stopMonsBoardAsDisplayAnimations();
      deps.setAutomoveActionVisible(false);
      deps.showMoveHistoryButton(false);
      deps.setInviteLinkActionVisible(false);
      deps.setAutomatchVisible(false);
      deps.setBotGameOptionVisible(false);
      deps.setNavigationListButtonVisible(false);
    }
    const wasWaitingForRematchResponse = session.isWaitingForRematchResponse;
    session.transition({ isWaitingForRematchResponse: false });
    if (
      wasWaitingForRematchResponse &&
      session.boardViewMode === "historicalView"
    )
      deps.prepareLiveBoardView("activeLive");

    deps.didConnectTo(first.match, matchId, hydration, () =>
      presentPlayers(observed, current),
    );
    if (!current()) return false;
    if (hydration.kind === "provisional") {
      remoteMoveSync.setProcessedCount(
        first.match.color,
        countMoveHistory(first.match.flatMovesString),
      );
    }
    for (const match of [pair.hostMatch, pair.guestMatch]) {
      if (match) remoteMoveSync.remember(match, matchId);
    }
    const terminalTimer = matchTimers.update(
      true,
      observed.map(({ match }) => match),
      matchId,
    );
    session.didConnect = true;
    const canPlay =
      !session.isWatchOnly &&
      !session.isGameOver &&
      deps.game.winner === undefined;
    if (session.isReconnect) {
      deps.updateUndoButtonBasedOnGameState();
      if (canPlay) deps.setAutomoveActionEnabled(true);
    }
    deps.syncOnlineRematchControls();
    deps.markMainGameContentReady(canPlay);
    if (
      current() &&
      (!session.isReconnect || wasWaitingForRematchResponse) &&
      !session.isGameOver &&
      !session.isWatchOnly
    )
      deps.playConnectionSound();
    return session.isGameOver || terminalTimer;
  }

  function didReceiveMatchUpdates(
    { snapshot, actorUid, ownChange }: LiveMatchUpdate,
    isActive: () => boolean,
  ): boolean {
    const { matchId, hostPlayerId, guestPlayerId, hostMatch, guestMatch } =
      snapshot;
    const sessionGuard = deps.getSessionGuard();
    const current = () =>
      isActive() && sessionGuard() && connection.getActiveMatchId() === matchId;
    if (!current()) return false;

    const observed: ObservedPlayer[] = [];
    if (hostMatch && hostPlayerId !== actorUid)
      observed.push({ uid: hostPlayerId, match: hostMatch });
    if (guestMatch && guestPlayerId && guestPlayerId !== actorUid)
      observed.push({ uid: guestPlayerId, match: guestMatch });
    const own =
      actorUid === null
        ? null
        : actorUid === hostPlayerId
          ? hostMatch
          : guestMatch;
    const changedOwn = ownChange ? own : null;
    deps.ensureBoardViewInvariants("didReceiveMatchUpdates:start");
    if (!session.didConnect) {
      if (changedOwn && changedOwn.timer.state !== "finished")
        matchTimers.setStash(matchId, changedOwn.color, changedOwn.timer);
      return deps.batchGameControlsUpdates(() =>
        connect(snapshot, observed, current),
      );
    }

    const receivingGame = deps.game;
    const stillPlaying = () => current() && deps.game === receivingGame;
    const shouldRender = session.boardViewMode !== "historicalView";
    let ownAccepted = true;
    if (
      changedOwn &&
      !session.isGameOver &&
      (ownChange === "advanced" || changedOwn.status === "surrendered")
    ) {
      if (shouldRender && !session.flashbackMode) deps.clearBoardViewInputs();
      ownAccepted = remoteMoveSync.remember(changedOwn, matchId);
    }

    const accepted = observed.filter(({ match }) =>
      remoteMoveSync.remember(match, matchId),
    );
    if (shouldRender && accepted.length) presentPlayers(accepted, stillPlaying);
    if (!stillPlaying()) return false;
    if (session.isGameOver || (!accepted.length && !changedOwn))
      return session.isGameOver;

    const didReplayMoves = remoteMoveSync.drain(
      matchId,
      shouldRender,
      isActive,
    );
    if (!stillPlaying()) return false;
    if (!shouldRender && didReplayMoves && deps.game.winner !== undefined) {
      session.transition({ isGameOver: true });
    }

    const awaitingPair =
      guestPlayerId !== null &&
      (!hostMatch ||
        !guestMatch ||
        !ownAccepted ||
        accepted.length !== observed.length ||
        remoteMoveSync.hasPendingMoves());
    const surrenderedMatch =
      !awaitingPair && remoteMoveSync.getSurrenderedMatchWhenDrained();
    if (surrenderedMatch) {
      const sender =
        !session.isWatchOnly && surrenderedMatch.color === deps.playerSideColor
          ? "self"
          : surrenderedMatch.color;
      deps.handleResignStatus(false, sender, shouldRender);
    }

    if (didReplayMoves || (!shouldRender && surrenderedMatch))
      deps.triggerMoveHistoryPopupReload();
    if (!stillPlaying()) return false;
    if (session.isGameOver) return true;
    if (awaitingPair) {
      if (
        changedOwn?.status === "active" &&
        changedOwn.timer.state !== "finished"
      )
        matchTimers.setStash(matchId, changedOwn.color, changedOwn.timer);
      return false;
    }
    const timers = accepted.map(({ match }) => match);
    if (own && (ownChange || own.timer.state === "finished")) timers.push(own);
    return matchTimers.update(false, timers, matchId);
  }

  return { didReceiveMatchUpdates };
}
