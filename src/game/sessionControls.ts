import * as bottomControls from "../ui/controls/bottomControlsPort";
import { setIslandButtonDimmed } from "../runtime/islandButtonPort";
import { PrimaryActionType } from "../ui/controls/primaryAction";
import { batchGameControlsUpdates } from "./gameControlsStore";

export type RouteControlsPreset =
  "automatchTransition" | "watch" | "snapshot" | "lobby" | "invite";

export type GameplayControlsPreset =
  "localMatch" | "automatchRequest" | "puzzle" | "firstMove";

type SessionControlsCommands = Pick<
  typeof bottomControls,
  | "setHomeVisible"
  | "setBrushAndNavigationButtonDimmed"
  | "setNavigationListButtonVisible"
  | "setAutomatchWaitingState"
  | "setInviteLinkActionVisible"
  | "setAutomatchVisible"
  | "setBotGameOptionVisible"
  | "setUndoVisible"
  | "setAutomoveActionVisible"
  | "showMoveHistoryButton"
  | "showResignButton"
  | "setPlaySamePuzzleAgainButtonVisible"
  | "setAutomatchEnabled"
  | "setAutomoveActionEnabled"
  | "setUndoEnabled"
  | "setWatchOnlyVisible"
  | "showVoiceReactionButton"
  | "hideTimerButtons"
  | "disableAndHideUndoResignAndTimerControls"
  | "setEndMatchVisible"
  | "setEndMatchConfirmed"
  | "showWaitingStateText"
  | "showPrimaryAction"
> & {
  setIslandButtonDimmed: typeof setIslandButtonDimmed;
};

export function createSessionControlsPresenter(
  commands: SessionControlsCommands,
) {
  const setLobbyActionsVisible = (visible: boolean) => {
    commands.setInviteLinkActionVisible(visible);
    commands.setAutomatchVisible(visible);
    commands.setBotGameOptionVisible(visible);
  };

  const enterGame = () => {
    commands.setHomeVisible(true);
    commands.setIslandButtonDimmed(true);
    commands.setBrushAndNavigationButtonDimmed(true);
  };

  const applyRouteControlsPreset = (preset: RouteControlsPreset): void => {
    if (preset === "lobby") {
      setLobbyActionsVisible(true);
      commands.setNavigationListButtonVisible(true);
      return;
    }

    enterGame();
    if (preset === "snapshot") commands.setUndoVisible(true);
    if (preset === "watch" || preset === "snapshot")
      setLobbyActionsVisible(false);
    commands.setNavigationListButtonVisible(false);
    if (preset === "automatchTransition")
      commands.setAutomatchWaitingState(true);
    if (preset === "snapshot") {
      commands.setAutomoveActionVisible(true);
      commands.showMoveHistoryButton(true);
    }
  };

  const applyDisposedControlsPreset = (preserveAutomatchUi: boolean): void => {
    commands.setHomeVisible(preserveAutomatchUi);
    commands.setInviteLinkActionVisible(false);
    if (!preserveAutomatchUi) {
      commands.setAutomatchVisible(false);
    }
    commands.setBotGameOptionVisible(false);
    commands.setNavigationListButtonVisible(false);
    commands.setPlaySamePuzzleAgainButtonVisible(false);
    if (!preserveAutomatchUi) {
      commands.setAutomatchWaitingState(false);
      commands.setAutomatchEnabled(true);
    }
    commands.setBrushAndNavigationButtonDimmed(preserveAutomatchUi);
    commands.setUndoVisible(false);
    commands.setAutomoveActionVisible(false);
    commands.setAutomoveActionEnabled(true);
    commands.setUndoEnabled(false);
    commands.setWatchOnlyVisible(false);
    commands.showVoiceReactionButton(false);
    commands.showMoveHistoryButton(false);
    commands.hideTimerButtons();
    commands.disableAndHideUndoResignAndTimerControls();
    commands.setEndMatchVisible(false);
    commands.setEndMatchConfirmed(false);
    commands.showWaitingStateText("");
    commands.showPrimaryAction(PrimaryActionType.None);
  };

  const applyGameplayControlsPreset = (
    preset: GameplayControlsPreset,
  ): void => {
    enterGame();
    if (preset === "automatchRequest") {
      commands.setAutomoveActionVisible(false);
      commands.showMoveHistoryButton(false);
      commands.setInviteLinkActionVisible(false);
      commands.setBotGameOptionVisible(false);
      return;
    }

    commands.setUndoVisible(true);
    setLobbyActionsVisible(false);
    if (preset === "puzzle") {
      commands.showVoiceReactionButton(true);
      return;
    }
    commands.setNavigationListButtonVisible(false);
    commands.setAutomoveActionVisible(true);
    if (preset === "localMatch") commands.setAutomoveActionEnabled(true);
    commands.showMoveHistoryButton(true);
    commands.showResignButton();
  };

  return {
    applyRouteControlsPreset,
    applyDisposedControlsPreset,
    applyGameplayControlsPreset,
  };
}

const sessionControls = createSessionControlsPresenter({
  ...bottomControls,
  setIslandButtonDimmed,
});

export const applyRouteControlsPreset = (preset: RouteControlsPreset): void =>
  batchGameControlsUpdates(() =>
    sessionControls.applyRouteControlsPreset(preset),
  );
export const applyDisposedControlsPreset = (
  preserveAutomatchUi: boolean,
): void =>
  batchGameControlsUpdates(() =>
    sessionControls.applyDisposedControlsPreset(preserveAutomatchUi),
  );
export const applyGameplayControlsPreset = (
  preset: GameplayControlsPreset,
): void =>
  batchGameControlsUpdates(() =>
    sessionControls.applyGameplayControlsPreset(preset),
  );
