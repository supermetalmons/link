import { createBoardPosition } from "./boardPosition";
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
import { createMatchAppearance, playersForBoard } from "./matchAppearance";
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
import type { GameSessionState } from "./gameSessionState";
import { createAutomatchFlow } from "./automatchFlow";
import { createAutomoveWorkerClient } from "./automoveWorkerClient";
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
import { createBoardRenderer } from "./board";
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
import type { GameClients } from "./gameConnectionPort";
import {
  hideTimerButtons,
  showTimerButtonProgressing,
  enableTimerVictoryClaim,
  PrimaryActionType,
  type PrimaryAction,
  closeNavigationAndAppearancePopupIfAny,
} from "../ui/controls/bottomControlsPort";
import {
  triggerMoveHistoryPopupReload,
  triggerRematchSeriesReload,
} from "../ui/controls/moveHistoryPopupStore";
import {
  Match,
  MatchWagerState,
  HistoricalMatchPair,
  InviteReaction,
} from "../connection/connectionModels";
import { getNextProblem, Problem } from "../content/problems";
import { storage } from "../utils/storage";
import { hideNotificationBanner } from "../ui/identity/profileUiPort";
import { showVideoReaction } from "../ui/controls/boardReactionPort";
import {
  getWagerStateForMatch,
  setCurrentWagerMatch,
  subscribeToWagerState,
} from "./wagerState";
import {
  isTransitionInProgress,
  transition,
  transitionToHome,
} from "../session/sessionTransitionPort";
import {
  getCurrentSessionId,
  getSessionGuard as captureMatchGuard,
} from "./matchSession";
import {
  batchGameControlsUpdates,
  publishSessionControls,
} from "./gameControlsStore";
import { createRematchViewing } from "./rematchViewing";
import { refreshSpectatorMining } from "../island/miningHydration";
import { inventory } from "../services/availableMaterials";
import { sessionAuth } from "../session/sessionAuth";
import {
  peekInitialIdentity,
  wasInitialIdentityConsumed,
} from "../services/initialIdentityBootstrap";
import { getCurrentRouteState } from "../navigation/routeState";
import {
  buildGameSeedForStoredVariant,
  buildRandomGameSeed,
  gameModelFromFen,
  legacyDefaultGameVariant,
  StoredGameVariant,
} from "./gameVariants";
import { buildInitialRouteGameSeed } from "./gameSeedSelection";
import {
  resetDisplayedBoardSquareTypes,
  updateDisplayedBoardSquareTypes,
} from "./displayedBoard";
import {
  getNextBotAutomoveMode,
  normalizeBotAutomoveMode,
  type BotAutomoveMode,
} from "./botAutomoveMode";
import { createManagedGameTimeouts } from "./managedGameTimeouts";
import {
  buildArchivedRound,
  countRecordedMovesInHistoricalPair,
  getHistoricalResignedColor as resolveHistoricalResignedColor,
  getHistoricalWinnerByTimerColor as resolveHistoricalTimerWinnerColor,
} from "./historicalMatchModels";

type PendingAutomove = {
  playerRequested: boolean;
  handoffToBot?: () => void;
};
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

export function createGameSessionController(
  session: GameSessionState,
  clients: GameClients,
) {
  const { matchClient, inviteClient, wagerClient, automatchClient } = clients;
  const sessionId = getCurrentSessionId();
  const matchesRoute = captureMatchGuard();
  const isActive = () => !session.disposed && matchesRoute();
  const getSessionGuard = () => isActive;
  const gameTimeouts = createManagedGameTimeouts();
  const { setManagedGameTimeout, clearManagedGameTimeout } = gameTimeouts;
  const automoveWorker = createAutomoveWorkerClient();
  const isCreateInviteRoute = () =>
    session.activeRouteState.mode === "home" ||
    session.activeRouteState.mode === "event";
  const isBotsRoute = () => session.activeRouteState.mode === "watch";
  type AutomovePreference = BotAutomoveMode;
  let botAutomoveMode: BotAutomoveMode = normalizeBotAutomoveMode(
    storage.getBotAutomoveMode("normal"),
  );
  const Board = createBoardRenderer(clients, session.activeRouteState.inviteId);
  const offMainThreadAutomoveRetryDelayMs = 15_000;
  let offMainThreadAutomoveDisabledUntilMs = 0;
  const pendingAutomoves = new WeakMap<MonsRules.Game, PendingAutomove>();
  const view = session.boardView;
  let game: MonsRules.Game;
  let botPlayerColor: MonsRules.Color;
  let playerSideColor: MonsRules.Color;

  const remoteMoveSync = createMatchReplay({
    getGame: () => game,
    connection: matchClient,
    session,
    getSessionGuard,
    onReplayOutput: (output) =>
      handleCommittedMove({ output, source: "remote" }),
  });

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
      activeMatchId: matchClient.getActiveMatchId(),
      fallbackMatchId: view.liveMatchId,
    }),
    matchBelongsToCurrentInvite: (matchId) =>
      matchClient.matchBelongsToCurrentInvite(matchId),
    now: () => Date.now(),
    monotonicNow: () => performance.now(),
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
    boardView: view,
    loadMatchPair: (matchId) => matchClient.loadHistoricalMatchPair(matchId),
    loadScores: (matchIds) => matchClient.loadHistoricalMatchScores(matchIds),
    onArchiveScoreChanged: triggerRematchSeriesReload,
    buildArchivedRound: (pair) =>
      buildArchivedRound(pair, matchClient.getHostColorForMatch(pair.matchId)),
    countRecordedMoves: countRecordedMovesInHistoricalPair,
    createSessionGuard: getSessionGuard,
    setTimeout: setManagedGameTimeout,
    clearTimeout: clearManagedGameTimeout,
    wait: gameTimeouts.wait,
  });

  const boardViewDebugLogsEnabled = import.meta.env.DEV;
  const isFirstLocalRematchSeriesMatchActive = () => {
    const descriptor = getLocalRematchSeriesDescriptor();
    return !descriptor || descriptor.activeMatchId === descriptor.inviteId;
  };

  const shouldShowInviteBotIntoLocalGameButton = () =>
    session.mode === "local" &&
    view.isLivePosition &&
    !session.isInviteBotIntoLocalGameUnavailable &&
    !session.isGameOver &&
    session.didStartLocalGame &&
    session.didMakeFirstLocalPlayerMoveOnLocalBoard &&
    isCreateInviteRoute() &&
    isFirstLocalRematchSeriesMatchActive() &&
    game.turnNumber <= 2;

  const shouldShowBotStrengthControlButton = () =>
    session.isGameWithBot && view.isLivePosition;

  const syncBotStrengthControlButton = () => {
    Board.setBotStrengthControlMode(botAutomoveMode);
    Board.setBotStrengthControlVisible(shouldShowBotStrengthControlButton());
  };

  const syncInviteBotIntoLocalGameButton = () => {
    Board.setInviteBotButtonVisible(shouldShowInviteBotIntoLocalGameButton());
    syncBotStrengthControlButton();
  };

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

  function shouldPreserveHistoricalViewForCurrentInvite(
    matchId: string,
  ): boolean {
    return (
      !!view.archive &&
      (!session.isWatchOnly ||
        matchId === view.liveMatchId ||
        view.rematchChoiceFor(matchId) === "archive") &&
      matchClient.matchBelongsToCurrentInvite(view.archive.matchId)
    );
  }

  function resetLocalRematchSeriesState() {
    rematchViewing.resetLocalSeries();
    Board.resetLocalHumanSeriesOpponentAvatar();
  }

  function getArchivePlayerUid() {
    if (session.mode === "onlinePlayer")
      return (
        matchClient.getSameProfilePlayerUid() ?? Board.playerSideMetadata.uid
      );
    return Board.playerSideMetadata.uid;
  }

  function getViewedMatchPlayerColor(
    matchId: string,
    pair: HistoricalMatchPair,
    uid: string,
  ): "white" | "black" | null {
    if (uid === pair.hostPlayerId && pair.hostMatch)
      return pair.hostMatch.color;
    if (uid === pair.guestPlayerId && pair.guestMatch)
      return pair.guestMatch.color;
    return matchClient.getPlayerColorForMatch(matchId, uid);
  }

  function getHistoricalResignedColor(
    matchId: string,
    pair: HistoricalMatchPair,
  ): MonsRules.Color | undefined {
    return resolveHistoricalResignedColor(
      pair,
      matchClient.getHostColorForMatch(matchId),
    );
  }

  function getHistoricalWinnerByTimerColor(
    matchId: string,
    pair: HistoricalMatchPair,
  ): MonsRules.Color | undefined {
    return resolveHistoricalTimerWinnerColor(
      pair,
      matchClient.getHostColorForMatch(matchId),
    );
  }

  const boardPosition = createBoardPosition({
    Board,
    session,
    getGame: () => game,
    updateSquareTypes: updateDisplayedBoardSquareTypes,
    location,
    archiveResult({ matchId, pair }) {
      const local = rematchViewing.getLocalSnapshot(matchId);
      return {
        resignedColor:
          local?.resignedColor ?? getHistoricalResignedColor(matchId, pair),
        winnerByTimerColor: getHistoricalWinnerByTimerColor(matchId, pair),
      };
    },
  });
  const { setNewBoard, updateBoardMoveStatuses } = boardPosition;

  async function preloadRematchSeriesScores() {
    if (!session.isOnlineGame) return;
    const descriptor = matchClient.getRematchSeriesDescriptor();
    if (!descriptor?.hasSeries) return;
    const targetMatchId = session.rematchTargetId(descriptor);
    const archives = descriptor.matches
      .filter(
        (match) => !match.isPendingResponse && match.matchId !== targetMatchId,
      )
      .map((match) => match.matchId);
    await rematchViewing.prefetchScores(
      targetMatchId,
      archives,
      triggerRematchSeriesReload,
    );
    return rematchViewing.scoreRetryDelay(archives);
  }

  function getVerboseTrackingEntities(): MoveHistoryEntry[] {
    const entities = view.historyGame(game).trackingEntries;
    if (entities.length === 0) {
      return [{ segments: [], hasTurnSeparator: false }];
    }
    return entities.map((entity) => {
      return tokensForSingleMoveEvents(entity.events, entity.color);
    });
  }

  function getFenForMoveHistoryIndex(index: number): string | null {
    const source = view.historyGame(game);
    const entities = source.trackingEntries;
    const latestIndex = Math.max(0, entities.length - 1);
    if (index === latestIndex) return source.toFen();
    return entities[index]?.fen ?? null;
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
    };
  }

  const common = {
    Board,
    session,
    connection: matchClient,
    matchTimers,
    rematchViewing,
    remoteMoveSync,
    batchGameControlsUpdates,
    triggerMoveHistoryPopupReload,
  };

  const model = createGameModelController(withGameState({ remoteMoveSync }));
  const { applyGameSeedToCurrentGame, installCurrentGameModel } = model;
  const appearance = createMatchAppearance(common);
  const { getDisplayedMatchPresentation } = appearance;
  const { didReceiveMatchPresentationUpdate } = appearance;
  const boardInput = createBoardInput(common);
  const { nextBoardRenderSession } = boardInput;
  const orientation = createBoardOrientation(
    withGameState({
      ...common,
      getViewedMatchPlayerColor,
      isCreateInviteRoute,
      isTransitionInProgress,
    }),
  );
  const {
    activeBoardShouldBeFlipped,
    canHandleLiveBoardInput,
    clearHistoryFlip,
    ensureLocalRematchSeriesInitialized,
    getLocalRematchSeriesDescriptor,
  } = orientation;
  const { canHandleUndo, getRematchSeriesNavigatorItems } = orientation;

  const rematchControls = createOnlineRematchControls({
    ...common,
    restoreLiveBoardView: () => liveView.restoreLiveBoardView(),
  });
  const { didReceiveRematchesSeriesEndIndicator, didClickEndMatchButton } =
    rematchControls;
  const viewControls = createBoardViewControls({
    ...common,
    syncInviteBotIntoLocalGameButton,
    hideTimerButtons,
  });
  const { applyBoardUiForCurrentView } = viewControls;
  const viewing = {
    ...common,
    ...boardInput,
    ...orientation,
    ...appearance,
    ...viewControls,
    boardViewDebugLogsEnabled,
    bindDisplayedMatch,
    setNewBoard,
    markKnownWagerInitialStateReceived,
    applyWagerState,
    syncInviteBotIntoLocalGameButton,
    updateBoardMoveStatuses,
  };
  const liveView = createLiveBoardView(
    withGameState({
      ...viewing,
      isPlayerSideTurn,
    }),
  );
  const history = withGameState(viewing);
  const { didSelectRematchSeriesMatch } = createRematchNavigation(
    withGameState({
      ...viewing,
      ...liveView,
      ...createArchiveRefresh(history),
      getArchivePlayerUid,
    }),
  );
  const { didSelectVerboseTrackingEntity } = createHistorySelection(history);
  const {
    didDismissMoveHistoryPopup,
    didOpenMoveHistoryPopup,
    didToggleMoveHistoryBoardFlip,
  } = createMoveHistoryViewing(history);

  const matchStart = {
    ...common,
    ...model,
    ...liveView,
    ...orientation,
    buildGameSeedForStoredVariant,
    dismissNotificationBannerIfNeeded: hideNotificationBanner,
    loadCurrentGameFromFen,
    installLiveMatch,
    setNewBoard,
    syncInviteBotIntoLocalGameButton,
  };
  const localMatch = createLocalMatch(
    withGameState({
      ...matchStart,
      automove,
      buildRandomGameSeed,
    }),
  );
  const { didClickStartBotGameButton } = localMatch;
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
      markMainGameWaiting,
    }),
  );
  const {
    didDiscoverExistingRematchProposalWaitingForResponse,
    didJustCreateRematchProposalSuccessfully,
    didUpdateRematchSeriesMetadata,
    failedToCreateRematchProposal,
  } = onlineRematch;
  const puzzles = createPuzzleActions({
    ...matchStart,
    closeNavigationAndAppearancePopupIfAny,
    playUndoSound: () => playSounds([Sound.Undo]),
    showPuzzleInstructions,
  });
  const { resetToTheStartOfThePuzzle } = puzzles;
  const { didSelectPuzzle, playSameCompletedPuzzleAgain } = puzzles;

  const results = createMatchResults(
    withGameState({
      ...common,
      canHandleLiveBoardInput,
      clearBoardViewInputs: boardInput.clearBoardViewInputs,
      hideTimerButtons,
      getSessionGuard,
      playResultSound: (won: boolean) =>
        playSounds([won ? Sound.Victory : Sound.Defeat]),
      syncInviteBotIntoLocalGameButton,
      syncWagerOutcome: applyWagerState,
      updateBoardScore: boardPosition.updateBoardScore,
      updateBoardMoveStatuses,
      finishOnlineMatch,
    }),
  );
  const { handleResignStatus, handleVictoryByTimer } = results;
  const { didClickClaimVictoryByTimerButton } = results;
  const { didClickConfirmResignButton } = createResignAction(
    withGameState({
      connection: matchClient,
      session,
      canHandleLiveBoardInput,
      handleResignStatus,
    }),
  );
  const {
    prepareInitialGameHydration,
    installInitialGameHydration,
    showVerifiedMoveHistory,
  } = createMatchHydration(
    withGameState({
      ...common,
      getHistoricalResignedColor,
      installCurrentGameModel,
    }),
  );
  const matchEvents = {
    ...common,
    ...boardInput,
    finishOnlineMatch,
    handleResignStatus,
    applyWagerState,
  };
  const { didReceiveMatchUpdates } = createMatchUpdates(
    withGameState({
      ...matchEvents,
      didConnectTo,
      getSessionGuard,
      markMainGameContentReady,
      playConnectionSound: () => playSounds([Sound.DidConnect]),
      prepareInitialGameHydration,
    }),
  );
  const { setGameLoadStatus, didRecoverMyMatch } = createMatchRecovery(
    withGameState({
      ...matchEvents,
      activeBoardShouldBeFlipped,
      gameModelFromFen,
      hideTimerButtons,
      installCurrentGameModel,
      markKnownWagerInitialStateReceived,
      markMainGameError,
      preloadRematchScoresAfterGameLoaded,
      resetForOnlineRematch: onlineRematch.resetForOnlineRematch,
      installLiveMatch,
      shouldPreserveHistoricalViewForCurrentInvite,
      verifyMovesIfNeeded,
    }),
  );

  const lifecycle = createGameSessionLifecycle(session, {
    batch: batchGameControlsUpdates,
    controls: {
      getCurrentSessionId: () => sessionId,
      isAwaitingMatchResult: () => matchClient.isAwaitingMatchResult(),
      isSeriesEnded: () => !!matchClient.rematchSeriesEndIsIndicated(),
      updateGameControlsContext(context, facts) {
        const participant = context.isOnlineGame && !context.isWatchOnly;
        publishSessionControls(context, {
          ...facts,
          isPlayerSideTurn: !!game && isPlayerSideTurn(),
          canUndo: !!game && !session.disposed && canHandleUndo(),
          canEndMatch: participant && rematchControls.canEndOnlineMatch(),
          eventOwned:
            context.isOnlineGame &&
            context.isGameOver &&
            matchClient.isCurrentInviteEventOwned(),
          automovePending:
            !!game && !session.disposed && pendingAutomoves.has(game),
        });
      },
    },
    connection: clients.connection,
    inviteClient,
    wagerClient,
    board: Board,
    disposeResources() {
      automoveWorker.dispose();
      gameTimeouts.dispose();
      rematchViewing.reset();
    },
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
    loadSnapshot(fen) {
      if (!loadCurrentGameFromFen(fen)) return null;
      return { winner: game.winner };
    },
    initializeLocalSeries: ensureLocalRematchSeriesInitialized,
    renderPieces: boardPosition.renderPieces,
    updateSquareTypes: boardPosition.refreshSquareTypes,
    scheduleWatchAutomove,
    updateScoreAndMoves() {
      updateBoardMoveStatuses();
      boardPosition.updateBoardScore();
    },
    syncBotControls: syncInviteBotIntoLocalGameButton,
    markContentReady: (watch) =>
      markMainGameContentReady(
        !watch && !session.isGameOver && game.winner === undefined,
      ),
    resetBoardVariant: resetDisplayedBoardSquareTypes,
  });

  function rematchInLoopMode() {
    return batchGameControlsUpdates(() => {
      view.showLive();
      session.resetRound();
      applyGameSeedToCurrentGame(buildRandomGameSeed());
      Board.toggleBoardFlipped();
      playerSideColor =
        playerSideColor === MonsRules.Color.White
          ? MonsRules.Color.Black
          : MonsRules.Color.White;
      Board.resetForNewGame();
      Board.didToggleItemsStyleSet(false);
      Board.showRandomEmojisForLoopMode();
      setNewBoard();
      triggerMoveHistoryPopupReload();
      session.lastBotMoveTimestamp = 0;
      scheduleWatchAutomove();
    });
  }

  function showInviteWaiting(
    phase: "creatingInvite" | "automatch" | "ownInvite" | "joinable",
  ) {
    view.showWaiting();
    session.showInvitePhase(phase);
    if (
      phase === "creatingInvite" ||
      (phase === "automatch" && isCreateInviteRoute())
    ) {
      hideNotificationBanner();
      Board.hideBoardPlayersInfo();
      Board.removeHighlights();
      Board.hideAllMoveStatuses();
    }
    Board.runMonsBoardAsDisplayWaitingAnimation();
  }

  function didFindYourOwnInviteThatNobodyJoined(isAutomatch: boolean) {
    Board.setupPlayerId("", true);
    if (!isAutomatch) showInviteWaiting("ownInvite");
    else if (!isCreateInviteRoute()) showInviteWaiting("automatch");
    markMainGameWaiting();
  }

  function didClickInviteBotIntoLocalGameButton() {
    return batchGameControlsUpdates(() => {
      if (!shouldShowInviteBotIntoLocalGameButton()) return;
      const shouldSendInviteYoReaction =
        game.activeColor === MonsRules.Color.White && game.turnNumber === 1;
      session.botScoreReactionPlayedTurns.clear();
      session.inviteBot();
      botPlayerColor = MonsRules.Color.Black;
      playerSideColor = MonsRules.Color.White;
      const boardWasFlippedBeforeTransition = Board.isFlipped;
      const didClearMoveHistoryFlipOverride = clearHistoryFlip();
      Board.setBoardFlipped(activeBoardShouldBeFlipped());
      Board.showOpponentAsBotPlayer();
      if (Board.isFlipped !== boardWasFlippedBeforeTransition) {
        setNewBoard();
      }
      if (didClearMoveHistoryFlipOverride) {
        triggerMoveHistoryPopupReload();
      }
      session.refreshControls();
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

  function didClickBotStrengthControlButton() {
    botAutomoveMode = getNextBotAutomoveMode(botAutomoveMode);
    storage.setBotAutomoveMode(botAutomoveMode);
    syncBotStrengthControlButton();
  }

  function setInviteJoinable(joinable: boolean) {
    if (!joinable) return session.showInvitePhase("invite");
    showInviteWaiting("joinable");
    markMainGameWaiting();
  }

  const {
    start: didClickAutomatchButton,
    cancel: didClickCancelAutomatchButton,
    dismiss: dismissPendingAutomatchTransition,
  } = createAutomatchFlow(session, {
    automatchClient,
    inviteClient,
    getSessionGuard,
    currentRoute: getCurrentRouteState,
    transition,
    transitionToHome,
    batch: batchGameControlsUpdates,
    showWaiting: () => showInviteWaiting("automatch"),
    clearWaiting() {
      view.showLive();
      session.showInvitePhase(isCreateInviteRoute() ? "lobby" : "invite");
    },
  });

  function showItemsAfterChangingAssetsStyle() {
    boardPosition.renderPieces();
    if (!view.isLivePosition) return;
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
        const response = await automoveWorker.requestSmartAutomoveFromWorker(
          fen,
          preference,
        );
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
            errorMessage:
              error instanceof Error ? error.message : String(error),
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
    if (!target) return;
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
    session.refreshControls();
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
        };
        const delay = isBotTurn
          ? session.lastBotMoveTimestamp +
            minimumIntervalBetweenBotMovesMs -
            Date.now()
          : 0;
        if (delay > 0)
          setManagedGameTimeout(playSuggestion, delay, sessionGuard);
        else playSuggestion();
      })
      .finally(() => {
        pendingAutomoves.delete(gameBeforeAutomove);
        if (sessionGuard()) session.refreshControls();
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

  function didClickPrimaryActionButton(action: PrimaryAction): boolean {
    switch (action) {
      case PrimaryActionType.JoinGame:
        session.showInvitePhase("joining");
        clients.connection.setupConnection(true);
        return true;
      case PrimaryActionType.Rematch:
        return didConfirmRematchProposal();
      default:
        return false;
    }
  }

  function didClickStartTimerButton(): boolean {
    const canStart = () =>
      session.mode === "onlinePlayer" &&
      session.didConnect &&
      !session.isGameOver &&
      !isPlayerSideTurn() &&
      !matchClient.isAwaitingMatchResult();
    if (!canHandleLiveBoardInput() || !canStart()) return false;
    const matchId = matchClient.getActiveMatchId();
    if (!matchId) return false;
    const target = game;
    const turn = game.turnNumber;
    const color = playerSideColor;
    const sessionGuard = getSessionGuard();
    const isCurrent = () =>
      sessionGuard() &&
      game.turnNumber === turn &&
      playerSideColor === color &&
      matchClient.getActiveMatchId() === matchId &&
      canStart();
    const recover = matchTimers.captureCommandRecovery(matchId);
    const onFailure = () => {
      if (game === target && isCurrent()) recover();
    };
    void matchClient.startTimer().then((result) => {
      if (!result.ok || result.timer.turnNumber !== turn) return onFailure();
      if (isCurrent())
        matchTimers.acceptStart(matchId, color, result.timer, result.duration);
    }, onFailure);
    return true;
  }

  function didClickUndoButton() {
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

  function canChangeEmoji(opponents: boolean): boolean {
    if ((storage.getLoginId("") && !opponents) || isBotsRoute()) {
      return false;
    }
    if (session.isOnlineGame || session.isGameWithBot) {
      return opponents ? false : !session.isWatchOnly;
    } else {
      return true;
    }
  }

  function sendPlayerEmojiUpdate(newId: number, aura?: Aura) {
    const auraToSend = aura ?? storage.getPlayerEmojiAura("none");
    matchClient.updateEmoji(newId, false, auraToSend);
  }

  function isPlayerSideTurn(): boolean {
    return game.activeColor === playerSideColor;
  }

  function didSelectInputModifier(inputModifier: InputModifier) {
    processInput(AssistedInputKind.None, inputModifier);
  }

  function didClickSquare(location: Location) {
    if (session.puzzleMode) {
      Board.fastForwardInstructionsIfNeeded();
    }
    processInput(AssistedInputKind.None, InputModifier.None, location);
  }

  function didClickOutsideBoard() {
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
    boardPosition.updateBoardScore();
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

  function finishGame(winner: MonsRules.Color) {
    finishOnlineMatch();
    matchTimers.clearCooldown();
    session.finishRound({ reason: "score", winner }, !session.isWatchOnly);
    Board.hideTimerCountdownDigits();
    applyWagerState();
    if (session.puzzleMode) {
      Board.flashPuzzleSuccess();
      if (session.selectedProblem)
        clients.tutorial.markProblemCompleted(session.selectedProblem.id);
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
  }

  function handleCommittedMove(move: CommittedMove) {
    lifecycle.prepareCompletedMove();
    const effects = planMoveEffects(move, {
      isLivePosition: view.isLivePosition,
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
      const wasScrubbing = view.isScrubbing;
      view.reconcileLiveHistory(game);
      if (view.isLivePosition) setNewBoard();
      if (wasScrubbing && !view.isScrubbing) applyWagerState();
      playSounds([Sound.Undo]);
      Board.removeHighlights();
      Board.hideItemSelectionOrConfirmationOverlay();
      session.refreshControls();
      syncInviteBotIntoLocalGameButton();
      if (move.source !== "remote") triggerMoveHistoryPopupReload();
      return;
    }

    if (effects.nextTurn) {
      liveView.syncLiveControls({ type: "turn" });
      Board.hideTimerCountdownDigits();
    }
    if (effects.winner !== undefined) finishGame(effects.winner);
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
    boardPosition.paintLiveChanges(effects.squares);
    if (view.isLivePosition) {
      updateBoardMoveStatuses();
      for (const trace of effects.traces)
        Board.drawTrace(new Trace(location(trace.from), location(trace.to)));
    }
    playSounds(effects.sounds.map((sound) => Sound[sound]));
    if (
      view.isLivePosition &&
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
    session.refreshControls();
    syncInviteBotIntoLocalGameButton();
    if (move.source !== "remote") triggerMoveHistoryPopupReload();
  }

  function didClickAutomoveButton() {
    if (localMoves.acceptsPlayerInput()) automove(true);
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

  function finishOnlineMatch() {
    if (session.mode === "onlinePlayer")
      void matchClient.finishMatch().catch(() => {});
  }

  function didReceiveInitialWagers() {
    session.initialWagersMatchId = matchClient.getActiveMatchId();
    markKnownWagerInitialStateReceived();
  }

  function markKnownWagerInitialStateReceived() {
    if (
      view.liveMatchId !== null &&
      session.initialWagersMatchId === view.liveMatchId
    ) {
      Board.markWagerInitialStateReceived();
    }
  }

  function bindDisplayedMatch(playerUid?: string) {
    if (session.isOnlineGame) {
      const players = view.archive
        ? playersForBoard(
            view.archive.pair,
            Board.isFlipped ? "black" : "white",
            playerUid,
          )
        : view.livePlayers;
      if (players) {
        if (Board.playerSideMetadata.uid !== players.player)
          Board.setupPlayerId(players.player, false);
        if (Board.opponentSideMetadata.uid !== players.opponent)
          Board.setupPlayerId(players.opponent, true);
      }
    }
    wagerClient.setWagerViewMatchId(view.displayedMatchId);
  }

  function installLiveMatch(
    matchId: string,
    pair: HistoricalMatchPair | null = null,
  ) {
    const players = pair && playersForBoard(pair, playerSideColor);
    if (view.installLiveMatch(matchId, players)) {
      session.consumeWagerAnimation();
      if (!view.archive) Board.clearWagerPilesForNewMatch();
    }
    if (!view.archive && !session.isWatchOnly) {
      const actorUid = matchClient.getSameProfilePlayerUid();
      if (actorUid && actorUid !== Board.playerSideMetadata.uid)
        Board.setupPlayerId(actorUid, false);
    }
    wagerClient.setWagerViewMatchId(view.displayedMatchId);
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
      matchId: view.displayedMatchId,
      winnerIsOpponent: resolved.winnerId === Board.opponentSideMetadata.uid,
      material,
      countPerSide,
    };
  }

  function applyWagerState(reason?: "history") {
    if (view.mode === "waitingLive") return Board.clearWagerPilesForNewMatch();

    const state = getWagerStateForMatch(view.displayedMatchId);
    if (!state || state.blocked) return Board.clearWagerPiles();
    const live = view.isLiveRound;
    const payout = wagerPayout(state);
    if (
      payout &&
      !view.isScrubbing &&
      (view.archive || view.retainedLiveResult || session.isGameOver)
    ) {
      const animate = live
        ? session.wagerOutcomeAnimationAllowed && !session.isWatchOnly
        : reason === "history";
      if (!animate && Board.isWagerWinAnimationPendingOrActive(payout)) return;
      if (animate && live) session.consumeWagerAnimation();
      return Board.showResolvedWager(payout, animate);
    }

    const { agreed, proposals } = state;
    const material = payout?.material ?? agreed?.material;
    if (material) {
      const count =
        payout?.countPerSide ?? wagerStake(agreed?.count, agreed?.total);
      if (count) {
        if (view.isScrubbing && payout) Board.suppressWagerPileTransition();
        const pile = { material, count };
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
    const activeMatchId = matchClient.getActiveMatchId();
    if (activeMatchId) {
      session.resetReconnectRequest();
      if (
        !matchClient.canSendMove(activeMatchId) &&
        !matchClient.prepareMove(activeMatchId)
      ) {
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

  function handleStaleOnlineLocalOutput(
    expectedMatchId: string | null,
  ): boolean {
    if (!session.isOnlineGame || !expectedMatchId) {
      return false;
    }
    const activeMatchId = matchClient.getActiveMatchId();
    if (
      activeMatchId === expectedMatchId &&
      matchClient.prepareMove(expectedMatchId)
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
    if (!target) return;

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

  function position(locationModel: Location): MonsRules.Position {
    return { row: locationModel.i, column: locationModel.j };
  }

  function location(positionModel: MonsRules.Position): Location {
    return new Location(positionModel.row, positionModel.column);
  }

  function didConnectTo(
    match: Match,
    matchId: string,
    hydration: InitialGameHydration,
    presentPlayers: () => void,
  ): void {
    installInitialGameHydration(matchId, hydration);
    const trustedPair = hydration.kind === "trusted" ? hydration.pair : null;
    if (trustedPair) {
      matchTimers.seed(matchId, [
        trustedPair.hostMatch,
        trustedPair.guestMatch,
      ]);
    }
    if (session.didConnect) {
      view.reconcileLiveHistory(game);
      if (view.isLiveRound) {
        boardInput.clearBoardViewInputs();
        Board.hideTimerCountdownDigits();
        presentPlayers();
        setNewBoard();
        triggerMoveHistoryPopupReload();
      } else triggerRematchSeriesReload();
      return;
    }
    const shouldRenderLiveBoard =
      !shouldPreserveHistoricalViewForCurrentInvite(matchId);
    if (shouldRenderLiveBoard) {
      if (!session.isLoadingApprovedRound(matchId))
        rematchViewing.cancelPendingSelection();
      if (!view.isLiveRound) view.showLive();
      nextBoardRenderSession();
    }
    playerSideColor =
      session.isWatchOnly || match.color === "black"
        ? MonsRules.Color.White
        : MonsRules.Color.Black;
    installLiveMatch(matchId, trustedPair);
    view.reconcileLiveHistory(game);
    session.botScoreReactionPlayedTurns.clear();
    resetLocalRematchSeriesState();
    session.currentInputs = [];
    if (shouldRenderLiveBoard) {
      applyBoardUiForCurrentView();
      Board.resetForNewGame();
      presentPlayers();
      markKnownWagerInitialStateReceived();
    }

    if (session.isGameOver) {
      Board.hideTimerCountdownDigits();
    }

    verifyMovesIfNeeded(matchId, match.flatMovesString, match.color);

    if (shouldRenderLiveBoard) {
      Board.setBoardFlipped(activeBoardShouldBeFlipped());
      setNewBoard();
      session.refreshControls();
    }
    if (!trustedPair && match.status === "surrendered") {
      handleResignStatus(true, match.color);
    } else if (shouldRenderLiveBoard) {
      liveView.syncLiveControls({ type: "connect", matchId });
    }

    preloadRematchScoresAfterGameLoaded();
    triggerMoveHistoryPopupReload();
  }

  function didClickInviteActionButtonBeforeThereIsInviteReady() {
    if (!isCreateInviteRoute()) return;
    showInviteWaiting("creatingInvite");
  }

  function showPuzzleInstructions() {
    const text = session.selectedProblem!.description;
    Board.showInstructionsText(text);
  }

  function cleanupCurrentInputs() {
    session.currentInputs = [];
  }

  function showNextProblem(problem: Problem) {
    didSelectPuzzle(problem);
  }

  function didRecoverInviteReactions(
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

  function didReceiveInviteReactionUpdate(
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
      const activeMatchId = matchClient.getActiveMatchId();
      if (!activeMatchId || reaction.matchId !== activeMatchId) {
        return;
      }
    }
    if (!matchClient.matchBelongsToCurrentInvite(reaction.matchId)) {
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
      const myUid = matchClient.getSameProfilePlayerUid();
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
    let showReactionAtOpponentSide = senderUid !== Board.playerSideMetadata.uid;
    if (
      session.isWatchOnly &&
      showReactionAtOpponentSide &&
      senderUid !== Board.opponentSideMetadata.uid
    ) {
      const senderColor = matchClient.getPlayerColorForMatch(
        reaction.matchId,
        senderUid,
      );
      if (!senderColor) {
        return;
      }
      showReactionAtOpponentSide = senderColor === "black";
    }
    playIncomingInviteReaction(reaction, showReactionAtOpponentSide);
    session.lastReactionTime = currentTime;
  }

  function enterWatchOnlyMode(
    reuseInitialIdentity = false,
    previousMatchId: string | null = null,
  ) {
    const previous = previousMatchId ?? view.liveMatchId;
    const changedRound =
      previous !== null && previous !== matchClient.getActiveMatchId();
    batchGameControlsUpdates(() => {
      const wasPlaying = session.mode === "onlinePlayer";
      onlineRematch.admitSpectatorRound(changedRound);
      if (wasPlaying) Board.recalculateDisplayNames();
    });
    void refreshSpectatorMining(
      {
        storage,
        sessionAuth,
        getSessionGuard,
        getPendingMine: inventory.getPendingMine,
        wasInitialIdentityConsumed,
        peekInitialIdentity,
        connection: clients.profileClient,
        syncOwnProfileMiningState: inventory.hydrate,
      },
      reuseInitialIdentity,
    ).catch(() => {});
  }

  return {
    session,
    start: lifecycle.start,
    dispose: lifecycle.dispose,
    getDisplayedMatchPresentation,
    restoreBoardVariantAfterWaitingAnimation:
      boardPosition.restoreBoardVariantAfterWaitingAnimation,
    getVerboseTrackingEntities,
    getFenForMoveHistoryIndex,
    getRematchSeriesNavigatorItems,
    canChangeEmoji,
    didClickPrimaryActionButton,
    didClickEndMatchButton,
    didSelectRematchSeriesMatch,
    preloadRematchSeriesScores,
    didClickAutomatchButton,
    didClickCancelAutomatchButton,
    didFindYourOwnInviteThatNobodyJoined,
    didClickInviteBotIntoLocalGameButton,
    didClickBotStrengthControlButton,
    setInviteJoinable,
    showItemsAfterChangingAssetsStyle,
    recheckClaimDeadline: matchTimers.recheckClaimDeadline,
    didClickStartTimerButton,
    didClickUndoButton,
    sendPlayerEmojiUpdate,
    didSelectInputModifier,
    didClickSquare,
    didClickOutsideBoard,
    didClickAutomoveButton,
    didReceiveInitialWagers,
    didClickInviteActionButtonBeforeThereIsInviteReady,
    cleanupCurrentInputs,
    didRecoverInviteReactions,
    didReceiveInviteReactionUpdate,
    enterWatchOnlyMode,
    didReceiveMatchPresentationUpdate,
    didReceiveRematchesSeriesEndIndicator,
    didSelectVerboseTrackingEntity,
    didDismissMoveHistoryPopup,
    didOpenMoveHistoryPopup,
    didToggleMoveHistoryBoardFlip,
    didClickStartBotGameButton,
    didDiscoverExistingRematchProposalWaitingForResponse,
    didJustCreateRematchProposalSuccessfully,
    didUpdateRematchSeriesMetadata,
    failedToCreateRematchProposal,
    didSelectPuzzle,
    playSameCompletedPuzzleAgain,
    didClickClaimVictoryByTimerButton,
    didClickConfirmResignButton,
    didDeferMatchResult: results.didDeferMatchResult,
    didReceiveMatchUpdates,
    setGameLoadStatus,
    setMatchRepairStalled(stalled: boolean) {
      session.setMatchRepairStalled(stalled);
      if (stalled && !session.didConnect) markMainGameError();
    },
    didRecoverMyMatch,
    dismissPendingAutomatchTransition,
  };
}
