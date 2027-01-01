import { countMoveHistory } from "@mons/shared/game-sessions";
import type { BoardRenderer } from "./board";
import type * as MonsRules from "mons-rules";
import type { CompletedMove } from "./moveEffects";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";
import type {
  createMatchHydration,
  InitialGameHydration,
} from "./matchHydration";
import type { LiveMatchUpdate, Match } from "../connection/connectionModels";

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

type MatchUpdatesDependencies = {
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
    "cancelVictoryClaim" | "setStash" | "update"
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
  getSessionGuard(): () => boolean;
  handleResignStatus(
    onConnect: boolean,
    sender: MonsRules.Color | "self",
  ): void;
  markMainGameContentReady(canPlay: boolean): void;
  playConnectionSound(): void;
  finishOnlineMatch(): void;
  prepareInitialGameHydration: ReturnType<
    typeof createMatchHydration
  >["prepareInitialGameHydration"];
  triggerMoveHistoryPopupReload(): void;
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

  function beginConnection(matchId: string, hydration: InitialGameHydration) {
    if (!session.boardView.archive) {
      Board.stopMonsBoardAsDisplayAnimations();
    }
    const wasWaitingForRematchResponse = session.isWaitingForRematchResponse;
    session.beginConnection(hydration.kind === "trusted");
    const choice = session.boardView.rematchChoiceFor(matchId);
    if (
      choice === "live" ||
      (wasWaitingForRematchResponse && choice !== "archive")
    )
      session.boardView.showLive();
    return wasWaitingForRematchResponse;
  }

  function updateTimers(onConnect: boolean, records: Match[], matchId: string) {
    const timerWon = matchTimers.update(onConnect, records, matchId);
    if (timerWon && !session.boardView.isLiveRound)
      session.deferTimerUntilLive();
    return timerWon;
  }

  function installRound(
    { snapshot: pair, replay }: LiveMatchUpdate,
    observed: ObservedPlayer[],
    own: Match | null,
    current: () => boolean,
  ): boolean {
    const first = observed[0];
    if (!first) return false;
    const { matchId } = pair;
    const repair = replay?.kind === "repair";
    const hydration: InitialGameHydration | null = repair
      ? { kind: "trusted", trustedGame: replay.game, pair }
      : deps.prepareInitialGameHydration(first.match, pair, replay?.takeGame);
    if (!hydration) return false;
    const replacing = session.didConnect;
    const wasWaitingForRematchResponse =
      !replacing && beginConnection(matchId, hydration);
    if (repair) matchTimers.cancelVictoryClaim();
    deps.didConnectTo(first.match, matchId, hydration, () => {
      if (own && hydration.kind === "trusted" && current())
        Board.updateEmojiAndAuraIfNeeded(own.emojiId, own.aura, false);
      presentPlayers(observed, current);
    });
    if (!current()) return false;
    if (hydration.kind === "provisional") {
      remoteMoveSync.setProcessedCount(
        first.match.color,
        countMoveHistory(first.match.flatMovesString),
      );
    }
    const records = [pair.hostMatch, pair.guestMatch].filter(
      (match) => match !== null,
    );
    if (!pair.ordered)
      for (const match of records) remoteMoveSync.remember(match, matchId);
    const terminalTimer = updateTimers(true, records, matchId);
    const finished = session.isGameOver || terminalTimer;
    if (replacing) {
      session.verifyHistory();
      return finished;
    }
    session.completeConnection();
    const canPlay =
      !session.isWatchOnly && !finished && deps.game.winner === undefined;
    deps.markMainGameContentReady(canPlay);
    if (
      current() &&
      (!session.isReconnect || wasWaitingForRematchResponse) &&
      !finished &&
      !session.isWatchOnly
    )
      deps.playConnectionSound();
    return finished;
  }

  function didReceiveMatchUpdates(
    update: LiveMatchUpdate,
    isActive: () => boolean,
  ): boolean {
    const { snapshot, actorUid, replay } = update;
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
    return deps.batchGameControlsUpdates(() => {
      const finished =
        !session.didConnect || replay?.kind === "repair"
          ? installRound(update, observed, own, current)
          : advanceRound(update, observed, own, current, isActive);
      if (finished && update.confirmedResult && current())
        session.confirmResult();
      return finished;
    });
  }

  function advanceRound(
    { snapshot, ownChange }: LiveMatchUpdate,
    observed: ObservedPlayer[],
    own: Match | null,
    current: () => boolean,
    isActive: () => boolean,
  ) {
    const { matchId, guestPlayerId, hostMatch, guestMatch, ordered } = snapshot;
    const changedOwn = ownChange ? own : null;
    const receivingGame = deps.game;
    const stillPlaying = () => current() && deps.game === receivingGame;
    const viewingLiveRound = session.boardView.isLiveRound;
    let ownAccepted = true;
    if (
      changedOwn &&
      !session.isGameOver &&
      (ownChange === "advanced" || changedOwn.status === "surrendered")
    ) {
      if (session.boardView.isLivePosition) deps.clearBoardViewInputs();
      if (!ordered) ownAccepted = remoteMoveSync.remember(changedOwn, matchId);
    }

    const accepted = ordered
      ? observed
      : observed.filter(({ match }) => remoteMoveSync.remember(match, matchId));
    if (viewingLiveRound && accepted.length)
      presentPlayers(accepted, stillPlaying);
    if (!stillPlaying()) return false;
    if (!accepted.length && !changedOwn) return session.isGameOver;
    const applyFinishedTimer = () =>
      hostMatch &&
      guestMatch &&
      (hostMatch.timer.state === "finished" ||
        guestMatch.timer.state === "finished") &&
      updateTimers(session.isGameOver, [hostMatch, guestMatch], matchId);
    if (session.isGameOver) {
      if (session.resignedColor && !remoteMoveSync.hasPendingMoves(ordered))
        applyFinishedTimer();
      return true;
    }

    const didReplayMoves = remoteMoveSync.drain(
      matchId,
      viewingLiveRound,
      isActive,
      ordered,
    );
    if (!stillPlaying()) return false;
    if (!viewingLiveRound && didReplayMoves && deps.game.winner !== undefined) {
      session.finishRound({ reason: "score", winner: deps.game.winner });
      if (!session.isWatchOnly) deps.finishOnlineMatch();
    }

    const awaitingPair =
      guestPlayerId !== null &&
      (!hostMatch ||
        !guestMatch ||
        !ownAccepted ||
        accepted.length !== observed.length ||
        remoteMoveSync.hasPendingMoves(ordered));
    const surrenderedMatch =
      !awaitingPair &&
      (ordered
        ? ordered.result?.reason === "surrender" &&
          (hostMatch?.color === ordered.result.winner ? guestMatch : hostMatch)
        : remoteMoveSync.getSurrenderedMatchWhenDrained());
    const timerWon = surrenderedMatch && applyFinishedTimer();
    if (surrenderedMatch && !timerWon) {
      const sender =
        !session.isWatchOnly && surrenderedMatch.color === deps.playerSideColor
          ? "self"
          : surrenderedMatch.color;
      deps.handleResignStatus(false, sender);
    }

    if (didReplayMoves || (!viewingLiveRound && surrenderedMatch))
      deps.triggerMoveHistoryPopupReload();
    if (!stillPlaying()) return false;
    if (session.isGameOver || timerWon) return true;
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
    return updateTimers(false, timers, matchId);
  }

  return { didReceiveMatchUpdates };
}
