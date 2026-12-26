import { createGameModelController } from "./gameplaySession";
import { createBoardInput, createBoardOrientation } from "./boardOrientation";
import {
  createBoardViewControls,
  createLiveBoardView,
} from "./boardViewController";
import {
  createArchiveRefresh,
  createRematchNavigation,
} from "./rematchNavigation";
import {
  createHistorySelection,
  createMoveHistoryViewing,
} from "./moveHistoryViewing";
import { createLocalMatch, createRematchAction } from "./localMatchController";
import { createOnlineRematch } from "./onlineRematch";
import { createMatchResults, createResignAction } from "./matchResults";
import { createPuzzleActions } from "./puzzleActions";
import {
  createMatchHydration,
  type InitialGameHydration,
} from "./matchHydration";
import { createMatchReplay, createMatchUpdates } from "./matchUpdates";
import { createMatchRecovery } from "./matchRecovery";
import { createMatchAppearance } from "./matchAppearance";
import { createOnlineRematchControls } from "./onlineRematchControls";
import type { Aura } from "@mons/shared/appearance";
import * as MonsRules from "mons-rules";
import {
  markMainGameContentReady,
  markMainGameError,
  markMainGameWaiting,
  onMainGameLoaded,
} from "./mainGameLoadState";
import { createMatchTimerController } from "./matchTimerController";
import { createGameSessionLifecycle } from "./gameSessionLifecycle";
import { GameSessionState } from "./gameSessionState";
import { createAutomatchFlow } from "./automatchFlow";
import {
  applyDisposedControlsPreset,
  applyGameplayControlsPreset,
  applyRouteControlsPreset,
} from "./sessionControls";
import { requestSmartAutomoveFromWorker } from "./automoveWorkerClient";
import { suggestAutomove } from "./automoveWorkerProtocol";
import {
  createLocalMoves,
  type InputPreview,
  type TurnConfirmation,
} from "./localMoves";
import { planMoveEffects, type CommittedMove } from "./moveEffects";
import { inputHighlights } from "./inputHighlights";
import {
  getAutomoveWorkerFailurePolicy,
  getWatchAutomoveWorkerRetryDelayMs,
  type AutomoveWorkerFailurePolicy,
} from "./automoveWorkerFailurePolicy";
import * as Board from "./board";
import {
  tokensForSingleMoveEvents,
  MoveHistoryEntry,
} from "./moveEventStrings";
import {
  Location,
  AssistedInputKind,
  Sound,
  InputModifier,
  Trace,
} from "../utils/gameModels";
import { playSounds, playReaction, newReactionOfKind } from "../content/sounds";
import {
  gameConnection as connection,
  isGameConnectionBound,
} from "./gameConnectionPort";
import {
  showMoveHistoryButton,
  setWatchOnlyVisible,
  showResignButton,
  showVoiceReactionButton,
  setUndoEnabled,
  setUndoVisible,
  disableAndHideUndoResignAndTimerControls,
  hideTimerButtons,
  showTimerButtonProgressing,
  enableTimerVictoryClaim,
  showPrimaryAction,
  PrimaryActionType,
  type PrimaryAction,
  setInviteLinkActionVisible,
  setAutomatchVisible,
  setHomeVisible,
  setIsReadyToCopyExistingInviteLink,
  setAutomoveActionVisible,
  setAutomoveActionEnabled,
  setAutomatchEnabled,
  setAutomatchWaitingState,
  setBotGameOptionVisible,
  setEndMatchVisible,
  setEndMatchConfirmed,
  showWaitingStateText,
  setBrushAndNavigationButtonDimmed,
  setNavigationListButtonVisible,
  setPlaySamePuzzleAgainButtonVisible,
  closeNavigationAndAppearancePopupIfAny,
} from "../ui/controls/bottomControlsPort";
import {
  triggerMoveHistoryPopupReload,
  getMoveHistorySelection,
  isMoveHistoryPopupOpen,
  setMoveHistorySelection,
} from "../ui/controls/moveHistoryPopupStore";
import { bindTutorialProgressSyncHandler } from "../ui/controls/tutorialProgressPort";
import {
  Match,
  MatchWagerState,
  HistoricalMatchPair,
  InviteReaction,
} from "../connection/connectionModels";
import { recalculateRatingsLocallyForUids } from "../utils/playerMetadata";
import {
  getNextProblem,
  Problem,
  markProblemCompleted,
  getTutorialCompleted,
} from "../content/problems";
import { storage } from "../utils/storage";
import { hideNotificationBanner } from "../ui/identity/profileUiPort";
import { showVideoReaction } from "../ui/controls/boardReactionPort";
import { setIslandButtonDimmed } from "../runtime/islandButtonPort";
import {
  getWagerState,
  setCurrentWagerMatch,
  subscribeToWagerState,
} from "./wagerState";
import {
  isTransitionInProgress,
  transition,
  transitionToHome,
} from "../session/sessionTransitionPort";
import { getCurrentSessionId, getSessionGuard } from "./matchSession";
import {
  batchGameControlsUpdates,
  updateGameControlsContext,
} from "./gameControlsStore";
import { createRematchViewing } from "./rematchViewing";
import { refreshSpectatorMining } from "../island/miningHydration";
import { syncOwnProfileMiningState } from "../services/ownProfileMiningHydration";
import { rocksMiningService } from "../services/rocksMiningService";
import { sessionAuth } from "../session/sessionAuth";
import {
  peekInitialIdentity,
  wasInitialIdentityConsumed,
} from "../services/initialIdentityBootstrap";
import { getCurrentRouteState } from "../navigation/routeState";
import {
  buildGameSeedForStoredVariant,
  buildRandomGameSeed,
  createGameModelForStoredVariant,
  getAllGameVariantNames,
  legacyDefaultGameVariant,
  StoredGameVariant,
} from "./gameVariants";
import { buildInitialRouteGameSeed } from "./gameSeedSelection";
import {
  BOARD_GRID_SIZE,
  BoardSquareType,
  BoardSquareTypeGrid,
  createLegacyBoardSquareTypeGrid,
  getDisplayedBoardSquareType,
} from "./boardSquareTypes";
import {
  getNextBotAutomoveMode,
  normalizeBotAutomoveMode,
  type BotAutomoveMode,
} from "./botAutomoveMode";
import {
  clearAllManagedGameTimeouts as clearManagedGameTimeouts,
  clearManagedGameTimeout,
  setManagedGameTimeout,
} from "./managedGameTimeouts";
import { bindGameInputRuntime } from "./gameInputPort";
import {
  buildGameFromMoveStreams,
  countRecordedMovesInHistoricalPair as resolveRecordedMoveCount,
  getHistoricalPairGameVariant,
  getHistoricalResignedColor as resolveHistoricalResignedColor,
  getHistoricalWinnerByTimerColor as resolveHistoricalTimerWinnerColor,
  getMatchMovesByColor as resolveMatchMovesByColor,
  getTrustedGameFromMatchPair as resolveTrustedGameFromMatchPair,
  normalizePersistedMoveHistory,
  type TrustedMatchPairGame,
} from "./historicalMatchModels";

export type { RematchSeriesNavigatorItem } from "./boardOrientation";

const session = new GameSessionState(getCurrentRouteState());

const displayedBoardSquareTypeListeners = new Set<
  (squareTypes: BoardSquareTypeGrid | null) => void
>();
let displayedBoardSquareTypes: BoardSquareTypeGrid | null = null;
const waitingAnimationBoardSquareTypes = new Map<
  StoredGameVariant,
  BoardSquareTypeGrid
>();
const isCreateInviteRoute = () =>
  session.activeRouteState.mode === "home" ||
  session.activeRouteState.mode === "event";
const isBotsRoute = () => session.activeRouteState.mode === "watch";
type AutomovePreference = BotAutomoveMode;
let botAutomoveMode: BotAutomoveMode = normalizeBotAutomoveMode(
  storage.getBotAutomoveMode("normal"),
);
const offMainThreadAutomoveRetryDelayMs = 15_000;
let offMainThreadAutomoveDisabledUntilMs = 0;
type PendingAutomove = {
  playerRequested: boolean;
  handoffToBot?: () => void;
};
const pendingAutomoves = new WeakMap<MonsRules.Game, PendingAutomove>();
const isAutomoveDebugLoggingEnabled = import.meta.env.DEV;
const debugAutomove = (
  message: string,
  details?: Record<string, unknown>,
): void => {
  if (!isAutomoveDebugLoggingEnabled) {
    return;
  }
  if (details) {
    console.debug(`[automove] ${message}`, details);
    return;
  }
  console.debug(`[automove] ${message}`);
};

const boardSquareTypeGridsEqual = (
  a: BoardSquareTypeGrid | null,
  b: BoardSquareTypeGrid | null,
): boolean => {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  for (let row = 0; row < a.length; row += 1) {
    const aRow = a[row]!;
    const bRow = b[row]!;
    if (aRow.length !== bRow.length) {
      return false;
    }
    for (let col = 0; col < aRow.length; col += 1) {
      if (aRow[col] !== bRow[col]) {
        return false;
      }
    }
  }
  return true;
};

const normalizeBoardSquareType = (
  square: MonsRules.Square,
): BoardSquareType => {
  switch (square.kind) {
    case "mana-base":
      return "manaBase";
    case "supermana-base":
      return "supermanaBase";
    case "mana-pool":
      return "manaPool";
    case "consumable-base":
      return "consumableBase";
    case "mon-base":
      return "monBase";
    case "regular":
    default:
      return "regular";
  }
};

const buildBoardSquareTypeGrid = (
  gameModel: MonsRules.Game,
  _gameVariant: unknown = currentGameVariant,
): BoardSquareTypeGrid => {
  const squareTypes: BoardSquareTypeGrid = [];
  for (let row = 0; row < BOARD_GRID_SIZE; row += 1) {
    const squareTypeRow: BoardSquareType[] = [];
    for (let col = 0; col < BOARD_GRID_SIZE; col += 1) {
      const square = gameModel.squareAt({ row, column: col });
      squareTypeRow.push(
        getDisplayedBoardSquareType(normalizeBoardSquareType(square), true),
      );
    }
    squareTypes.push(squareTypeRow);
  }
  return squareTypes;
};

const getDisplayedBoardVariant = (
  inFlashbackMode: boolean = session.flashbackMode,
): StoredGameVariant => {
  const selection = rematchViewing.getSelection();
  if (inFlashbackMode && selection) {
    return getHistoricalPairGameVariant(selection.pair);
  }
  return currentGameVariant;
};

const setDisplayedBoardSquareTypes = (
  squareTypes: BoardSquareTypeGrid | null,
) => {
  if (boardSquareTypeGridsEqual(displayedBoardSquareTypes, squareTypes)) {
    return;
  }
  displayedBoardSquareTypes = squareTypes;
  displayedBoardSquareTypeListeners.forEach((listener) =>
    listener(squareTypes),
  );
};

const updateDisplayedBoardSquareTypes = (
  gameModel: MonsRules.Game | null | undefined,
  gameVariant: unknown = getDisplayedBoardVariant(),
) => {
  setDisplayedBoardSquareTypes(
    gameModel ? buildBoardSquareTypeGrid(gameModel, gameVariant) : null,
  );
};

const refreshDisplayedBoardSquareTypes = (
  inFlashbackMode: boolean = session.flashbackMode,
) => {
  updateDisplayedBoardSquareTypes(
    inFlashbackMode ? flashbackStateGame : game,
    getDisplayedBoardVariant(inFlashbackMode),
  );
};

const getWaitingAnimationBoardSquareTypes = (
  gameVariant: StoredGameVariant,
): BoardSquareTypeGrid => {
  const cachedSquareTypes = waitingAnimationBoardSquareTypes.get(gameVariant);
  if (cachedSquareTypes) {
    return cachedSquareTypes;
  }

  const gameModel = createGameModelForStoredVariant(gameVariant);
  const squareTypes = buildBoardSquareTypeGrid(gameModel, gameVariant);
  waitingAnimationBoardSquareTypes.set(gameVariant, squareTypes);
  return squareTypes;
};

const getManaBaseLayoutKey = (
  squareTypes: BoardSquareTypeGrid | null,
): string | null => {
  if (!squareTypes) {
    return null;
  }
  const locations: string[] = [];
  squareTypes.forEach((row, rowIndex) => {
    row.forEach((squareType, colIndex) => {
      if (squareType === "manaBase") {
        locations.push(`${rowIndex}:${colIndex}`);
      }
    });
  });
  return locations.length > 0 ? locations.join(",") : null;
};

export function showNextWaitingAnimationBoardVariant() {
  const currentLayout = getManaBaseLayoutKey(displayedBoardSquareTypes);
  const variantsToTry = [...getAllGameVariantNames()];
  while (variantsToTry.length > 0) {
    const variantIndex = Math.floor(Math.random() * variantsToTry.length);
    const [gameVariant] = variantsToTry.splice(variantIndex, 1);
    if (!gameVariant) {
      continue;
    }
    const squareTypes = getWaitingAnimationBoardSquareTypes(gameVariant);
    const candidateLayout = getManaBaseLayoutKey(squareTypes);
    if (!candidateLayout || candidateLayout === currentLayout) {
      continue;
    }
    setDisplayedBoardSquareTypes(squareTypes);
    return;
  }

  if (!currentLayout) {
    setDisplayedBoardSquareTypes(createLegacyBoardSquareTypeGrid());
  }
}

export function restoreBoardVariantAfterWaitingAnimation() {
  refreshDisplayedBoardSquareTypes();
}

export const subscribeToDisplayedBoardSquareTypes = (
  listener: (squareTypes: BoardSquareTypeGrid | null) => void,
) => {
  displayedBoardSquareTypeListeners.add(listener);
  listener(displayedBoardSquareTypes);
  return () => {
    displayedBoardSquareTypeListeners.delete(listener);
  };
};

let game: MonsRules.Game;
let flashbackStateGame: MonsRules.Game;
let botPlayerColor: MonsRules.Color;
let playerSideColor: MonsRules.Color;

const remoteMoveSync = createMatchReplay({
  getGame: () => game,
  connection,
  session,
  getSessionGuard,
  onReplayOutput: (output) => handleCommittedMove({ output, source: "remote" }),
});

const botReactionVariationsWhenPlayerScores = [
  17, 20, 374, 429, 465, 900999,
] as const;
const botReactionVariationsWhenBotScores = [40, 63, 210, 900225] as const;
const botScoreReactionChance = 0.2;
const minimumIntervalBetweenBotMovesMs = 777;
const botTurnComputationDelayMs = 420;

const getRandomReactionVariation = (
  variations: readonly [number, ...number[]],
): number => {
  const variationIndex = Math.floor(Math.random() * variations.length);
  return variations[variationIndex]!;
};

const gameModelFromFen = (fen: unknown): MonsRules.Game | null => {
  if (typeof fen !== "string") {
    return null;
  }
  try {
    return MonsRules.Game.fromFen(fen) ?? null;
  } catch {
    return null;
  }
};

const loadCurrentGameFromFen = (fen: string): boolean => {
  const gameFromFen = gameModelFromFen(fen);
  if (!gameFromFen) {
    return false;
  }
  installCurrentGameModel(gameFromFen);
  return true;
};

let currentGameVariant: StoredGameVariant = legacyDefaultGameVariant;
const matchTimers = createMatchTimerController({
  getContext: () => ({
    isOnlineGame: session.isOnlineGame,
    isReconnect: session.isReconnect,
    didConnect: session.didConnect,
    isWatchOnly: session.isWatchOnly,
    isGameOver: session.isGameOver,
    hasWinner: game.winner !== undefined,
    hasTimerWinner: session.winnerByTimerColor !== undefined,
    isPlayerSideTurn: isPlayerSideTurn(),
    boardViewMode: session.boardViewMode,
    turnNumber: game.turnNumber,
    activeColor:
      game.activeColor === MonsRules.Color.White
        ? "white"
        : game.activeColor === MonsRules.Color.Black
          ? "black"
          : null,
    activeMatchId: connection.getActiveMatchId(),
    fallbackMatchId: session.wagerMatchId,
  }),
  matchBelongsToCurrentInvite: (matchId) =>
    connection.matchBelongsToCurrentInvite(matchId),
  now: () => Date.now(),
  createSessionGuard: getSessionGuard,
  setTimeout: setManagedGameTimeout,
  clearTimeout: clearManagedGameTimeout,
  showCountdown: Board.showTimer,
  hideCountdown: Board.hideTimerCountdownDigits,
  hideButtons: hideTimerButtons,
  showProgress: showTimerButtonProgressing,
  enableVictoryClaim: enableTimerVictoryClaim,
  onTerminal: (onConnect, color) => handleVictoryByTimer(onConnect, color),
});
const rematchViewing = createRematchViewing({
  loadMatchPair: (matchId) => connection.loadHistoricalMatchPair(matchId),
  buildHistoricalGame: buildHistoricalGameModel,
  countRecordedMoves: countRecordedMovesInHistoricalPair,
  createSessionGuard: getSessionGuard,
  setTimeout: setManagedGameTimeout,
  clearTimeout: clearManagedGameTimeout,
  wait: (delay) => new Promise((resolve) => window.setTimeout(resolve, delay)),
});

const boardViewDebugLogsEnabled = import.meta.env.DEV;
const isFirstLocalRematchSeriesMatchActive = () => {
  const descriptor = getLocalRematchSeriesDescriptor();
  return !descriptor || descriptor.activeMatchId === descriptor.inviteId;
};

const shouldShowInviteBotIntoLocalGameButton = () =>
  session.mode === "local" &&
  !session.isInviteBotIntoLocalGameUnavailable &&
  !session.isGameOver &&
  session.didStartLocalGame &&
  session.didMakeFirstLocalPlayerMoveOnLocalBoard &&
  isCreateInviteRoute() &&
  isFirstLocalRematchSeriesMatchActive() &&
  game.turnNumber <= 2;

const shouldShowBotStrengthControlButton = () =>
  session.isGameWithBot &&
  session.boardViewMode === "activeLive" &&
  !session.flashbackMode;

const syncBotStrengthControlButton = () => {
  Board.setBotStrengthControlMode(botAutomoveMode);
  Board.setBotStrengthControlVisible(shouldShowBotStrengthControlButton());
};

const syncInviteBotIntoLocalGameButton = () => {
  Board.setInviteBotButtonVisible(shouldShowInviteBotIntoLocalGameButton());
  syncBotStrengthControlButton();
};

export function didSyncTutorialProgress() {
  if (getTutorialCompleted()) {
    hideNotificationBanner();
  }
  // TODO: update banner numbers if needed
}

bindTutorialProgressSyncHandler(didSyncTutorialProgress);

function playIncomingInviteReaction(
  reaction: InviteReaction,
  metadataIsOpponentSide: boolean,
): void {
  const displaySlotIsOpponent = Board.isMetadataSideDisplayedAtOpponentSlot(
    metadataIsOpponentSide,
  );
  if (reaction.kind === "sticker") {
    playSounds([Sound.EmoteReceived]);
    showVideoReaction(displaySlotIsOpponent, reaction.variation);
    return;
  }
  Board.showVoiceReactionText(reaction.kind, metadataIsOpponentSide);
  playReaction(reaction);
}

function shouldPreserveHistoricalViewForCurrentInvite(): boolean {
  const selection = rematchViewing.getSelection();
  return (
    session.boardViewMode === "historicalView" &&
    selection !== null &&
    connection.matchBelongsToCurrentInvite(selection.matchId)
  );
}

function resetLocalRematchSeriesState() {
  rematchViewing.resetLocalSeries();
  Board.resetLocalHumanSeriesOpponentAvatar();
}

function localPlayerUid() {
  if (session.isWatchOnly) return null;
  return Board.playerSideMetadata.uid || connection.getSameProfilePlayerUid();
}

function getViewedMatchPlayerColor(
  matchId: string,
  pair: HistoricalMatchPair,
): "white" | "black" | null {
  if (session.isWatchOnly) return null;
  const uid = localPlayerUid();
  const host = !!uid && uid === pair.hostPlayerId;
  const guest = !!uid && uid === pair.guestPlayerId;
  const hostColor = uid && connection.getHostColorForMatch(matchId);
  if (hostColor && host) return hostColor;
  if (hostColor && guest) return hostColor === "white" ? "black" : "white";
  const seriesColor = connection.getSameProfileColorForMatch(matchId);
  if (seriesColor) return seriesColor;
  if (host) return pair.hostMatch?.color ?? null;
  if (guest) return pair.guestMatch?.color ?? null;
  return null;
}

function getPreferredHistoricalGame(pair: HistoricalMatchPair) {
  const { hostMatch, guestMatch } = pair;
  const host = gameModelFromFen(hostMatch?.fen);
  const guest = gameModelFromFen(guestMatch?.fen);
  if (!host || !guest) return host ?? guest;
  const uid = localPlayerUid();
  if (uid && pair.hostPlayerId === uid) return host;
  if (uid && pair.guestPlayerId === uid) return guest;
  const hostLength = hostMatch?.flatMovesString?.length ?? 0;
  const guestLength = guestMatch?.flatMovesString?.length ?? 0;
  return guestLength > hostLength ? guest : host;
}

function getTrustedGameFromMatchPair(
  pair: HistoricalMatchPair,
): TrustedMatchPairGame | null {
  return resolveTrustedGameFromMatchPair(pair, gameModelFromFen);
}

function buildHistoricalGameModel(
  matchId: string,
  pair: HistoricalMatchPair,
): MonsRules.Game | null {
  const saved =
    getTrustedGameFromMatchPair(pair)?.gameModel ??
    getPreferredHistoricalGame(pair);
  if (saved || !pair.hostMatch || !pair.guestMatch) return saved;

  const moves = resolveMatchMovesByColor(
    pair,
    connection.getHostColorForMatch(matchId),
  );
  const white = normalizePersistedMoveHistory(moves.whiteMoves);
  const black = normalizePersistedMoveHistory(moves.blackMoves);
  if (white === null || black === null) return null;
  return buildGameFromMoveStreams(
    getHistoricalPairGameVariant(pair),
    white,
    black,
  );
}

function countRecordedMovesInHistoricalPair(
  matchId: string,
  pair: HistoricalMatchPair,
): number {
  return resolveRecordedMoveCount(
    pair,
    connection.getHostColorForMatch(matchId),
  );
}

function getHistoricalResignedColor(
  matchId: string,
  pair: HistoricalMatchPair,
): MonsRules.Color | undefined {
  return resolveHistoricalResignedColor(
    pair,
    connection.getHostColorForMatch(matchId),
  );
}

function getHistoricalWinnerByTimerColor(
  matchId: string,
  pair: HistoricalMatchPair,
): MonsRules.Color | undefined {
  return resolveHistoricalTimerWinnerColor(
    pair,
    connection.getHostColorForMatch(matchId),
  );
}

function getDisplayResignedColor(
  inFlashbackMode: boolean,
): MonsRules.Color | undefined {
  const selection = rematchViewing.getSelection();
  if (
    session.boardViewMode === "historicalView" &&
    inFlashbackMode &&
    selection
  ) {
    const localSnapshot = rematchViewing.getLocalSnapshot(selection.matchId);
    if (localSnapshot?.resignedColor === "white") {
      return MonsRules.Color.White;
    }
    if (localSnapshot?.resignedColor === "black") {
      return MonsRules.Color.Black;
    }
    return getHistoricalResignedColor(selection.matchId, selection.pair);
  }
  return session.resignedColor;
}

function getDisplayWinnerByTimerColor(
  inFlashbackMode: boolean,
): MonsRules.Color | undefined {
  if (session.boardViewMode === "historicalView" && inFlashbackMode) {
    const selection = rematchViewing.getSelection();
    return selection
      ? getHistoricalWinnerByTimerColor(selection.matchId, selection.pair)
      : undefined;
  }
  return session.winnerByTimerColor;
}

function shouldShowTerminalIndicators(
  inFlashbackMode: boolean,
  displayGame: MonsRules.Game,
): boolean {
  if (!session.flashbackMode || !inFlashbackMode) {
    return true;
  }
  if (typeof getMoveHistorySelection() === "number") return false;
  return displayGame.toFen() === getMoveHistorySourceGame().toFen();
}

function hasTerminalResultForDisplayedGame(
  displayGame: MonsRules.Game,
  inFlashbackMode: boolean,
): boolean {
  if (!shouldShowTerminalIndicators(inFlashbackMode, displayGame)) {
    return false;
  }
  const displayResignedColor = getDisplayResignedColor(inFlashbackMode);
  const displayWinnerByTimerColor =
    getDisplayWinnerByTimerColor(inFlashbackMode);
  return (
    displayGame.winner !== undefined ||
    displayResignedColor !== undefined ||
    displayWinnerByTimerColor !== undefined
  );
}

function shouldHideBoardMoveStatuses(
  displayGame: MonsRules.Game,
  inFlashbackMode: boolean,
): boolean {
  if (session.boardViewMode === "waitingLive") {
    return true;
  }
  if (isMoveHistoryPopupOpen()) {
    return false;
  }
  if (session.boardViewMode === "historicalView") {
    return true;
  }
  return hasTerminalResultForDisplayedGame(displayGame, inFlashbackMode);
}

export async function preloadRematchSeriesScores(): Promise<boolean> {
  if (!session.isOnlineGame) {
    return false;
  }
  const descriptor = connection.getRematchSeriesDescriptor();
  if (!descriptor || !descriptor.hasSeries) {
    return false;
  }
  const targetMatchIds = descriptor.matches
    .filter(
      (descriptorItem) => descriptorItem.matchId !== descriptor.activeMatchId,
    )
    .map((descriptorItem) => descriptorItem.matchId);
  return rematchViewing.prefetchScores(
    descriptor.activeMatchId,
    targetMatchIds,
    triggerMoveHistoryPopupReload,
  );
}

export function getVerboseTrackingEntities(): MoveHistoryEntry[] {
  const entities = getMoveHistorySourceGame().trackingEntries;
  if (entities.length === 0) {
    return [{ segments: [], hasTurnSeparator: false }];
  }
  return entities.map((entity) => {
    return tokensForSingleMoveEvents(entity.events, entity.color);
  });
}

export function getFenForMoveHistoryIndex(index: number): string | null {
  const entities = getMoveHistorySourceGame().trackingEntries;
  const entity = entities[index];
  if (!entity) {
    return null;
  }
  const isLatest = index === entities.length - 1;
  if (isLatest) {
    return getMoveHistorySourceGame().toFen();
  }
  return entity.fen;
}

export function didAttemptAuthentication() {
  if (
    !session.isOnlineGame &&
    !session.didStartLocalGame &&
    isCreateInviteRoute() &&
    !session.isWaitingForInviteToGetAccepted &&
    !session.didConnect
  ) {
    if (!getTutorialCompleted()) {
      if (storage.isFirstLaunch()) {
        storage.trackFirstLaunch();
      }
    }
  }
}

function withGameState<T extends object>(effects: T) {
  return {
    ...effects,
    get playerSideColor() {
      return playerSideColor;
    },
    set playerSideColor(value: MonsRules.Color) {
      playerSideColor = value;
    },
    get botPlayerColor() {
      return botPlayerColor;
    },
    set botPlayerColor(value: MonsRules.Color) {
      botPlayerColor = value;
    },
    get game() {
      return game;
    },
    set game(value: MonsRules.Game) {
      game = value;
    },
    get currentGameVariant() {
      return currentGameVariant;
    },
    set currentGameVariant(value: StoredGameVariant) {
      currentGameVariant = value;
    },
    get flashbackStateGame() {
      return flashbackStateGame;
    },
    set flashbackStateGame(value: MonsRules.Game) {
      flashbackStateGame = value;
    },
  };
}

const common = {
  Board,
  session,
  connection,
  matchTimers,
  rematchViewing,
  remoteMoveSync,
  batchGameControlsUpdates,
  triggerMoveHistoryPopupReload,
};

session.bindControls({
  getCurrentSessionId,
  isSeriesEnded: () =>
    isGameConnectionBound() && !!connection.rematchSeriesEndIsIndicated(),
  updateGameControlsContext,
});
const model = createGameModelController(withGameState({ remoteMoveSync }));
const { applyGameSeedToCurrentGame, installCurrentGameModel } = model;
const appearance = createMatchAppearance(common);
const { getDisplayedMatchPresentation } = appearance;
export const { didReceiveMatchPresentationUpdate } = appearance;
const boardInput = createBoardInput(common);
const { nextBoardRenderSession } = boardInput;
const orientation = createBoardOrientation(
  withGameState({
    ...common,
    getViewedMatchPlayerColor,
    isCreateInviteRoute,
    isTransitionInProgress,
    setUndoEnabled,
  }),
);
const {
  activeBoardShouldBeFlipped,
  canHandleLiveBoardInput,
  clearMoveHistoryFlipOverrideForCurrentSession,
  ensureLocalRematchSeriesInitialized,
  getLocalRematchSeriesDescriptor,
  getMoveHistorySourceGame,
  updateUndoButtonBasedOnGameState,
} = orientation;
export const { canHandleUndo, getRematchSeriesNavigatorItems } = orientation;

const rematchControls = createOnlineRematchControls({
  ...common,
  showPrimaryAction,
  setEndMatchConfirmed,
  setEndMatchVisible,
  restoreLiveBoardView: () => liveView.restoreLiveBoardView(),
});
const { syncOnlineRematchControls } = rematchControls;
export const { didReceiveRematchesSeriesEndIndicator, didClickEndMatchButton } =
  rematchControls;
const viewControls = createBoardViewControls({
  ...common,
  boardViewDebugLogsEnabled,
  syncInviteBotIntoLocalGameButton,
  canEndOnlineMatch: rematchControls.canEndOnlineMatch,
  disableAndHideUndoResignAndTimerControls,
  hideTimerButtons,
  setAutomoveActionVisible,
  setEndMatchConfirmed,
  setEndMatchVisible,
  setUndoEnabled,
  setUndoVisible,
  showVoiceReactionButton,
  showWaitingStateText,
});
const { applyBoardUiForCurrentView, ensureBoardViewInvariants } = viewControls;
const viewing = {
  ...common,
  ...boardInput,
  ...orientation,
  ...appearance,
  ...viewControls,
  boardViewDebugLogsEnabled,
  isMoveHistoryPopupOpen,
  setMoveHistorySelection,
  setNewBoard,
  markKnownWagerInitialStateReceived,
  applyWagerState,
  syncInviteBotIntoLocalGameButton,
  updateBoardMoveStatuses,
  updateWagerDisplayForMoveNavigation,
};
const liveView = createLiveBoardView(
  withGameState({
    ...viewing,
    isPlayerSideTurn,
    setAutomoveActionEnabled,
    setAutomoveActionVisible,
    setUndoVisible,
    showMoveHistoryButton,
    showResignButton,
    showVoiceReactionButton,
  }),
);
const history = withGameState(viewing);
export const { didSelectRematchSeriesMatch } = createRematchNavigation(
  withGameState({
    ...viewing,
    ...liveView,
    ...createArchiveRefresh(history),
  }),
);
export const { didSelectVerboseTrackingEntity } =
  createHistorySelection(history);
export const {
  didDismissMoveHistoryPopup,
  didOpenMoveHistoryPopup,
  didToggleMoveHistoryBoardFlip,
} = createMoveHistoryViewing(history);

const matchStart = {
  ...common,
  ...model,
  ...liveView,
  ...orientation,
  applyGameplayControlsPreset,
  buildGameSeedForStoredVariant,
  dismissNotificationBannerIfNeeded: hideNotificationBanner,
  loadCurrentGameFromFen,
  resetWagerStateForMatch,
  setEndMatchVisible,
  setNewBoard,
  showWaitingStateText,
  syncInviteBotIntoLocalGameButton,
};
const localMatch = createLocalMatch(
  withGameState({
    ...matchStart,
    automove,
    buildRandomGameSeed,
    setEndMatchConfirmed,
    showVoiceReactionButton,
  }),
);
export const { didClickStartBotGameButton } = localMatch;
const { didConfirmRematchProposal } = createRematchAction(
  withGameState({
    ...matchStart,
    ...localMatch,
    ...rematchControls,
    getNextProblem,
    showNextProblem,
    transitionToHome,
  }),
);
const onlineRematch = createOnlineRematch(
  withGameState({
    ...matchStart,
    syncOnlineRematchControls,
    markMainGameWaiting,
  }),
);
export const {
  didDiscoverExistingRematchProposalWaitingForResponse,
  didJustCreateRematchProposalSuccessfully,
  didUpdateRematchSeriesMetadata,
  failedToCreateRematchProposal,
} = onlineRematch;
const puzzles = createPuzzleActions({
  ...matchStart,
  closeNavigationAndAppearancePopupIfAny,
  playUndoSound: () => playSounds([Sound.Undo]),
  setPlaySamePuzzleAgainButtonVisible,
  showPrimaryAction,
  showPuzzleInstructions,
});
const { resetToTheStartOfThePuzzle } = puzzles;
export const { didSelectPuzzle, playSameCompletedPuzzleAgain } = puzzles;

const results = createMatchResults(
  withGameState({
    ...common,
    canHandleLiveBoardInput,
    disableAndHideUndoResignAndTimerControls,
    getSessionGuard,
    playResultSound: (won: boolean) =>
      playSounds([won ? Sound.Victory : Sound.Defeat]),
    showRematchInterface,
    syncInviteBotIntoLocalGameButton,
    syncWagerOutcome: applyWagerState,
    updateBoardMoveStatuses,
    finishOnlineMatch,
  }),
);
const { handleResignStatus, handleVictoryByTimer } = results;
export const { didClickClaimVictoryByTimerButton } = results;
export const { didClickConfirmResignButton } = createResignAction(
  withGameState({
    connection,
    session,
    canHandleLiveBoardInput,
    handleResignStatus,
  }),
);
const { installInitialGameHydration, showVerifiedMoveHistory } =
  createMatchHydration(
    withGameState({
      ...common,
      getHistoricalResignedColor,
      getHistoricalWinnerByTimerColor,
      installCurrentGameModel,
      isMoveHistoryPopupOpen,
      showMoveHistoryButton,
    }),
  );
const matchEvents = {
  ...common,
  ...boardInput,
  ensureBoardViewInvariants,
  handleResignStatus,
  applyWagerState,
  setAutomatchVisible,
  setInviteLinkActionVisible,
  showWaitingStateText,
};
export const { didReceiveMatchUpdate, didReceiveMatchUpdates } =
  createMatchUpdates(
    withGameState({
      ...matchEvents,
      didConnectTo,
      getSessionGuard,
      isObservedMatchOpponentSide,
      markMainGameContentReady,
      playConnectionSound: () => playSounds([Sound.DidConnect]),
      prepareInitialGameHydration,
      prepareLiveBoardView: liveView.prepareLiveBoardView,
      setAutomoveActionEnabled,
      setAutomoveActionVisible,
      setBotGameOptionVisible,
      setNavigationListButtonVisible,
      showMoveHistoryButton,
      syncOnlineRematchControls,
      updateUndoButtonBasedOnGameState,
    }),
  );
export const { setGameLoadStatus, didRecoverMyMatch } = createMatchRecovery(
  withGameState({
    ...matchEvents,
    activeBoardShouldBeFlipped,
    disableAndHideUndoResignAndTimerControls,
    gameModelFromFen,
    hideTimerButtons,
    installCurrentGameModel,
    markKnownWagerInitialStateReceived,
    markMainGameError,
    preloadRematchScoresAfterGameLoaded,
    resetForOnlineRematch: onlineRematch.resetForOnlineRematch,
    resetWagerStateForMatch,
    setAutomatchWaitingState,
    setEndMatchVisible,
    setHomeVisible,
    setWatchOnlyVisible,
    shouldPreserveHistoricalViewForCurrentInvite,
    showPrimaryAction,
    showVoiceReactionButton,
    verifyMovesIfNeeded,
  }),
);

const lifecycle = createGameSessionLifecycle(session, {
  batch: batchGameControlsUpdates,
  currentRoute: getCurrentRouteState,
  connection,
  board: Board,
  timers: matchTimers,
  moves: remoteMoveSync,
  clearTimeouts: clearManagedGameTimeouts,
  resetRematchViewing: rematchViewing.reset,
  setIslandButtonDimmed,
  setAutomatchWaitingState,
  applyRouteControlsPreset,
  applyDisposedControlsPreset,
  applyGameplayControlsPreset,
  dismissNotificationBanner: hideNotificationBanner,
  reloadHistory: triggerMoveHistoryPopupReload,
  subscribeToWagerState,
  onWagerChange: applyWagerState,
  setCurrentWagerMatch,
  setupBotStrength: () => Board.setBotStrengthControlMode(botAutomoveMode),
  installSeed(route) {
    playerSideColor = MonsRules.Color.White;
    applyGameSeedToCurrentGame(buildInitialRouteGameSeed(route));
  },
  loadSnapshot: loadCurrentGameFromFen,
  initializeLocalSeries: ensureLocalRematchSeriesInitialized,
  renderPieces() {
    for (const { row, column } of game.contentPositions()) {
      updateLocation(new Location(row, column));
    }
  },
  updateSquareTypes: () => updateDisplayedBoardSquareTypes(game),
  scheduleWatchAutomove,
  updateScoreAndMoves() {
    updateBoardMoveStatuses();
    Board.updateScore(
      game.scores[MonsRules.Color.White],
      game.scores[MonsRules.Color.Black],
      game.winner,
      session.resignedColor,
      session.winnerByTimerColor,
    );
  },
  syncBotControls: syncInviteBotIntoLocalGameButton,
  markContentReady: (watch) =>
    markMainGameContentReady(
      !watch && !session.isGameOver && game.winner === undefined,
    ),
  resetBoardVariant(preserve, waiting) {
    currentGameVariant = legacyDefaultGameVariant;
    if (!preserve) {
      setDisplayedBoardSquareTypes(
        waiting ? createLegacyBoardSquareTypeGrid() : null,
      );
    }
  },
});

export const { go, disposeGameSession } = lifecycle;

function rematchInLoopMode() {
  return batchGameControlsUpdates(() => {
    session.transition({ isGameOver: false });
    applyGameSeedToCurrentGame(buildRandomGameSeed());
    Board.toggleBoardFlipped();
    playerSideColor =
      playerSideColor === MonsRules.Color.White
        ? MonsRules.Color.Black
        : MonsRules.Color.White;
    Board.resetForNewGame();
    Board.didToggleItemsStyleSet(false);
    Board.showRandomEmojisForLoopMode();
    setNewBoard(false);
    session.lastBotMoveTimestamp = 0;
    scheduleWatchAutomove();
  });
}

export function didFindYourOwnInviteThatNobodyJoined(isAutomatch: boolean) {
  Board.setupPlayerId("", true);
  if (!isAutomatch) {
    setInviteLinkActionVisible(true);
    setIsReadyToCopyExistingInviteLink();
    Board.runMonsBoardAsDisplayWaitingAnimation();
  } else if (!isCreateInviteRoute()) {
    setAutomatchWaitingState(true);
    Board.runMonsBoardAsDisplayWaitingAnimation();
  }
  markMainGameWaiting();
}

export function didClickInviteBotIntoLocalGameButton() {
  return batchGameControlsUpdates(() => {
    if (!shouldShowInviteBotIntoLocalGameButton()) return;
    const shouldSendInviteYoReaction =
      game.activeColor === MonsRules.Color.White && game.turnNumber === 1;
    session.botScoreReactionPlayedTurns.clear();
    session.isInviteBotIntoLocalGameUnavailable = true;
    session.transition({ mode: "bot" });
    botPlayerColor = MonsRules.Color.Black;
    playerSideColor = MonsRules.Color.White;
    const boardWasFlippedBeforeTransition = Board.isFlipped;
    const didClearMoveHistoryFlipOverride =
      clearMoveHistoryFlipOverrideForCurrentSession();
    Board.setBoardFlipped(activeBoardShouldBeFlipped());
    Board.showOpponentAsBotPlayer();
    if (Board.isFlipped !== boardWasFlippedBeforeTransition) {
      setNewBoard(false);
    }
    if (didClearMoveHistoryFlipOverride) {
      triggerMoveHistoryPopupReload();
    }
    showResignButton();
    showVoiceReactionButton(true);
    setAutomoveActionVisible(true);
    setAutomoveActionEnabled(isPlayerSideTurn());
    updateUndoButtonBasedOnGameState();
    syncInviteBotIntoLocalGameButton();
    if (shouldSendInviteYoReaction) {
      const inviteReactionGuard = getSessionGuard();
      setManagedGameTimeout(
        () => {
          if (!session.isGameWithBot || session.isGameOver) {
            return;
          }
          const reaction = newReactionOfKind("yo");
          playReaction(reaction);
          Board.showVoiceReactionText("yo", true);
        },
        500,
        inviteReactionGuard,
      );
    }
    session.lastBotMoveTimestamp = 0;
    if (game.activeColor === botPlayerColor) {
      automove();
    }
  });
}

export function didClickBotStrengthControlButton() {
  botAutomoveMode = getNextBotAutomoveMode(botAutomoveMode);
  storage.setBotAutomoveMode(botAutomoveMode);
  syncBotStrengthControlButton();
}

export function handleFreshlySignedInProfileInGameIfNeeded() {
  void connection.seeIfFreshlySignedInProfileIsOneOfThePlayers();
}

export function didFindInviteThatCanBeJoined() {
  showPrimaryAction(PrimaryActionType.JoinGame);
  Board.runMonsBoardAsDisplayWaitingAnimation();
  markMainGameWaiting();
}

export const {
  start: didClickAutomatchButton,
  cancel: didClickCancelAutomatchButton,
  dismiss: dismissPendingAutomatchTransition,
} = createAutomatchFlow(session, {
  connection,
  getSessionGuard,
  currentRoute: getCurrentRouteState,
  transition,
  transitionToHome,
  batch: batchGameControlsUpdates,
  showWaiting() {
    applyGameplayControlsPreset("automatchRequest");
    hideNotificationBanner();
    setNavigationListButtonVisible(false);
    Board.hideBoardPlayersInfo();
    Board.removeHighlights();
    Board.hideAllMoveStatuses();
    Board.runMonsBoardAsDisplayWaitingAnimation();
  },
  clearWaiting() {
    setAutomatchWaitingState(false);
    setAutomatchEnabled(true);
  },
});

function showRematchInterface() {
  if (session.isOnlineGame) syncOnlineRematchControls();
  else if (!session.isWatchOnly) showPrimaryAction(PrimaryActionType.Rematch);
}

export function showItemsAfterChangingAssetsStyle() {
  const displayed = session.flashbackMode ? flashbackStateGame : game;
  displayed.contentPositions().forEach((position) => {
    const location = new Location(position.row, position.column);
    updateLocation(location, session.flashbackMode);
  });

  const inputsToReapply = session.currentInputs;
  if (!inputsToReapply.length) return;
  session.currentInputs = [];
  for (const input of inputsToReapply) {
    didClickSquare(input);
  }
  if (
    session.currentInputs.length === inputsToReapply.length &&
    inputsToReapply.every((input, i) => input === session.currentInputs[i])
  ) {
    session.currentInputs = inputsToReapply;
  }
}

type ResolvedAutomoveOutput =
  | ReturnType<typeof localMoves.prepareAutomove>
  | { kind: "stale" }
  | {
      kind: "worker-retry";
      retryInMs: number;
    };

const resolveAutomoveOutput = async (
  gameModel: MonsRules.Game,
  fen: string,
  preference: AutomovePreference,
  workerFailurePolicy: AutomoveWorkerFailurePolicy,
  isCurrent: () => boolean,
): Promise<ResolvedAutomoveOutput> => {
  const now = Date.now();
  if (
    workerFailurePolicy === "pause-and-retry" ||
    now >= offMainThreadAutomoveDisabledUntilMs
  ) {
    const workerStartedAtMs = Date.now();
    debugAutomove("requesting worker automove", {
      preference,
      fenLength: fen.length,
    });
    try {
      const response = await requestSmartAutomoveFromWorker(fen, preference);
      if (!isCurrent()) return { kind: "stale" };
      const result = localMoves.prepareAutomove(response);
      offMainThreadAutomoveDisabledUntilMs = 0;
      if (workerFailurePolicy === "pause-and-retry") {
        session.consecutiveWatchAutomoveWorkerFailures = 0;
      }
      debugAutomove("worker automove resolved", {
        preference,
        resultKind: result.kind,
        durationMs: Date.now() - workerStartedAtMs,
      });
      return result;
    } catch (error) {
      if (!isCurrent()) return { kind: "stale" };
      if (workerFailurePolicy === "pause-and-retry") {
        const retryInMs = getWatchAutomoveWorkerRetryDelayMs(
          session.consecutiveWatchAutomoveWorkerFailures,
        );
        session.consecutiveWatchAutomoveWorkerFailures += 1;
        debugAutomove("worker automove failed", {
          preference,
          retryDelayMs: retryInMs,
          workerFailurePolicy,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        console.warn(
          "[automove] worker path failed; pausing before restarting the worker",
          error,
        );
        return {
          kind: "worker-retry",
          retryInMs,
        };
      }
      offMainThreadAutomoveDisabledUntilMs =
        Date.now() + offMainThreadAutomoveRetryDelayMs;
      debugAutomove("worker automove failed", {
        preference,
        retryDelayMs: offMainThreadAutomoveRetryDelayMs,
        disabledUntilMs: offMainThreadAutomoveDisabledUntilMs,
        workerFailurePolicy,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      console.warn(
        "[automove] worker path failed, falling back to main-thread automove temporarily",
        error,
      );
    }
  } else {
    debugAutomove("worker automove temporarily disabled; using fallback", {
      preference,
      retryInMs: Math.max(0, offMainThreadAutomoveDisabledUntilMs - now),
    });
  }
  const fallbackStartedAtMs = Date.now();
  debugAutomove("requesting main-thread automove", {
    preference,
  });
  const fallbackResult = suggestAutomove(gameModel, preference);
  debugAutomove("main-thread automove resolved", {
    preference,
    resultKind: fallbackResult.kind,
    durationMs: Date.now() - fallbackStartedAtMs,
  });
  return localMoves.prepareAutomove(fallbackResult);
};

function automove(onAutomoveButtonClick: boolean = false) {
  if (session.isReconnect && !session.didConnect) {
    return;
  }
  const sessionGuard = getSessionGuard();
  const isBotTurn =
    isBotsRoute() ||
    (session.isGameWithBot && game.activeColor === botPlayerColor);
  const preference: AutomovePreference = onAutomoveButtonClick
    ? "fast"
    : isBotTurn
      ? botAutomoveMode
      : "normal";
  const target = getMoveTargetOrReconnect();
  if (!target) {
    if (onAutomoveButtonClick && sessionGuard()) setAutomoveActionEnabled(true);
    return;
  }
  const gameBeforeAutomove = game;
  const fenBeforeAutomove = gameBeforeAutomove.toFen();
  const workerFailurePolicy = getAutomoveWorkerFailurePolicy(isBotsRoute());
  const renderId = session.boardRenderSessionId;
  const selection = session.currentInputs;
  const stillCurrent = () =>
    game === gameBeforeAutomove &&
    game.toFen() === fenBeforeAutomove &&
    (!onAutomoveButtonClick ||
      (renderId === session.boardRenderSessionId &&
        selection === session.currentInputs));
  const syncAutomoveActionState = () => {
    if (isBotsRoute()) {
      return;
    }
    setAutomoveActionEnabled(!session.isGameWithBot || isPlayerSideTurn());
  };
  const pending = pendingAutomoves.get(gameBeforeAutomove);
  if (pending) {
    if (pending.playerRequested && !onAutomoveButtonClick && isBotTurn) {
      pending.handoffToBot = () => {
        if (
          sessionGuard() &&
          stillCurrent() &&
          !session.isGameOver &&
          session.isGameWithBot &&
          game.activeColor === botPlayerColor
        ) {
          automove();
        }
      };
    }
    return;
  }
  const request: PendingAutomove = { playerRequested: onAutomoveButtonClick };
  pendingAutomoves.set(gameBeforeAutomove, request);
  void resolveAutomoveOutput(
    gameBeforeAutomove,
    fenBeforeAutomove,
    preference,
    workerFailurePolicy,
    () =>
      sessionGuard() &&
      !request.handoffToBot &&
      !session.isGameOver &&
      stillCurrent(),
  )
    .then((output: ResolvedAutomoveOutput) => {
      if (!sessionGuard() || request.handoffToBot) {
        return;
      }
      if (output.kind === "worker-retry") {
        syncAutomoveActionState();
        setManagedGameTimeout(
          () => {
            if (session.isGameOver || !isBotsRoute() || !stillCurrent()) {
              return;
            }
            automove();
          },
          output.retryInMs,
          sessionGuard,
        );
        return;
      }
      if (output.kind === "other" || output.kind === "stale") {
        if (output.kind === "other" && stillCurrent())
          Board.hideItemSelectionOrConfirmationOverlay();
        syncAutomoveActionState();
        return;
      }

      const playSuggestion = () => {
        if (!sessionGuard()) return;
        if (stillCurrent()) {
          const result = output.play(
            onAutomoveButtonClick ? "automove" : "bot",
            target.matchId,
          );
          if (result.kind === "committed" && isBotTurn) {
            session.lastBotMoveTimestamp = Date.now();
          }
          if (result.kind !== "pending" && result.kind !== "stale") {
            Board.hideItemSelectionOrConfirmationOverlay();
            if (result.kind === "invalid")
              showInputPreview(result, AssistedInputKind.None);
          }
        }
        syncAutomoveActionState();
      };
      const delay = isBotTurn
        ? session.lastBotMoveTimestamp +
          minimumIntervalBetweenBotMovesMs -
          Date.now()
        : 0;
      if (delay > 0) setManagedGameTimeout(playSuggestion, delay, sessionGuard);
      else playSuggestion();
    })
    .finally(() => {
      pendingAutomoves.delete(gameBeforeAutomove);
      request.handoffToBot?.();
    });
}

function scheduleWatchAutomove() {
  const watchAutomoveGuard = getSessionGuard();
  setManagedGameTimeout(
    () => {
      if (session.isGameOver || !isBotsRoute()) {
        return;
      }
      automove();
    },
    botTurnComputationDelayMs,
    watchAutomoveGuard,
  );
}

export function didClickPrimaryActionButton(action: PrimaryAction): boolean {
  switch (action) {
    case PrimaryActionType.JoinGame:
      connection.setupConnection(true);
      return true;
    case PrimaryActionType.Rematch:
      return didConfirmRematchProposal();
    default:
      return false;
  }
}

export function didClickHomeButton() {
  dismissPendingAutomatchTransition();
  void transitionToHome({ forceMatchScopeReset: true });
}

export function didClickStartTimerButton() {
  if (
    !canHandleLiveBoardInput() ||
    session.mode !== "onlinePlayer" ||
    isPlayerSideTurn()
  )
    return;
  const matchId = matchTimers.getMatchId();
  if (!matchId) return;
  const turn = game.turnNumber;
  const isCurrent = getSessionGuard();
  void connection
    .startTimer()
    .then((result) => {
      if (
        !result.ok ||
        !isCurrent() ||
        session.isGameOver ||
        game.turnNumber !== turn ||
        isPlayerSideTurn()
      )
        return;
      const active = connection.getActiveMatchId();
      if (
        active
          ? active !== matchId
          : !connection.matchBelongsToCurrentInvite(matchId)
      )
        return;
      matchTimers.setStash(matchId, playerSideColor, result.timer);
      if (session.boardViewMode === "activeLive")
        matchTimers.showCountdown(
          false,
          result.timer,
          playerSideColor,
          result.duration,
        );
    })
    .catch(() => {});
}

export function didClickUndoButton() {
  if (!canHandleUndo()) return;
  const target = getMoveTargetOrReconnect();
  if (!target) return;
  const result = localMoves.play(
    [{ kind: "takeback" }],
    "manual",
    target.matchId,
  );
  if (result.kind === "invalid")
    showInputPreview(result, AssistedInputKind.None);
}

export function canChangeEmoji(opponents: boolean): boolean {
  if ((storage.getLoginId("") && !opponents) || isBotsRoute()) {
    return false;
  }
  if (session.isOnlineGame || session.isGameWithBot) {
    return opponents ? false : !session.isWatchOnly;
  } else {
    return true;
  }
}

export function sendPlayerEmojiUpdate(newId: number, aura?: Aura) {
  const auraToSend = aura ?? storage.getPlayerEmojiAura("none");
  connection.updateEmoji(newId, false, auraToSend);
}

function isPlayerSideTurn(): boolean {
  return game.activeColor === playerSideColor;
}

export function didSelectInputModifier(inputModifier: InputModifier) {
  processInput(AssistedInputKind.None, inputModifier);
}

export function didClickSquare(location: Location) {
  if (session.puzzleMode) {
    Board.fastForwardInstructionsIfNeeded();
  }
  processInput(AssistedInputKind.None, InputModifier.None, location);
}

export function didClickOutsideBoard() {
  if (session.puzzleMode && Board.fastForwardInstructionsIfNeeded()) {
    return;
  }
  processInput(AssistedInputKind.None, InputModifier.None, undefined, true);
}

const localMoves = createLocalMoves(
  withGameState({
    ...common,
    getSessionGuard,
    canHandleLiveBoardInput,
    handleStaleOnlineLocalOutput,
    onCommitted: handleCommittedMove,
    clearSelection() {
      session.currentInputs = [];
      Board.removeHighlights();
    },
    showConfirmation({
      from,
      to,
      color,
      showSource,
      confirm,
      cancel,
    }: TurnConfirmation) {
      if (showSource) {
        const source = game.preview([{ kind: "position", position: from }]);
        if (source.kind === "awaiting-input") {
          session.currentInputs = [location(from)];
          showInputPreview(source, AssistedInputKind.None);
        }
      }
      playSounds([Sound.ConfirmEarlyEndTurn]);
      Board.showEndTurnConfirmationOverlay(
        color === MonsRules.Color.Black,
        location(to),
        confirm,
        cancel,
      );
    },
  }),
);

function showInputPreview(
  output: InputPreview,
  assistedInputKind: AssistedInputKind,
  inputLocation?: Location,
) {
  Board.removeHighlights();
  if (output.kind === "invalid") {
    const selected = session.currentInputs;
    session.currentInputs = [];
    if (assistedInputKind !== AssistedInputKind.None) return;
    if (
      selected.length > 1 &&
      inputLocation &&
      !selected[0]!.equals(inputLocation)
    ) {
      processInput(
        AssistedInputKind.ReselectLastInvalidInput,
        InputModifier.None,
        inputLocation,
      );
    } else if (selected.length === 1) {
      processInput(
        AssistedInputKind.FindStartLocationsAfterInvalidInput,
        InputModifier.None,
      );
    }
    return;
  }
  if (
    output.kind === "awaiting-input" &&
    output.options[0]?.action === "select-consumable"
  ) {
    playSounds([Sound.ChoosePickup]);
    Board.showItemSelection();
    return;
  }
  Board.applyHighlights(
    inputHighlights(
      game,
      output,
      session.currentInputs,
      Board.hasBasePlaceholder,
    ),
  );
}

function showScoreReaction(move: CommittedMove) {
  Board.updateScore(
    game.scores[MonsRules.Color.White],
    game.scores[MonsRules.Color.Black],
    game.winner,
    session.resignedColor,
    session.winnerByTimerColor,
  );
  if (
    !session.isGameWithBot ||
    move.source === "remote" ||
    session.botScoreReactionPlayedTurns.has(game.turnNumber)
  )
    return;
  const variations =
    move.color === botPlayerColor
      ? botReactionVariationsWhenBotScores
      : botReactionVariationsWhenPlayerScores;
  session.botScoreReactionPlayedTurns.add(game.turnNumber);
  if (Math.random() < botScoreReactionChance) {
    playSounds([Sound.EmoteReceived]);
    showVideoReaction(
      Board.isMetadataSideDisplayedAtOpponentSlot(true),
      getRandomReactionVariation(variations),
    );
  }
}

function finishGame(isVictory: boolean) {
  finishOnlineMatch(isVictory);
  matchTimers.clearCooldown();
  session.transition({ isGameOver: true });
  session.wagerOutcomeAnimationAllowed = !session.isWatchOnly;
  disableAndHideUndoResignAndTimerControls();
  Board.hideTimerCountdownDigits();
  showRematchInterface();
  applyWagerState();
  if (session.puzzleMode) {
    Board.flashPuzzleSuccess();
    setPlaySamePuzzleAgainButtonVisible(true);
    if (session.selectedProblem)
      markProblemCompleted(session.selectedProblem.id);
  }
}

function scheduleBotAfterMove() {
  if (!session.isGameOver) {
    if (session.isGameWithBot && game.activeColor === botPlayerColor) {
      setManagedGameTimeout(
        () => {
          if (
            !session.isGameOver &&
            session.isGameWithBot &&
            game.activeColor === botPlayerColor
          )
            automove();
        },
        botTurnComputationDelayMs,
        getSessionGuard(),
      );
    } else if (isBotsRoute()) {
      scheduleWatchAutomove();
    }
  } else if (isBotsRoute()) {
    setManagedGameTimeout(rematchInLoopMode, 1150, getSessionGuard());
  }
  if (session.isGameWithBot && !isPlayerSideTurn())
    setAutomoveActionEnabled(false);
}

function handleCommittedMove(move: CommittedMove) {
  lifecycle.prepareCompletedMove();
  const effects = planMoveEffects(move, {
    flashback: session.flashbackMode,
    playerColor: session.isOnlineGame ? playerSideColor : null,
    puzzleInProgress: session.puzzleMode && game.winner === undefined,
  });
  for (const animation of effects.animations) {
    const at = location(animation.at);
    switch (animation.kind) {
      case "splash":
        Board.indicateWaterSplash(at);
        showScoreReaction(move);
        break;
      case "electric":
        Board.indicateElectricHit(at);
        break;
      case "fire":
        Board.indicateFlameGround(at);
        break;
      case "spirit":
        Board.indicateSpiritAction(at);
        break;
      case "potion":
        Board.indicatePotionUsage(at);
        break;
      case "explosion":
        Board.indicateBombExplosion(at);
        break;
    }
  }
  if (effects.outcome === "puzzle-failure") {
    resetToTheStartOfThePuzzle();
    Board.flashPuzzleFailure();
    return;
  }
  if (effects.outcome === "takeback") {
    setNewBoard(false);
    playSounds([Sound.Undo]);
    Board.removeHighlights();
    Board.hideItemSelectionOrConfirmationOverlay();
    updateUndoButtonBasedOnGameState();
    syncInviteBotIntoLocalGameButton();
    if (move.source !== "remote" || session.flashbackMode)
      triggerMoveHistoryPopupReload();
    return;
  }

  if (effects.nextTurn) {
    liveView.syncLiveControls({ type: "turn" });
    Board.hideTimerCountdownDigits();
  }
  if (effects.victory !== undefined) finishGame(effects.victory);
  if (
    move.source !== "remote" &&
    !session.isOnlineGame &&
    !session.isGameWithBot &&
    isCreateInviteRoute()
  ) {
    if (move.color === MonsRules.Color.White && game.turnNumber <= 2) {
      session.didMakeFirstLocalPlayerMoveOnLocalBoard = true;
    } else if (move.color === MonsRules.Color.Black && game.turnNumber > 2) {
      session.isInviteBotIntoLocalGameUnavailable = true;
    }
  }

  Board.removeHighlights();
  if (session.flashbackMode && getMoveHistorySelection() === "latest")
    session.flashbackMode = false;
  for (const at of effects.squares) updateLocation(location(at));
  if (!session.flashbackMode) {
    updateBoardMoveStatuses();
    for (const trace of effects.traces)
      Board.drawTrace(new Trace(location(trace.from), location(trace.to)));
  }
  playSounds(effects.sounds.map((sound) => Sound[sound]));
  if (
    !session.flashbackMode &&
    effects.nextTurn &&
    (session.mode === "onlinePlayer" || session.isGameWithBot) &&
    isPlayerSideTurn()
  ) {
    Board.popOpponentsEmoji();
  }
  if (effects.selection) {
    processInput(
      AssistedInputKind.KeepSelectionAfterMove,
      InputModifier.None,
      location(effects.selection),
    );
  }
  scheduleBotAfterMove();
  updateUndoButtonBasedOnGameState();
  syncInviteBotIntoLocalGameButton();
  if (move.source !== "remote") triggerMoveHistoryPopupReload();
}

export function didClickAutomoveButton() {
  if (localMoves.acceptsPlayerInput()) automove(true);
}

function hasBothEthOrSolAddresses(): boolean {
  const playerSide =
    Board.playerSideMetadata.ethAddress ?? Board.playerSideMetadata.solAddress;
  const opponentSide =
    Board.opponentSideMetadata.ethAddress ??
    Board.opponentSideMetadata.solAddress;
  return (
    playerSide !== undefined &&
    opponentSide !== undefined &&
    playerSide !== opponentSide
  );
}

function verifyMovesIfNeeded(
  matchId: string,
  flatMovesString: unknown,
  color: string,
) {
  if (remoteMoveSync.verifyHistory(game, matchId, flatMovesString, color)) {
    showVerifiedMoveHistory();
  }
}

function finishOnlineMatch(isWin: boolean) {
  if (session.mode !== "onlinePlayer") return;

  void connection.finishMatch().catch(() => {});

  if (!connection.isAutomatch()) return;

  const isEventGame =
    connection.isCurrentInviteEventOwned() ||
    !!connection.getCurrentInviteEventId();
  if (isEventGame || !hasBothEthOrSolAddresses()) return;

  const playerSide = Board.playerSideMetadata.uid;
  const opponentSide = Board.opponentSideMetadata.uid;
  const victoryUid = isWin ? playerSide : opponentSide;
  const defeatUid = isWin ? opponentSide : playerSide;

  if (victoryUid && defeatUid) {
    recalculateRatingsLocallyForUids(victoryUid, defeatUid);
    Board.recalculateDisplayNames();
  }
}

export function didReceiveInitialWagers() {
  session.initialWagersMatchId = connection.getActiveMatchId();
  markKnownWagerInitialStateReceived();
}

function markKnownWagerInitialStateReceived() {
  if (
    session.wagerMatchId !== null &&
    session.initialWagersMatchId === session.wagerMatchId
  ) {
    Board.markWagerInitialStateReceived();
  }
}

function resetWagerStateForMatch(matchId: string | null) {
  if (session.wagerMatchId === matchId) {
    return;
  }
  session.wagerMatchId = matchId;
  session.wagerOutcomeAnimationAllowed = false;
  if (shouldPreserveHistoricalViewForCurrentInvite()) return;
  setCurrentWagerMatch(matchId);
  Board.clearWagerPilesForNewMatch();
}

function preloadRematchScoresAfterGameLoaded() {
  session.cancelRematchScoresPreload?.();
  const sessionGuard = getSessionGuard();
  session.cancelRematchScoresPreload = onMainGameLoaded(() => {
    if (sessionGuard()) void preloadRematchSeriesScores();
  });
}

function wagerStake(count?: number, total?: number) {
  const stake = Math.round(Number(count));
  if (Number.isFinite(stake) && stake > 0) return stake;
  return total && Number.isFinite(total)
    ? Math.max(0, Math.round(total / 2))
    : 0;
}

function wagerPayout(state: MatchWagerState) {
  const { resolved, agreed } = state;
  if (!resolved) return null;
  const material = resolved.material || agreed?.material;
  const countPerSide = wagerStake(
    resolved.count,
    resolved.total ?? agreed?.total,
  );
  if (!material || !countPerSide) return null;
  return {
    matchId: rematchViewing.getSelection()?.matchId ?? session.wagerMatchId,
    winnerIsOpponent: resolved.winnerId === Board.opponentSideMetadata.uid,
    material,
    countPerSide,
  };
}

function shouldDeferWagerStateForUninstalledMatch(): boolean {
  const activeMatchId = connection.getActiveMatchId();
  return (
    session.boardViewMode === "activeLive" &&
    activeMatchId !== null &&
    session.wagerMatchId !== activeMatchId
  );
}

function updateWagerDisplayForMoveNavigation(index: number, total: number) {
  if (shouldDeferWagerStateForUninstalledMatch()) return;
  const state = getWagerState();
  const payout = state && !state.blocked && wagerPayout(state);
  if (!payout) return;
  if (index === total - 1) return Board.showResolvedWager(payout, true);
  Board.suppressWagerPileTransition();
  const pile = { material: payout.material, count: payout.countPerSide };
  Board.setWagerPiles({ player: pile, opponent: pile });
}

function applyWagerState() {
  if (session.flashbackMode && typeof getMoveHistorySelection() === "number")
    return;
  if (session.boardViewMode === "waitingLive")
    return Board.clearWagerPilesForNewMatch();
  if (shouldDeferWagerStateForUninstalledMatch()) return;

  const state = getWagerState();
  if (!state || state.blocked) return Board.clearWagerPiles();
  const live = session.boardViewMode === "activeLive";
  const payout = wagerPayout(state);
  if (payout) {
    if (
      live &&
      !session.isGameOver &&
      !session.isReconnect &&
      !session.isWatchOnly
    )
      return;
    const animate =
      live &&
      session.isGameOver &&
      session.wagerOutcomeAnimationAllowed &&
      !session.isWatchOnly;
    if (!animate && Board.isWagerWinAnimationPendingOrActive(payout)) return;
    if (animate) session.wagerOutcomeAnimationAllowed = false;
    return Board.showResolvedWager(payout, animate);
  }

  const { agreed, proposals } = state;
  if (agreed?.material) {
    const count = wagerStake(agreed.count, agreed.total);
    if (count) {
      const pile = { material: agreed.material, count };
      return Board.setWagerPiles({ player: pile, opponent: pile });
    }
  }
  if (!live || !proposals) return Board.clearWagerPiles();
  const player = proposals[Board.playerSideMetadata.uid];
  const opponent = proposals[Board.opponentSideMetadata.uid];
  if (!player && !opponent) return Board.clearWagerPiles();
  Board.setWagerPiles({
    player: player ? { ...player, pending: true } : null,
    opponent: opponent ? { ...opponent, pending: true } : null,
  });
}

function getMoveTargetOrReconnect(): { matchId: string | null } | null {
  if (!session.isOnlineGame) {
    session.resetReconnectRequest();
    return { matchId: null };
  }
  const activeMatchId = connection.getActiveMatchId();
  if (activeMatchId) {
    session.resetReconnectRequest();
    if (!connection.canSendMove(activeMatchId)) {
      boardInput.clearBoardViewInputs();
      return null;
    }
    return { matchId: activeMatchId };
  }
  const routeState = getCurrentRouteState();
  if (
    routeState.mode === "invite" &&
    routeState.inviteId &&
    !sessionAuth.isStoppedForLogout &&
    !isTransitionInProgress() &&
    session.beginReconnect(routeState.inviteId, Date.now())
  ) {
    void transition(routeState, {
      force: true,
      skipNavigation: true,
      skipAutojoin: true,
    });
  }
  return null;
}

function handleStaleOnlineLocalOutput(expectedMatchId: string | null): boolean {
  if (!session.isOnlineGame || !expectedMatchId) {
    return false;
  }
  const activeMatchId = connection.getActiveMatchId();
  if (
    activeMatchId === expectedMatchId &&
    connection.canSendMove(expectedMatchId)
  ) {
    return false;
  }
  if (import.meta.env.DEV) {
    console.log("stale-online-local-output", {
      expectedMatchId,
      activeMatchId,
      hasActiveMatch: !!activeMatchId,
    });
  }
  boardInput.clearBoardViewInputs();
  if (!activeMatchId) {
    getMoveTargetOrReconnect();
  }
  return true;
}

function processInput(
  assistedInputKind: AssistedInputKind,
  inputModifier: InputModifier,
  inputLocation?: Location,
  isOutsideBoardInput: boolean = false,
) {
  if (!localMoves.acceptsPlayerInput()) return;

  const target = getMoveTargetOrReconnect();
  if (!target) {
    return;
  }

  if (isOutsideBoardInput && session.currentInputs.length > 0) {
    session.currentInputs = [];
    Board.removeHighlights();
    return;
  }

  if (inputLocation) {
    session.currentInputs = [...session.currentInputs, inputLocation];
  }

  const gameInput: MonsRules.Input[] = session.currentInputs.map((input) => ({
    kind: "position",
    position: position(input),
  }));
  if (inputModifier !== InputModifier.None) {
    let modifier: MonsRules.Modifier;
    switch (inputModifier) {
      case InputModifier.Bomb:
        modifier = MonsRules.Modifier.SelectBomb;
        break;
      case InputModifier.Potion:
        modifier = MonsRules.Modifier.SelectPotion;
        break;
      case InputModifier.Cancel:
        session.currentInputs = [];
        return;
    }
    gameInput.push({ kind: "modifier", modifier });
  }
  const result = localMoves.play(gameInput, "manual", target.matchId);
  if (
    result.kind === "invalid" ||
    result.kind === "awaiting-input" ||
    result.kind === "awaiting-start"
  )
    showInputPreview(result, assistedInputKind, inputLocation);
}

function updateLocation(location: Location, inFlashbackMode: boolean = false) {
  if (session.boardViewMode === "historicalView" && !inFlashbackMode) {
    if (boardViewDebugLogsEnabled) {
      console.warn(
        "[board-view] blocked live location repaint during historicalView",
      );
    }
    return;
  }
  if (session.flashbackMode && !inFlashbackMode) {
    return;
  }
  if (session.boardViewMode === "waitingLive" && !inFlashbackMode) {
    return;
  }

  const displayGame = session.flashbackMode ? flashbackStateGame : game;

  Board.removeItem(location);
  const item = displayGame.itemAt(position(location));
  if (item !== undefined) {
    Board.putItem(item, location);
  } else {
    Board.setupSquare(displayGame.squareAt(position(location)), location);
  }
}

function position(locationModel: Location): MonsRules.Position {
  return { row: locationModel.i, column: locationModel.j };
}

function location(positionModel: MonsRules.Position): Location {
  return new Location(positionModel.row, positionModel.column);
}

function isObservedMatchOpponentSide(match: Match, uid: string): boolean {
  return session.isWatchOnly
    ? match.color === MonsRules.Color.Black
    : uid !== connection.getSameProfilePlayerUid();
}

function prepareInitialGameHydration(
  match: Match,
  matchId: string,
): InitialGameHydration | null {
  if (session.isReconnect || session.isWatchOnly) {
    const pair = connection.getCachedHistoricalMatchPair(matchId);
    if (!pair) {
      return null;
    }
    const trustedGame = getTrustedGameFromMatchPair(pair);
    return trustedGame ? { kind: "trusted", trustedGame, pair } : null;
  }

  const provisionalGame = gameModelFromFen(match.fen);
  return provisionalGame
    ? { kind: "provisional", gameModel: provisionalGame }
    : null;
}

function setupWatchOnlyPlayersFromMatchPair(pair: HistoricalMatchPair): void {
  const players = [
    { uid: pair.hostPlayerId, match: pair.hostMatch },
    { uid: pair.guestPlayerId, match: pair.guestMatch },
  ];
  for (const player of players) {
    if (!player.uid || !player.match) {
      continue;
    }
    const isOpponentSide = player.match.color === "black";
    Board.setupPlayerId(player.uid, isOpponentSide);
    Board.updateEmojiAndAuraIfNeeded(
      player.match.emojiId,
      player.match.aura,
      isOpponentSide,
    );
  }
}

function didConnectTo(
  match: Match,
  matchPlayerUid: string,
  matchId: string,
  hydration: InitialGameHydration,
): void {
  ensureBoardViewInvariants("didConnectTo:before");
  installInitialGameHydration(matchId, hydration);
  const trustedPair = hydration.kind === "trusted" ? hydration.pair : null;
  if (trustedPair) {
    matchTimers.seed(matchId, [trustedPair.hostMatch, trustedPair.guestMatch]);
  }
  const shouldRenderLiveBoard = !shouldPreserveHistoricalViewForCurrentInvite();
  const incomingIsOpponentSide = isObservedMatchOpponentSide(
    match,
    matchPlayerUid,
  );
  session.transition({
    mode: session.isWatchOnly ? "spectator" : "onlinePlayer",
    boardViewMode: shouldRenderLiveBoard ? "activeLive" : "historicalView",
  });
  if (shouldRenderLiveBoard) {
    rematchViewing.clearSelection();
    nextBoardRenderSession();
  }
  resetWagerStateForMatch(matchId);
  session.botScoreReactionPlayedTurns.clear();
  resetLocalRematchSeriesState();
  session.currentInputs = [];
  if (shouldRenderLiveBoard) {
    applyBoardUiForCurrentView();
    Board.resetForNewGame();
  } else {
    connection.setWagerViewMatchId(rematchViewing.getSelection()!.matchId);
  }

  if (session.isWatchOnly) {
    playerSideColor = MonsRules.Color.White;
  } else {
    playerSideColor = incomingIsOpponentSide
      ? match.color === "white"
        ? MonsRules.Color.Black
        : MonsRules.Color.White
      : match.color;
    if (shouldRenderLiveBoard) {
      Board.setupPlayerId(matchPlayerUid, incomingIsOpponentSide);
    }
  }

  if (shouldRenderLiveBoard) {
    if (session.isWatchOnly && trustedPair) {
      setupWatchOnlyPlayersFromMatchPair(trustedPair);
    } else {
      Board.updateEmojiAndAuraIfNeeded(
        match.emojiId,
        match.aura,
        incomingIsOpponentSide,
      );
    }
    applyWagerState();
    markKnownWagerInitialStateReceived();
  }

  if (session.isGameOver) {
    disableAndHideUndoResignAndTimerControls();
    Board.hideTimerCountdownDigits();
  }

  verifyMovesIfNeeded(matchId, match.flatMovesString, match.color);

  if (shouldRenderLiveBoard) {
    Board.setBoardFlipped(activeBoardShouldBeFlipped());
    const selected = getMoveHistorySelection();
    if (session.flashbackMode && typeof selected === "number") {
      didSelectVerboseTrackingEntity(selected);
    } else {
      if (selected !== null) setMoveHistorySelection("latest");
      session.flashbackMode = false;
      setNewBoard(false);
    }
    updateUndoButtonBasedOnGameState();
  }
  if (!trustedPair && match.status === "surrendered") {
    handleResignStatus(true, match.color, shouldRenderLiveBoard);
  } else if (shouldRenderLiveBoard) {
    liveView.syncLiveControls({ type: "connect", matchId });
  }

  matchTimers.update(true, match, matchId);
  ensureBoardViewInvariants("didConnectTo:after");
  preloadRematchScoresAfterGameLoaded();
  triggerMoveHistoryPopupReload();
}

function updateBoardMoveStatuses(
  gameModel: MonsRules.Game = game,
  inFlashbackMode: boolean = session.flashbackMode,
) {
  if (shouldHideBoardMoveStatuses(gameModel, inFlashbackMode)) {
    Board.hideAllMoveStatuses();
    return;
  }
  const inactiveColor =
    gameModel.activeColor === MonsRules.Color.White
      ? MonsRules.Color.Black
      : MonsRules.Color.White;
  Board.updateMoveStatuses(
    gameModel.activeColor,
    gameModel.availableMoveCounts(),
    gameModel.potions[inactiveColor],
  );
}

function setNewBoard(inFlashbackMode: boolean) {
  if (session.boardViewMode === "historicalView" && !inFlashbackMode) {
    if (boardViewDebugLogsEnabled) {
      console.warn(
        "[board-view] blocked live board repaint during historicalView",
      );
    }
    return;
  }
  if (session.flashbackMode && !inFlashbackMode) {
    return;
  }
  if (session.boardViewMode === "waitingLive" && !inFlashbackMode) {
    return;
  }

  const displayGame = session.flashbackMode ? flashbackStateGame : game;
  refreshDisplayedBoardSquareTypes(inFlashbackMode);
  const showTerminalIndicators = shouldShowTerminalIndicators(
    inFlashbackMode,
    displayGame,
  );
  const displayResignedColor = showTerminalIndicators
    ? getDisplayResignedColor(inFlashbackMode)
    : undefined;
  const displayWinnerByTimerColor = showTerminalIndicators
    ? getDisplayWinnerByTimerColor(inFlashbackMode)
    : undefined;
  Board.updateScore(
    displayGame.scores[MonsRules.Color.White],
    displayGame.scores[MonsRules.Color.Black],
    displayGame.winner,
    displayResignedColor,
    displayWinnerByTimerColor,
  );
  if (
    !inFlashbackMode &&
    hasTerminalResultForDisplayedGame(displayGame, inFlashbackMode)
  ) {
    disableAndHideUndoResignAndTimerControls();
    showRematchInterface();
  }
  updateBoardMoveStatuses(displayGame, inFlashbackMode);
  const locationsWithContent = displayGame.contentPositions().map(location);
  Board.removeItemsNotPresentIn(locationsWithContent);
  locationsWithContent.forEach((loc) => {
    const location = new Location(loc.i, loc.j);
    updateLocation(location, inFlashbackMode);
  });
}

export function didClickInviteActionButtonBeforeThereIsInviteReady() {
  if (!isCreateInviteRoute()) return;
  setHomeVisible(true);
  setIslandButtonDimmed(true);

  setBrushAndNavigationButtonDimmed(true);
  setAutomatchVisible(false);
  setBotGameOptionVisible(false);
  hideNotificationBanner();
  setNavigationListButtonVisible(false);
  setAutomoveActionVisible(false);
  showMoveHistoryButton(false);
  Board.hideBoardPlayersInfo();
  Board.removeHighlights();
  Board.hideAllMoveStatuses();
  session.isWaitingForInviteToGetAccepted = true;
  Board.runMonsBoardAsDisplayWaitingAnimation();
}

function showPuzzleInstructions() {
  const text = session.selectedProblem!.description;
  Board.showInstructionsText(text);
}

export function cleanupCurrentInputs() {
  session.currentInputs = [];
}

function showNextProblem(problem: Problem) {
  didSelectPuzzle(problem);
}

export function didRecoverInviteReactions(
  reactions: Record<string, InviteReaction> | null | undefined,
) {
  if (!reactions) {
    return;
  }
  Object.values(reactions).forEach((reaction) => {
    if (!reaction || typeof reaction.uuid !== "string") {
      return;
    }
    session.processedVoiceReactions.add(reaction.uuid);
  });
}

export function didReceiveInviteReactionUpdate(
  reaction: InviteReaction,
  senderUid: string,
) {
  if (
    !reaction ||
    typeof reaction.uuid !== "string" ||
    typeof reaction.matchId !== "string"
  ) {
    return;
  }
  if (session.isWatchOnly) {
    const activeMatchId = connection.getActiveMatchId();
    if (!activeMatchId || reaction.matchId !== activeMatchId) {
      return;
    }
  }
  if (!connection.matchBelongsToCurrentInvite(reaction.matchId)) {
    return;
  }
  if (session.processedVoiceReactions.has(reaction.uuid)) {
    return;
  }
  session.processedVoiceReactions.add(reaction.uuid);
  if (
    (!session.didConnect && !session.isWaitingForRematchResponse) ||
    !session.isOnlineGame
  ) {
    return;
  }
  if (!session.isWatchOnly) {
    const myUid = connection.getSameProfilePlayerUid();
    if (myUid && senderUid === myUid) {
      return;
    }
  }
  const currentTime = Date.now();
  const watchOnlyAllowed = session.isWatchOnly
    ? remoteMoveSync.hasInitializedBothSides()
    : false;
  const regularAllowed = session.isWatchOnly
    ? false
    : currentTime - session.lastReactionTime > 5000;
  if (!watchOnlyAllowed && !regularAllowed) {
    return;
  }
  let showReactionAtOpponentSide = true;
  if (session.isWatchOnly) {
    if (senderUid === Board.opponentSideMetadata.uid) {
      showReactionAtOpponentSide = true;
    } else if (senderUid === Board.playerSideMetadata.uid) {
      showReactionAtOpponentSide = false;
    } else {
      const senderColor = connection.getPlayerColorForMatch(
        reaction.matchId,
        senderUid,
      );
      if (!senderColor) {
        return;
      }
      showReactionAtOpponentSide = senderColor === "black";
    }
  }
  playIncomingInviteReaction(reaction, showReactionAtOpponentSide);
  session.lastReactionTime = currentTime;
}

export function enterWatchOnlyMode(reuseInitialIdentity = false) {
  batchGameControlsUpdates(() => {
    session.transition({ mode: "spectator" });
    setWatchOnlyVisible(true);
  });
  void refreshSpectatorMining(
    {
      storage,
      sessionAuth,
      getSessionGuard,
      getPendingMine: rocksMiningService.getPendingMine,
      wasInitialIdentityConsumed,
      peekInitialIdentity,
      connection,
      syncOwnProfileMiningState,
    },
    reuseInitialIdentity,
  ).catch(() => {});
}

bindGameInputRuntime({
  get isOnlineGame() {
    return session.isOnlineGame;
  },
  get isWatchOnly() {
    return session.isWatchOnly;
  },
  get isGameWithBot() {
    return session.isGameWithBot;
  },
  get isWaitingForRematchResponse() {
    return session.isWaitingForRematchResponse;
  },
  didClickSquare,
  didClickOutsideBoard,
  didSelectInputModifier,
  canChangeEmoji,
  sendPlayerEmojiUpdate,
  getDisplayedMatchPresentation,
  showItemsAfterChangingAssetsStyle,
  cleanupCurrentInputs,
  didClickInviteBotIntoLocalGameButton,
  restoreBoardVariantAfterWaitingAnimation,
  showNextWaitingAnimationBoardVariant,
});
