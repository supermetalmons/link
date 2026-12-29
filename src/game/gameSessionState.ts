import { BoardView } from "./boardView.ts";
import type { Color } from "mons-rules";
import type { RematchSeriesDescriptor } from "../connection/connectionModels";
import type { Problem } from "../content/problems";
import type { RouteState } from "../navigation/routeState";
import type { Location } from "../utils/gameModels";
import {
  createGameControlsContext,
  createSessionControlFacts,
  type SessionControlFacts,
  type GameControlsContext,
} from "./gameControlsModel.ts";

const reconnectCooldownMs = 3_000;

export type PendingAutomatch = {
  inviteId: string | null;
  cancellation?: Promise<void>;
};

type SessionView = Pick<
  SessionControlFacts,
  "phase" | "hasHistory" | "loadStatus" | "ending" | "matchRepairStalled"
> & {
  mode: "local" | "bot" | "puzzle" | "watch" | "onlinePlayer" | "spectator";
  selectedProblem: Problem | null;
  isWaitingForRematchResponse: boolean;
  isGameOver: boolean;
};

export type SessionControls = {
  getCurrentSessionId(): number;
  isAwaitingMatchResult(): boolean;
  isSeriesEnded(): boolean;
  updateGameControlsContext(
    context: GameControlsContext,
    facts: SessionControlFacts,
  ): void;
};

export class GameSessionState {
  private view: SessionView = {
    phase: "inactive",
    loadStatus: "ready",
    hasHistory: false,
    ending: false,
    matchRepairStalled: false,
    mode: "local",
    selectedProblem: null,
    isWaitingForRematchResponse: false,
    isGameOver: false,
  };
  private controls: SessionControls | undefined;
  private closed = false;
  activeRouteState: RouteState;
  pendingAutomatch: PendingAutomatch | null = null;
  isWaitingForInviteToGetAccepted = false;
  private reconnectRequest: { inviteId: string; requestedAt: number } | null =
    null;

  isReconnect = false;
  didConnect = false;
  didStartLocalGame = false;
  isInviteBotIntoLocalGameUnavailable = false;
  didMakeFirstLocalPlayerMoveOnLocalBoard = false;
  resignedColor: Color | undefined;
  winnerByTimerColor: Color | undefined;
  currentInputs: Location[] = [];

  readonly boardView = new BoardView();
  boardRenderSessionId = 0;

  initialWagersMatchId: string | null = null;
  cancelRematchScoresPreload: (() => void) | null = null;
  wagerOutcomeAnimationAllowed = false;

  lastReactionTime = 0;
  lastBotMoveTimestamp = 0;
  consecutiveWatchAutomoveWorkerFailures = 0;
  readonly botScoreReactionPlayedTurns = new Set<number>();
  readonly processedVoiceReactions = new Set<string>();

  constructor(route: RouteState) {
    this.activeRouteState = route;
  }

  get mode() {
    return this.view.mode;
  }

  get isOnlineGame() {
    return this.mode === "onlinePlayer" || this.mode === "spectator";
  }

  get isWatchOnly() {
    return this.mode === "watch" || this.mode === "spectator";
  }

  get isGameWithBot() {
    return this.mode === "bot";
  }

  get puzzleMode() {
    return this.mode === "puzzle";
  }

  get selectedProblem() {
    return this.view.selectedProblem;
  }

  get isGameOver() {
    return this.view.isGameOver;
  }

  get isAwaitingMatchResult() {
    return (
      this.isOnlineGame &&
      !this.isGameOver &&
      this.controls?.isAwaitingMatchResult() === true
    );
  }

  get boardViewMode() {
    return this.boardView.mode;
  }

  get isWaitingForRematchResponse() {
    return this.view.isWaitingForRematchResponse;
  }

  rematchTargetId(
    series: Pick<
      RematchSeriesDescriptor,
      "activeMatchId" | "latestApprovedMatchId" | "matches"
    > | null,
  ) {
    if (!series?.activeMatchId) return null;
    return series.matches.some(
      (match) => match.isActiveMatch && match.isPendingResponse,
    )
      ? series.activeMatchId
      : series.latestApprovedMatchId;
  }

  isLoadingApprovedRound(matchId: string) {
    return (
      this.isOnlineGame &&
      (this.boardView.liveMatchId !== matchId ||
        this.boardView.livePlayers === null)
    );
  }

  get disposed() {
    return this.closed;
  }

  dispose(preserveAutomatch = false) {
    if (this.closed) return;
    this.closed = true;
    this.boardView.reset();
    const controls = this.controls;
    this.controls = undefined;
    this.cancelRematchScoresPreload?.();
    this.cancelRematchScoresPreload = null;
    if (controls)
      controls.updateGameControlsContext(
        {
          ...createGameControlsContext(),
          sessionId: controls.getCurrentSessionId(),
        },
        {
          ...createSessionControlFacts(),
          phase: preserveAutomatch ? "automatch" : "inactive",
        },
      );
  }

  bindControls(controls: SessionControls) {
    if (this.closed) throw new Error("game-session-disposed");
    this.controls = controls;
    this.refreshControls();
  }

  transition(changes: Partial<SessionView>) {
    this.view = { ...this.view, ...changes };
    this.refreshControls();
  }

  admitOnlineBoard(
    mode: "onlinePlayer" | "spectator",
    changedRound = false,
    changedSeat = false,
  ) {
    const changedRole = this.mode !== mode || changedSeat;
    const preserve =
      !changedRole && !changedRound && this.view.phase === "playing";
    if (!preserve) this.didConnect = false;
    this.transition({
      mode,
      phase: preserve ? "playing" : "invite",
      loadStatus: "ready",
      hasHistory: changedRound || this.view.hasHistory,
      ...(changedRole && { isWaitingForRematchResponse: false, ending: false }),
    });
  }

  refreshControls() {
    const controls = this.controls;
    if (!controls) return;
    controls.updateGameControlsContext(
      {
        sessionId: controls.getCurrentSessionId(),
        didConnect: this.didConnect,
        isOnlineGame: this.isOnlineGame,
        isWatchOnly: this.isWatchOnly,
        isGameWithBot: this.isGameWithBot,
        isWaitingForRematchResponse: this.isWaitingForRematchResponse,
        isAwaitingMatchResult: this.isAwaitingMatchResult,
        puzzleMode: this.puzzleMode,
        isGameOver: this.isGameOver,
        boardViewMode: this.boardViewMode,
        isReviewingMove: this.boardView.isScrubbing,
        isSeriesEnded: controls.isSeriesEnded(),
        selectedPuzzleId: this.puzzleMode
          ? (this.selectedProblem?.id ?? null)
          : null,
      },
      {
        ...createSessionControlFacts(),
        phase: this.view.phase,
        hasHistory: this.view.hasHistory,
        loadStatus: this.view.loadStatus,
        ending: this.view.ending,
        matchRepairStalled: this.view.matchRepairStalled,
      },
    );
  }

  isAutomatchTarget(route?: RouteState): boolean {
    const inviteId = this.pendingAutomatch?.inviteId;
    return (
      !!inviteId &&
      route?.mode === "invite" &&
      route.autojoin &&
      route.inviteId === inviteId
    );
  }

  beginReconnect(inviteId: string, now: number): boolean {
    const previous = this.reconnectRequest;
    if (
      previous?.inviteId === inviteId &&
      now - previous.requestedAt < reconnectCooldownMs
    )
      return false;
    this.reconnectRequest = { inviteId, requestedAt: now };
    return true;
  }

  resetReconnectRequest() {
    this.reconnectRequest = null;
  }

  beginBoardRender(setMetadataSwapped: (swapped: boolean) => void) {
    this.boardRenderSessionId += 1;
    this.boardView.flipOrigin = null;
    setMetadataSwapped(false);
    return this.boardRenderSessionId;
  }

  beginLocalMatch(mode: "local" | "bot") {
    this.botScoreReactionPlayedTurns.clear();
    this.isReconnect = false;
    this.didConnect = false;
    this.isWaitingForInviteToGetAccepted = false;
    this.clearInputsAndResult();
    this.isInviteBotIntoLocalGameUnavailable = mode === "bot";
    this.didMakeFirstLocalPlayerMoveOnLocalBoard = false;
    this.didStartLocalGame = true;
    this.transition({
      mode,
      phase: "playing",
      isGameOver: false,
      isWaitingForRematchResponse: false,
    });
  }

  clearInputsAndResult() {
    this.resignedColor = undefined;
    this.winnerByTimerColor = undefined;
    this.currentInputs = [];
  }
}
