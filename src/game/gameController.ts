import { getTutorialCompleted } from "../content/problems";
import {
  getCurrentRouteState,
  type RouteState,
} from "../navigation/routeState";
import { transitionToHome } from "../session/sessionTransitionPort";
import type { PrimaryAction } from "../ui/controls/primaryAction";
import { bindTutorialProgressSyncHandler } from "../ui/controls/tutorialProgressPort";
import { hideNotificationBanner } from "../ui/identity/profileUiPort";
import { storage } from "../utils/storage";
import {
  resetDisplayedBoardSquareTypes,
  showNextWaitingAnimationBoardVariant,
} from "./displayedBoard";
import { gameConnection as connection } from "./gameConnectionPort";
import { bindGameInputRuntime } from "./gameInputPort";
import { createGameSessionController } from "./gameSessionController";
import { createGameSessionHost } from "./gameSessionLifecycle";
import {
  createGameControlsContext,
  createSessionControlFacts,
} from "./gameControlsModel";
import { publishSessionControls } from "./gameControlsStore";

export type { RematchSeriesNavigatorItem } from "./boardOrientation";
export { subscribeToDisplayedBoardSquareTypes } from "./displayedBoard";

const sessions = createGameSessionHost(createGameSessionController);
export const { go } = sessions;

export function disposeGameSession(next?: RouteState) {
  if (!sessions.current && !next) {
    publishSessionControls(
      createGameControlsContext(),
      createSessionControlFacts(),
    );
  }
  return sessions.disposeGameSession(next);
}

type Controller = ReturnType<typeof createGameSessionController>;

function action<Args extends unknown[]>(
  select: (controller: Controller) => (...args: Args) => void,
) {
  return (...args: Args) => {
    const current = sessions.current;
    if (current) select(current)(...args);
  };
}

bindTutorialProgressSyncHandler(() => {
  if (getTutorialCompleted()) hideNotificationBanner();
});

export function didAttemptAuthentication() {
  const session = sessions.current?.session;
  const { mode } = session?.activeRouteState ?? getCurrentRouteState();
  if (
    (mode === "home" || mode === "event") &&
    !session?.isOnlineGame &&
    !session?.didStartLocalGame &&
    !session?.isWaitingForInviteToGetAccepted &&
    !session?.didConnect &&
    !getTutorialCompleted() &&
    storage.isFirstLaunch()
  )
    storage.trackFirstLaunch();
}

export function handleFreshlySignedInProfileInGameIfNeeded() {
  void connection.seeIfFreshlySignedInProfileIsOneOfThePlayers();
}

export function didClickHomeButton() {
  dismissPendingAutomatchTransition();
  void transitionToHome({ forceMatchScopeReset: true });
}

export const recheckClaimDeadline = action((c) => c.recheckClaimDeadline);
export const didClickEndMatchButton = () =>
  sessions.current?.didClickEndMatchButton() ?? false;
export const didClickStartTimerButton = () =>
  sessions.current?.didClickStartTimerButton() ?? false;
export const didClickClaimVictoryByTimerButton = () =>
  sessions.current?.didClickClaimVictoryByTimerButton() ?? false;
export const didClickPrimaryActionButton = (action: PrimaryAction) =>
  sessions.current?.didClickPrimaryActionButton(action) ?? false;
export const getMoveHistorySelection = () =>
  sessions.current?.session.boardView.historySelection ?? null;
export const getVerboseTrackingEntities = () =>
  sessions.current?.getVerboseTrackingEntities() ?? [];
export const getFenForMoveHistoryIndex = (index: number) =>
  sessions.current?.getFenForMoveHistoryIndex(index) ?? null;
export const getRematchSeriesNavigatorItems = () =>
  sessions.current?.getRematchSeriesNavigatorItems() ?? [];
export const preloadRematchSeriesScores = () =>
  sessions.current?.preloadRematchSeriesScores() ?? Promise.resolve(false);
export const didSelectRematchSeriesMatch = (matchId: string) =>
  sessions.current?.didSelectRematchSeriesMatch(matchId) ??
  Promise.resolve(false);
export const didClickAutomatchButton: Controller["didClickAutomatchButton"] = (
  ...args
) => sessions.current?.didClickAutomatchButton(...args) ?? Promise.resolve();
export const didClickCancelAutomatchButton: Controller["didClickCancelAutomatchButton"] =
  (...args) =>
    sessions.current?.didClickCancelAutomatchButton(...args) ??
    Promise.resolve();

export const didFindYourOwnInviteThatNobodyJoined = action(
  (c) => c.didFindYourOwnInviteThatNobodyJoined,
);
export const didClickBotStrengthControlButton = action(
  (c) => c.didClickBotStrengthControlButton,
);
export const didClickUndoButton = action((c) => c.didClickUndoButton);
export const didClickOutsideBoard = action((c) => c.didClickOutsideBoard);
export const didClickAutomoveButton = action((c) => c.didClickAutomoveButton);
export const didReceiveInitialWagers = action((c) => c.didReceiveInitialWagers);
export const didClickInviteActionButtonBeforeThereIsInviteReady = action(
  (c) => c.didClickInviteActionButtonBeforeThereIsInviteReady,
);
export const didRecoverInviteReactions = action(
  (c) => c.didRecoverInviteReactions,
);
export const didReceiveInviteReactionUpdate = action(
  (c) => c.didReceiveInviteReactionUpdate,
);
export const enterWatchOnlyMode = action((c) => c.enterWatchOnlyMode);
export const didReceiveMatchPresentationUpdate = action(
  (c) => c.didReceiveMatchPresentationUpdate,
);
export const didReceiveRematchesSeriesEndIndicator = action(
  (c) => c.didReceiveRematchesSeriesEndIndicator,
);
export const didSelectVerboseTrackingEntity = action(
  (c) => c.didSelectVerboseTrackingEntity,
);
export const didDismissMoveHistoryPopup = action(
  (c) => c.didDismissMoveHistoryPopup,
);
export const didOpenMoveHistoryPopup = action((c) => c.didOpenMoveHistoryPopup);
export const didToggleMoveHistoryBoardFlip = action(
  (c) => c.didToggleMoveHistoryBoardFlip,
);
export const didClickStartBotGameButton = action(
  (c) => c.didClickStartBotGameButton,
);
export const didDiscoverExistingRematchProposalWaitingForResponse = action(
  (c) => c.didDiscoverExistingRematchProposalWaitingForResponse,
);
export const didJustCreateRematchProposalSuccessfully = action(
  (c) => c.didJustCreateRematchProposalSuccessfully,
);
export const didUpdateRematchSeriesMetadata = action(
  (c) => c.didUpdateRematchSeriesMetadata,
);
export const failedToCreateRematchProposal = action(
  (c) => c.failedToCreateRematchProposal,
);
export const didSelectPuzzle = action((c) => c.didSelectPuzzle);
export const playSameCompletedPuzzleAgain = action(
  (c) => c.playSameCompletedPuzzleAgain,
);
export const didClickConfirmResignButton = action(
  (c) => c.didClickConfirmResignButton,
);
export const didDeferMatchResult = action((c) => c.didDeferMatchResult);
export const didReceiveMatchUpdates: Controller["didReceiveMatchUpdates"] = (
  ...args
) => sessions.current?.didReceiveMatchUpdates(...args) ?? false;
export const setGameLoadStatus = action((c) => c.setGameLoadStatus);
export const setInviteJoinable = action((c) => c.setInviteJoinable);
export const setMatchRepairStalled = action((c) => c.setMatchRepairStalled);
export const didRecoverMyMatch = action((c) => c.didRecoverMyMatch);
export const dismissPendingAutomatchTransition = action(
  (c) => c.dismissPendingAutomatchTransition,
);

bindGameInputRuntime({
  get isOnlineGame() {
    return sessions.current?.session.isOnlineGame ?? false;
  },
  get isWatchOnly() {
    return sessions.current?.session.isWatchOnly ?? false;
  },
  get isGameWithBot() {
    return sessions.current?.session.isGameWithBot ?? false;
  },
  get boardViewMode() {
    return sessions.current?.session.boardViewMode ?? "activeLive";
  },
  didClickOutsideBoard,
  canChangeEmoji: (opponents) =>
    sessions.current?.canChangeEmoji(opponents) ?? false,
  getDisplayedMatchPresentation: (actorUid) =>
    sessions.current?.getDisplayedMatchPresentation(actorUid) ?? null,
  showNextWaitingAnimationBoardVariant,
  didClickSquare: action((c) => c.didClickSquare),
  didSelectInputModifier: action((c) => c.didSelectInputModifier),
  sendPlayerEmojiUpdate: action((c) => c.sendPlayerEmojiUpdate),
  showItemsAfterChangingAssetsStyle: action(
    (c) => c.showItemsAfterChangingAssetsStyle,
  ),
  cleanupCurrentInputs: action((c) => c.cleanupCurrentInputs),
  didClickInviteBotIntoLocalGameButton: action(
    (c) => c.didClickInviteBotIntoLocalGameButton,
  ),
  restoreBoardVariantAfterWaitingAnimation() {
    const current = sessions.current;
    if (current) current.restoreBoardVariantAfterWaitingAnimation();
    else resetDisplayedBoardSquareTypes(false, true);
  },
});
