import type {
  GameControlsContext,
  GameControlsPresentation,
  SessionControlFacts,
} from "./gameControlsModel";
import { PrimaryActionType } from "../ui/controls/primaryAction.ts";

export type LiveBoardUpdate =
  | { type: "connect"; matchId: string }
  | { type: "restore"; timerRestored: boolean }
  | { type: "turn" };

export function turnCooldown(
  isPlayerSideTurn: boolean,
  update: LiveBoardUpdate,
) {
  if (isPlayerSideTurn) return "clear";
  if (update.type === "turn") return "start";
  if (update.type === "restore" && update.timerRestored) return null;
  return "restore";
}

type Interactions = {
  timer: GameControlsPresentation["gameControls"]["timer"];
  confirmation: GameControlsPresentation["gameControls"]["confirmation"];
  inviteReadyToCopy: boolean;
};

export function deriveBoardViewControls(
  context: GameControlsContext,
  facts: SessionControlFacts,
  interactions: Interactions,
): GameControlsPresentation {
  const {
    isOnlineGame,
    isWatchOnly,
    isGameWithBot,
    isGameOver,
    puzzleMode,
    boardViewMode,
  } = context;
  const { phase, loadStatus, isPlayerSideTurn } = facts;
  const missing = loadStatus === "not-found";
  const failed = missing || loadStatus === "unavailable";
  const lobby = phase === "lobby";
  const playing = phase === "playing" || phase === "snapshot";
  const participant = isOnlineGame && !isWatchOnly;
  const waiting = context.isWaitingForRematchResponse;
  const active =
    playing &&
    !failed &&
    !waiting &&
    boardViewMode === "activeLive" &&
    !isWatchOnly &&
    !isGameOver &&
    !context.isAwaitingMatchResult;
  const moves = active && (!isOnlineGame || isPlayerSideTurn);
  const timed = active && isOnlineGame && !isPlayerSideTurn;
  const ended =
    isOnlineGame && (context.isSeriesEnded || (isGameOver && facts.eventOwned));
  const canEnd = participant && !ended && !facts.ending && facts.canEndMatch;
  const rematch =
    playing &&
    !isWatchOnly &&
    isGameOver &&
    !waiting &&
    (!isOnlineGame || canEnd);
  const home = !lobby && phase !== "inactive";
  const inviteLink =
    !missing && (lobby || phase === "creatingInvite" || phase === "ownInvite");
  const resignVisible = active && !puzzleMode && phase !== "snapshot";
  const { timer, confirmation } = interactions;
  const keepConfirmation =
    confirmation === "resign"
      ? resignVisible
      : timed &&
        (confirmation === "timer"
          ? timer.mode === "progressing"
          : timer.mode === "claim");

  return {
    gameControls: {
      undo: {
        visible: moves,
        enabled: moves && !context.isReviewingMove && facts.canUndo,
      },
      automove: {
        visible: moves && !puzzleMode,
        enabled:
          !context.isReviewingMove &&
          !facts.automovePending &&
          (!isGameWithBot || isPlayerSideTurn),
      },
      resignVisible,
      primaryAction:
        loadStatus !== "ready"
          ? PrimaryActionType.None
          : phase === "joinable"
            ? PrimaryActionType.JoinGame
            : rematch
              ? PrimaryActionType.Rematch
              : PrimaryActionType.None,
      timer:
        timed ||
        (timer.mode === "hidden" &&
          !timer.startEnabled &&
          timer.enableAfterMs === null)
          ? timer
          : {
              ...timer,
              mode: "hidden",
              startEnabled: false,
              enableAfterMs: null,
            },
      confirmation: keepConfirmation ? confirmation : "none",
    },
    endMatchVisible: !failed && (ended || canEnd),
    endMatchConfirmed: !failed && ended,
    inviteLinkVisible: inviteLink,
    inviteReadyToCopy:
      (phase === "ownInvite" && inviteLink) ||
      (phase === "creatingInvite" && interactions.inviteReadyToCopy),
    automatch: lobby
      ? "available"
      : phase === "automatch" && !missing
        ? "waiting"
        : phase === "invite" && loadStatus === "unavailable"
          ? "unavailable"
          : "hidden",
    botGameVisible: lobby,
    watchOnlyVisible: !failed && isOnlineGame && isWatchOnly,
    homeVisible: home,
    navigationDimmed: home,
    appearanceDimmed: home,
    navigationPhase:
      phase === "lobby" || phase === "inactive"
        ? phase
        : playing && !waiting
          ? "playing"
          : "waiting",
    waitingText: missing
      ? "Game not found."
      : failed
        ? "Couldn't load this game. Reload to try again."
        : "",
    matchRepairStalled:
      facts.matchRepairStalled && context.isAwaitingMatchResult,
    voiceReactionVisible:
      !failed && (playing || waiting) && (participant || isGameWithBot),
    moveHistoryVisible:
      boardViewMode !== "waitingLive" &&
      (facts.hasHistory || (playing && !puzzleMode && !isWatchOnly)),
    replayPuzzleVisible: puzzleMode && isGameOver,
  };
}
