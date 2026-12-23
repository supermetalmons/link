import type { Color } from "mons-rules";
import type { Problem } from "../content/problems";
import type { RouteState } from "../navigation/routeState";
import type { Location } from "../utils/gameModels";
import type { BoardViewMode } from "./boardViewPolicy";
import type { GameControlsContext } from "./gameControlsModel";

const reconnectCooldownMs = 3_000;

export type PendingAutomatch = {
  inviteId: string | null;
  cancellation?: Promise<void>;
};

type SessionView = {
  mode: "local" | "bot" | "puzzle" | "watch" | "onlinePlayer" | "spectator";
  selectedProblem: Problem | null;
  boardViewMode: BoardViewMode;
  isWaitingForRematchResponse: boolean;
  isGameOver: boolean;
};

type SessionControls = {
  getCurrentSessionId(): number;
  isSeriesEnded(): boolean;
  updateGameControlsContext(context: GameControlsContext): void;
};

export class GameSessionState {
  private view: SessionView = {
    mode: "local",
    selectedProblem: null,
    boardViewMode: "activeLive",
    isWaitingForRematchResponse: false,
    isGameOver: false,
  };
  private controls?: SessionControls;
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

  flashbackMode = false;
  boardRenderSessionId = 0;
  moveHistoryFlipOverrideSessionId: number | null = null;
  moveHistoryFlipOverrideEnabled = false;
  moveHistoryFlipOverrideBaseBoardFlipped: boolean | null = null;

  initialWagersMatchId: string | null = null;
  cancelRematchScoresPreload: (() => void) | null = null;
  wagerMatchId: string | null = null;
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

  get boardViewMode() {
    return this.view.boardViewMode;
  }

  get isWaitingForRematchResponse() {
    return this.view.isWaitingForRematchResponse;
  }

  bindControls(controls: SessionControls) {
    this.controls = controls;
    this.refreshControls();
  }

  transition(changes: Partial<SessionView>) {
    this.view = { ...this.view, ...changes };
    this.refreshControls();
  }

  refreshControls() {
    const controls = this.controls;
    if (!controls) return;
    controls.updateGameControlsContext({
      sessionId: controls.getCurrentSessionId(),
      isOnlineGame: this.isOnlineGame,
      isWatchOnly: this.isWatchOnly,
      isGameWithBot: this.isGameWithBot,
      isWaitingForRematchResponse: this.isWaitingForRematchResponse,
      puzzleMode: this.puzzleMode,
      isGameOver: this.isGameOver,
      boardViewMode: this.boardViewMode,
      isSeriesEnded: controls.isSeriesEnded(),
      selectedPuzzleId: this.puzzleMode
        ? (this.selectedProblem?.id ?? null)
        : null,
    });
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

  cancelPreload() {
    this.initialWagersMatchId = null;
    this.cancelRematchScoresPreload?.();
    this.cancelRematchScoresPreload = null;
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

  clearFlipOverride() {
    this.moveHistoryFlipOverrideEnabled = false;
    this.moveHistoryFlipOverrideSessionId = null;
    this.moveHistoryFlipOverrideBaseBoardFlipped = null;
  }

  beginBoardRender(setMetadataSwapped: (swapped: boolean) => void) {
    this.boardRenderSessionId += 1;
    setMetadataSwapped(false);
    this.clearFlipOverride();
    return this.boardRenderSessionId;
  }

  beginLocalMatch(mode: "local" | "bot") {
    this.botScoreReactionPlayedTurns.clear();
    this.isReconnect = false;
    this.didConnect = false;
    this.isWaitingForInviteToGetAccepted = false;
    this.flashbackMode = false;
    this.clearInputsAndResult();
    this.isInviteBotIntoLocalGameUnavailable = mode === "bot";
    this.didMakeFirstLocalPlayerMoveOnLocalBoard = false;
    this.didStartLocalGame = true;
    this.transition({
      mode,
      isGameOver: false,
      isWaitingForRematchResponse: false,
    });
  }

  resetMatch() {
    this.wagerOutcomeAnimationAllowed = false;
    this.wagerMatchId = null;
    this.didStartLocalGame = false;
    this.isReconnect = false;
    this.didConnect = false;
    this.resetReconnectRequest();
    this.isInviteBotIntoLocalGameUnavailable = false;
    this.didMakeFirstLocalPlayerMoveOnLocalBoard = false;
    this.transition({
      mode: this.isWatchOnly ? "watch" : "local",
      isWaitingForRematchResponse: false,
      isGameOver: false,
    });
  }

  clearInputsAndResult() {
    this.resignedColor = undefined;
    this.winnerByTimerColor = undefined;
    this.currentInputs = [];
  }

  clearReactions() {
    this.lastReactionTime = 0;
    this.lastBotMoveTimestamp = 0;
    this.processedVoiceReactions.clear();
  }
}
