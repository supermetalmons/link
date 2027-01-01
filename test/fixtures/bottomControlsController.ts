import type {
  StartAutomatchResponse,
  CancelAutomatchResponse,
} from "@mons/shared/navigation";
import { createAutomatchFlow } from "../../src/game/automatchFlow";
import { GameSessionState } from "../../src/game/gameSessionState";
import {
  createGameControlsContext,
  createSessionControlFacts,
  type GameControlsContext,
  type SessionControlFacts,
} from "../../src/game/gameControlsModel";
import {
  publishSessionControls,
  updateGameControlsContext,
} from "../../src/game/gameControlsStore";
import type { RouteState } from "../../src/navigation/routeState";
import type { PrimaryAction } from "../../src/ui/controls/primaryAction";
import { requireValue } from "./browserAssertions";
import {
  environment,
  connection,
  inviteClient,
  transitionToHome,
  fullRoute,
  closeTransientUi,
} from "./bottomControlsEnvironment";

export const publishSession = (
  phase: SessionControlFacts["phase"],
  context: Partial<GameControlsContext> = {},
  facts: Partial<Omit<SessionControlFacts, "phase">> = {},
) =>
  publishSessionControls(
    { ...createGameControlsContext(), ...context },
    { ...createSessionControlFacts(), phase, ...facts },
  );
const invoke = (name: string, ...args: unknown[]) => {
  environment.calls.push([name, ...args]);
  return environment.callbacks[name]?.(...args);
};
export const didClickStartTimerButton = () => invoke("timer") ?? true;
export const didClickClaimVictoryByTimerButton = () => invoke("claim") ?? true;
export const recheckClaimDeadline = () => {};
export const didClickPrimaryActionButton = (action: PrimaryAction) =>
  invoke("primary", action) ?? true;

const currentRoute = () => fullRoute(environment.route);
const flow = createAutomatchFlow(new GameSessionState(currentRoute()), {
  automatchClient: {
    automatch() {
      const request = Promise.withResolvers<StartAutomatchResponse>();
      environment.automatchRequests.push(request);
      return request.promise;
    },
    cancelAutomatch() {
      const request = Promise.withResolvers<CancelAutomatchResponse>();
      environment.cancelRequests.push(request);
      return request.promise;
    },
  },
  inviteClient,
  getSessionGuard: connection.createSessionGuard,
  currentRoute,
  transition: async () => {
    invoke("resetBoard");
  },
  transitionToHome,
  batch: (work) => work(),
  showWaiting: () => publishSession("automatch"),
  clearWaiting: () => publishSession("lobby"),
});
export const didClickAutomatchButton = (
  onPending?: (inviteId: string) => void,
) => {
  const completion = flow.start(onPending);
  requireValue(environment.automatchRequests.at(-1)).completion = completion;
  return completion;
};
export const didClickCancelAutomatchButton = flow.cancel;
export const dismissPendingAutomatchTransition = flow.dismiss;
export const canHandleUndo = () => true;
export const setOnlineGame = (isOnlineGame: boolean) =>
  updateGameControlsContext({ isOnlineGame });
export const getRematchSeriesNavigatorItems = () => environment.rematchItems;
export const preloadRematchSeriesScores = () => {
  const request = Promise.withResolvers<number | null>();
  environment.rematchPreloads.push(request);
  return request.promise;
};
export const didClickUndoButton = () => invoke("undo");
export const didClickAutomoveButton = () => invoke("automove");
export const didClickHomeButton = () => invoke("home");
export const didClickInviteActionButtonBeforeThereIsInviteReady = () => {};
export const didClickStartBotGameButton = () => {};
export const didClickEndMatchButton = () => invoke("end");
export const didClickConfirmResignButton = () => invoke("resign");
export const playSameCompletedPuzzleAgain = () => {};
export const didSelectRematchSeriesMatch = (matchId: string) => {
  const request = Promise.withResolvers<boolean>();
  environment.rematchSelections.push({ matchId, ...request });
  return request.promise;
};
export const didSelectPuzzle = (problem: { id: string }) =>
  invoke("puzzle", problem.id);

export async function go(target: RouteState) {
  environment.bootstraps.push(target.inviteId);
  publishSession(target.mode === "invite" ? "invite" : "lobby", {
    isOnlineGame: target.mode === "invite",
  });
  const gate = environment.bootstrapGate;
  if (gate && gate.inviteId === target.inviteId) await gate.promise;
}
export function teardownMatchScope() {
  environment.activeContext = null;
  environment.inviteEventId = null;
  environment.inviteEventOwned = false;
  setOnlineGame(false);
  closeTransientUi();
}
export const teardownProfileScope = () => {};
export const markMainGameRoutePrepared = () => {};
