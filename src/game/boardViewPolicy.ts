export type BoardViewMode = "activeLive" | "waitingLive" | "historicalView";

type GameMode = {
  isOnlineGame: boolean;
  isWatchOnly: boolean;
  isGameWithBot: boolean;
};

type BoardViewUiContext = GameMode & {
  mode: BoardViewMode;
  canEndMatch: boolean;
  isSeriesEnded: boolean;
};

export function deriveBoardViewControls(view: BoardViewUiContext) {
  const { mode, isOnlineGame, isWatchOnly, isSeriesEnded } = view;
  const participant = isOnlineGame && !isWatchOnly;
  const live = mode === "activeLive";
  const history = mode === "historicalView";
  const waiting = mode === "waitingLive";
  return {
    endMatchVisible: live
      ? null
      : participant && (isSeriesEnded || view.canEndMatch),
    endMatchConfirmed: history && participant && isSeriesEnded ? true : null,
    voiceReactionVisible:
      live && !isOnlineGame
        ? null
        : participant || (history && view.isGameWithBot),
    hideGameControls: history,
    automoveVisible: waiting ? false : null,
    undoVisible: waiting ? false : null,
    undoEnabled: waiting ? false : null,
    hideTimers: !live,
  } as const;
}

type LiveBoardState = GameMode & {
  puzzleMode: boolean;
  didStartLocalGame: boolean;
  isGameOver: boolean;
  isPlayerSideTurn: boolean;
};

export type LiveBoardUpdate =
  | { type: "connect"; matchId: string }
  | { type: "restore"; timerRestored: boolean }
  | { type: "turn" };

function turnCooldown(state: LiveBoardState, update: LiveBoardUpdate) {
  if (!state.isOnlineGame) return null;
  if (state.isPlayerSideTurn) return "clear";
  if (update.type === "turn") return "start";
  if (update.type === "restore" && update.timerRestored) return null;
  return "restore";
}

export function deriveLiveBoardControls(
  state: LiveBoardState,
  update: LiveBoardUpdate,
) {
  const { isOnlineGame, isWatchOnly, isPlayerSideTurn, isGameWithBot } = state;
  const resume = update.type !== "turn";
  if (isWatchOnly || (resume && state.isGameOver)) return null;
  if (!isOnlineGame && (!resume || !state.didStartLocalGame)) return null;

  return {
    showResign: resume && (isOnlineGame || !state.puzzleMode),
    showHistory: resume || isPlayerSideTurn,
    showMoves: !isOnlineGame || isPlayerSideTurn,
    voiceReactionVisible: isOnlineGame ? null : isGameWithBot,
    automoveEnabled: isOnlineGame ? null : !isGameWithBot || isPlayerSideTurn,
    cooldown: turnCooldown(state, update),
  } as const;
}
