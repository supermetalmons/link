import { BoardView } from "./boardView.ts";
import { Color, type Game } from "mons-rules";
import {
  previousEnding,
  resignationOutcome,
  reduceRoundResult,
  type RoundOutcome,
  type RoundResult,
} from "./roundResult.ts";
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

type OnlineRole = "onlinePlayer" | "spectator";
type Activity =
  | { mode: "local" | "bot" | "watch" | OnlineRole }
  | { mode: "puzzle"; problem: Problem };
type ConnectionState =
  | { kind: "initial" | "connected" | "reconnected" }
  | { kind: "recovering"; status: SessionControlFacts["loadStatus"] };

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
  private activity: Activity = { mode: "local" };
  private phase: SessionControlFacts["phase"] = "inactive";
  private connection: ConnectionState = { kind: "initial" };
  private rematch: "none" | "waiting" | "ending" = "none";
  private result: RoundResult = { kind: "playing" };
  private hasHistory = false;
  private controls: SessionControls | undefined;
  private closed = false;
  activeRouteState: RouteState;
  pendingAutomatch: PendingAutomatch | null = null;
  isWaitingForInviteToGetAccepted = false;
  private reconnectRequest: { inviteId: string; requestedAt: number } | null =
    null;

  didStartLocalGame = false;
  isInviteBotIntoLocalGameUnavailable = false;
  didMakeFirstLocalPlayerMoveOnLocalBoard = false;
  currentInputs: Location[] = [];

  readonly boardView = new BoardView();
  boardRenderSessionId = 0;

  initialWagersMatchId: string | null = null;
  cancelRematchScoresPreload: (() => void) | null = null;

  lastReactionTime = 0;
  lastBotMoveTimestamp = 0;
  consecutiveWatchAutomoveWorkerFailures = 0;
  readonly botScoreReactionPlayedTurns = new Set<number>();
  readonly processedVoiceReactions = new Set<string>();

  constructor(route: RouteState) {
    this.activeRouteState = route;
  }

  get mode() {
    return this.activity.mode;
  }

  get didConnect() {
    return (
      this.connection.kind === "connected" ||
      this.connection.kind === "reconnected"
    );
  }

  get isReconnect() {
    return (
      this.connection.kind === "recovering" ||
      this.connection.kind === "reconnected"
    );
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
    return this.activity.mode === "puzzle" ? this.activity.problem : null;
  }

  get isGameOver() {
    return (
      this.result.kind === "provisional" || this.result.kind === "finished"
    );
  }

  get roundResult() {
    return this.result;
  }

  get resignedColor() {
    const outcome = previousEnding(this.result)?.outcome;
    return outcome?.reason === "resignation"
      ? outcome.winner === Color.White
        ? Color.Black
        : Color.White
      : undefined;
  }

  get winnerByTimerColor() {
    const outcome = previousEnding(this.result)?.outcome;
    return outcome?.reason === "timer" ? outcome.winner : undefined;
  }

  get wagerOutcomeAnimationAllowed() {
    return previousEnding(this.result)?.animateWager ?? false;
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
    return this.rematch !== "none";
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

  openInvite(automatch: boolean) {
    this.activity = { mode: "onlinePlayer" };
    this.isWaitingForInviteToGetAccepted = automatch;
    this.showInvitePhase(automatch ? "automatch" : "invite");
  }

  showInvitePhase(
    phase:
      | "lobby"
      | "creatingInvite"
      | "automatch"
      | "ownInvite"
      | "joinable"
      | "joining"
      | "invite",
  ) {
    this.phase = phase;
    if (phase === "creatingInvite") this.isWaitingForInviteToGetAccepted = true;
    if (phase === "joinable" && this.connection.kind === "recovering")
      this.connection = { kind: "recovering", status: "ready" };
    this.refreshControls();
  }

  openLocalBoard(
    board:
      | { kind: "lobby" | "watch" }
      | { kind: "snapshot"; winner: Color | undefined },
  ) {
    this.didStartLocalGame = board.kind !== "lobby";
    this.activity = { mode: board.kind === "watch" ? "watch" : "local" };
    this.phase = board.kind === "watch" ? "playing" : board.kind;
    this.result =
      board.kind === "snapshot" && board.winner !== undefined
        ? {
            kind: "finished",
            outcome: { reason: "score", winner: board.winner },
            animateWager: false,
          }
        : { kind: "playing" };
    this.refreshControls();
  }

  startLocalPlay() {
    this.didStartLocalGame = true;
    this.phase = "playing";
    this.refreshControls();
  }

  inviteBot() {
    this.isInviteBotIntoLocalGameUnavailable = true;
    this.activity = { mode: "bot" };
    this.refreshControls();
  }

  selectPuzzle(problem: Problem) {
    this.activity = { mode: "puzzle", problem };
    this.startLocalPlay();
  }

  reportLoadFailure(
    status: Exclude<SessionControlFacts["loadStatus"], "ready">,
  ) {
    this.isWaitingForInviteToGetAccepted = false;
    this.connection = { kind: "recovering", status };
    this.refreshControls();
  }

  recoverPlayer(paired: boolean, changedRound = false, changedSeat = false) {
    this.connection = { kind: "recovering", status: "ready" };
    if (paired)
      return this.admitOnlineBoard("onlinePlayer", changedRound, changedSeat);
    this.activity = { mode: "onlinePlayer" };
    this.refreshControls();
  }

  admitOnlineBoard(
    mode: OnlineRole,
    changedRound = false,
    changedSeat = false,
  ) {
    const changedRole = this.mode !== mode || changedSeat;
    const preserve = !changedRole && !changedRound && this.phase === "playing";
    this.activity = { mode };
    if (!preserve || this.connection.kind === "recovering")
      this.connection = this.isReconnect
        ? { kind: "recovering", status: "ready" }
        : { kind: "initial" };
    this.phase = preserve ? "playing" : "invite";
    this.hasHistory ||= changedRound;
    if (changedRole) this.rematch = "none";
    this.refreshControls();
  }

  beginConnection(hasHistory: boolean) {
    this.activity = { mode: this.isWatchOnly ? "spectator" : "onlinePlayer" };
    this.isWaitingForInviteToGetAccepted = false;
    this.resetReconnectRequest();
    this.phase = "playing";
    this.rematch = "none";
    this.hasHistory = hasHistory;
    if (this.isReconnect)
      this.connection = { kind: "recovering", status: "ready" };
    this.refreshControls();
  }

  completeConnection() {
    this.connection = { kind: this.isReconnect ? "reconnected" : "connected" };
    this.refreshControls();
  }

  verifyHistory() {
    this.hasHistory = true;
    this.refreshControls();
  }

  waitForRematch(source: "requested" | "created" | "discovered") {
    if (source !== "requested") {
      this.phase = "playing";
      if (source === "created" || this.connection.kind === "recovering")
        this.connection = { kind: "recovering", status: "ready" };
    }
    if (source === "created") this.isWaitingForInviteToGetAccepted = false;
    this.rematch = "waiting";
    this.refreshControls();
  }

  endPendingRematch() {
    if (this.rematch !== "waiting") return;
    this.rematch = "ending";
    this.refreshControls();
  }

  clearRematch() {
    this.rematch = "none";
    this.refreshControls();
  }

  setMatchRepairStalled(stalled: boolean) {
    this.result = reduceRoundResult(this.result, {
      type: "stalled",
      value: stalled,
    });
    this.refreshControls();
  }

  deferResult() {
    if (this.isGameOver) this.currentInputs = [];
    this.result = reduceRoundResult(this.result, { type: "verify" });
    this.refreshControls();
  }

  finishRound(outcome: RoundOutcome, animateWager = false) {
    this.result = reduceRoundResult(this.result, {
      type: "finish",
      local: !this.isOnlineGame,
      outcome,
      animateWager,
    });
    this.refreshControls();
  }

  confirmResult() {
    this.result = reduceRoundResult(this.result, { type: "confirm" });
  }

  restoreRound(
    matchId: string,
    previous: Game,
    game: Game,
    resigned: Color | undefined,
  ) {
    const outcome: RoundOutcome | null =
      game.winner !== undefined
        ? { reason: "score", winner: game.winner }
        : resigned !== undefined
          ? resignationOutcome(resigned)
          : null;
    this.currentInputs = [];
    this.result = reduceRoundResult(this.result, {
      type: "restore",
      outcome,
      awaitingResult: this.isAwaitingMatchResult,
      samePosition:
        !!outcome &&
        this.wagerOutcomeAnimationAllowed &&
        this.didConnect &&
        this.boardView.liveMatchId === matchId &&
        previous.toFen() === game.toFen(),
    });
    this.refreshControls();
  }

  consumeWagerAnimation() {
    this.result = reduceRoundResult(this.result, { type: "consumeAnimation" });
  }

  deferTimerUntilLive() {
    this.result = reduceRoundResult(this.result, { type: "deferTimer" });
    this.refreshControls();
  }

  resetRound() {
    this.result = { kind: "playing" };
    this.currentInputs = [];
    if (this.isAwaitingMatchResult) return this.deferResult();
    this.refreshControls();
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
        selectedPuzzleId: this.selectedProblem?.id ?? null,
      },
      {
        ...createSessionControlFacts(),
        phase: this.phase,
        hasHistory: this.hasHistory,
        loadStatus:
          this.connection.kind === "recovering"
            ? this.connection.status
            : "ready",
        ending: this.rematch === "ending",
        matchRepairStalled:
          this.result.kind === "verifying" && this.result.stalled,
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
    this.connection = { kind: "initial" };
    this.isWaitingForInviteToGetAccepted = false;
    this.isInviteBotIntoLocalGameUnavailable = mode === "bot";
    this.didMakeFirstLocalPlayerMoveOnLocalBoard = false;
    this.didStartLocalGame = true;
    this.activity = { mode };
    this.phase = "playing";
    this.rematch = "none";
    this.resetRound();
  }
}
