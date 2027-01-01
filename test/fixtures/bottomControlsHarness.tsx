import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import BottomControls from "../../src/ui/BottomControls.tsx";
import { bindBoardReactionMetadataApi } from "../../src/ui/controls/boardReactionPort";
import * as port from "../../src/ui/controls/bottomControlsPort.ts";
import * as controlsStore from "../../src/game/gameControlsStore.ts";
import {
  triggerMoveHistoryPopupReload,
  triggerRematchSeriesReload,
} from "../../src/ui/controls/moveHistoryPopupStore.ts";
import { getLifecycleCounters } from "../../src/lifecycle/lifecycleDiagnostics.ts";
import {
  resolveNavigationGamesCacheScope,
  writeNavigationGamesRuntimeCache,
} from "../../src/services/navigationGamesCache.ts";

import type { AuthStatus } from "../../src/connection/authModels";
import type {
  NavigationItem,
  StartAutomatchResponse,
  CancelAutomatchResponse,
} from "@mons/shared/navigation";
import type { RematchSeriesNavigatorItem } from "../../src/game/gameController";
import { requireValue } from "./browserAssertions";
import { settle } from "./reactAct";
import { publishSession, setOnlineGame } from "./bottomControlsController";
import {
  environment,
  pendingGame,
  closeTransientUi,
  setRoute,
  openEventModal,
  closeEventModal,
  openEventModalPendingCreate,
  type Eligibility,
  type Materials,
  type FixtureWager,
  type FixtureParticipant,
  type FixtureRoute,
  type EventSubscription,
} from "./bottomControlsEnvironment";

bindBoardReactionMetadataApi({
  showVoiceReactionText: () => {},
  isMetadataSideDisplayedAtOpponentSlot: () => false,
  getPlayerUid: () =>
    environment.wagerEligible ? (environment.wagerPlayers.playerUid ?? "") : "",
  getOpponentUid: () =>
    environment.wagerEligible
      ? (environment.wagerPlayers.opponentUid ?? "")
      : "",
});

const { productionStyles, realNavigation, mount } =
  window.bottomControlsOptions;
if (productionStyles) await import("../../src/index.css");
const navigation = realNavigation
  ? await import("./bottomControlsNavigation")
  : null;
const container = requireValue(document.getElementById("root"));
let root = createRoot(container);
const run = <T,>(callback: () => T) => flushSync(callback);
const activeNavigation = () =>
  requireValue(
    environment.subscriptions.findLast((subscription) => subscription.active),
  );
const activeEvent = (eventId: string) =>
  requireValue(
    environment.eventSubscriptions.findLast(
      (subscription) => subscription.active && subscription.eventId === eventId,
    ),
  );

function render(profileId = "a", authStatus: AuthStatus = "authenticated") {
  run(() =>
    root.render(
      <React.StrictMode>
        <BottomControls
          authState={{ profileId, authStatus, solAddress: "", ethAddress: "" }}
        />
      </React.StrictMode>,
    ),
  );
}

function publishEventParticipants(
  eventId: string,
  participants: FixtureParticipant[],
) {
  run(() =>
    activeEvent(eventId).update({
      participants: Object.fromEntries(
        participants.map((participant, index) => [
          index,
          {
            profileId: "participant-" + index,
            displayName: "Player " + index,
            ...participant,
          },
        ]),
      ),
    }),
  );
}

const harness = {
  required: requireValue,
  render,
  environment,
  port: {
    closeNavigationAndAppearancePopupIfAny:
      port.closeNavigationAndAppearancePopupIfAny,
    enableTimerVictoryClaim: port.enableTimerVictoryClaim,
    hasBottomPopupsVisible: port.hasBottomPopupsVisible,
    hasNavigationPopupVisible: port.hasNavigationPopupVisible,
    hideTimerButtons: port.hideTimerButtons,
    resetWagerPanelApi: port.resetWagerPanelApi,
    setWagerPanelVisibilityChecker: port.setWagerPanelVisibilityChecker,
    showTimerButtonProgressing: port.showTimerButtonProgressing,
    toggleReactionPicker: port.toggleReactionPicker,
  },
  run,
  controlsStore,
  publishSession,
  showPopupControls() {
    const { gameControls } =
      controlsStore.getGameControlsSnapshot().presentation;
    controlsStore.updateGameControlsPresentation({
      moveHistoryVisible: true,
      voiceReactionVisible: true,
      gameControls: { ...gameControls, resignVisible: true },
    });
  },
  async respondAutomatch(
    index: number,
    response: StartAutomatchResponse,
    enterWaiting = true,
  ) {
    await settle(async () => {
      const request = requireValue(environment.automatchRequests[index]);
      request.resolve(response);
      await request.completion;
      if (enterWaiting && response.ok) {
        environment.route = {
          mode: "invite",
          inviteId: response.inviteId,
          path: response.inviteId,
        };
        publishSession("automatch");
      }
    });
  },
  async respondCancel(
    index: number,
    result: CancelAutomatchResponse | null,
    reject = false,
  ) {
    await settle(async () => {
      const request = requireValue(environment.cancelRequests[index]);
      if (reject) request.reject(new Error("temporary cancellation failure"));
      else request.resolve(requireValue(result));
    });
  },
  publishPending(inviteId: string) {
    run(() => activeNavigation().update([pendingGame(inviteId)]));
  },
  publishNavigation(items: NavigationItem[]) {
    run(() => activeNavigation().update(items));
  },
  seedEventPreview(profileId: string, eventId: string, emojiIds: number[]) {
    writeNavigationGamesRuntimeCache(
      resolveNavigationGamesCacheScope(profileId),
      [
        {
          id: "event_" + eventId,
          entityType: "event",
          eventId,
          status: "active",
          sortBucket: 40,
          listSortAtMs: 1,
          participantCount: emojiIds.length,
          startAtMs: null,
          updatedAtMs: null,
          endedAtMs: null,
          winnerDisplayName: null,
          participantPreview: emojiIds.map((emojiId, index) => ({
            profileId: profileId + "-" + index,
            displayName: "Player " + index,
            emojiId,
            aura: null,
          })),
        },
      ],
      [],
    );
  },
  publishRematches(items: RematchSeriesNavigatorItem[]) {
    run(() => {
      environment.rematchItems = items;
      triggerMoveHistoryPopupReload();
    });
  },
  async respondRematchPreload(
    index: number,
    updates: (Partial<RematchSeriesNavigatorItem> & { matchId: string })[] = [],
    reject = false,
    needsRetry = updates.length === 0,
  ) {
    await settle(async () => {
      environment.rematchItems = environment.rematchItems.map((item) => ({
        ...item,
        ...updates.find((update) => update.matchId === item.matchId),
      }));
      const request = requireValue(environment.rematchPreloads[index]);
      if (reject) request.reject(new Error("temporary score load failure"));
      else {
        if (updates.length) triggerRematchSeriesReload();
        request.resolve(needsRetry ? 3000 : null);
      }
    });
  },
  async respondRematchSelection(index: number, didSwitch: boolean) {
    await settle(async () => {
      const request = requireValue(environment.rematchSelections[index]);
      if (didSwitch) {
        environment.rematchItems = environment.rematchItems.map((item) => ({
          ...item,
          isSelected: item.matchId === request.matchId,
        }));
        triggerMoveHistoryPopupReload();
      }
      request.resolve(didSwitch);
    });
  },
  holdHomeTransition() {
    environment.homeTransitionGate = Promise.withResolvers<void>();
  },
  async releaseHomeTransition() {
    await settle(async () => {
      requireValue(environment.homeTransitionGate).resolve();
      environment.homeTransitionGate = null;
    });
  },
  resetMatch: () => run(closeTransientUi),
  publishWager(
    state: FixtureWager | null,
    confirmed = environment.wagerConfirmed,
  ) {
    run(() => {
      environment.wagerState = state;
      environment.wagerConfirmed = confirmed;
      environment.wagerListeners.forEach((listener) => listener(state));
    });
  },
  holdWagerSend() {
    environment.wagerSendGate = Promise.withResolvers<void>();
  },
  async respondWagerSend(reject = false) {
    await settle(async () => {
      const pending = requireValue(environment.wagerSendGate);
      environment.wagerSendGate = null;
      if (reject) pending.reject(new Error("temporary wager failure"));
      else pending.resolve();
    });
  },
  publishMaterials(updates: Partial<Materials>) {
    run(() => {
      environment.materialSnapshot = {
        ...environment.materialSnapshot,
        ...updates,
      };
      environment.materialListeners.forEach((listener) =>
        listener(environment.materialSnapshot),
      );
    });
  },
  setWagerEligibility({
    context = {},
    playerUid = "player",
    opponentUid = "opponent",
    opponentProfileId = "opponent-profile",
    profileId = "a",
    authStatus = "authenticated",
  }: Eligibility = {}) {
    run(() => {
      environment.wagerEligible = true;
      environment.wagerPlayers = { playerUid, opponentUid, opponentProfileId };
      controlsStore.updateGameControlsContext({
        isOnlineGame: true,
        didConnect: true,
        isWatchOnly: false,
        isGameWithBot: false,
        isGameOver: false,
        boardViewMode: "activeLive",
        ...context,
      });
    });
    render(profileId, authStatus);
  },
  wagerSubscriptions: () => ({
    wager: environment.wagerListeners.size,
    materials: environment.materialListeners.size,
  }),
  updateConnection({
    inviteId = null,
    eventId = null,
    eventOwned = false,
    online = false,
  }: {
    inviteId?: string | null;
    eventId?: string | null;
    eventOwned?: boolean;
    online?: boolean;
  } = {}) {
    environment.activeContext = inviteId
      ? { inviteId, matchId: inviteId, canWrite: false, contextId: 1 }
      : null;
    environment.inviteEventId = eventId;
    environment.inviteEventOwned = eventOwned;
    setOnlineGame(online);
    render();
  },
  navigate:
    navigation?.navigate ??
    ((route: FixtureRoute) => run(() => setRoute(route))),
  openEvent:
    navigation?.openEvent ??
    ((eventId: string) => run(() => openEventModal(eventId))),
  openPendingEvent() {
    run(() => openEventModalPendingCreate());
  },
  dismissEvent:
    navigation?.dismissEvent ?? (() => run(() => closeEventModal())),
  launchEventGame:
    navigation?.launchEventGame ??
    ((inviteId: string) => {
      run(() => {
        setRoute({ mode: "invite", inviteId, path: inviteId });
        closeEventModal("launch_game");
      });
    }),
  navigationState: () => requireValue(navigation).navigationState(),
  holdBootstrap(inviteId: string) {
    environment.bootstrapGate = { inviteId, ...Promise.withResolvers<void>() };
  },
  releaseBootstrap() {
    requireValue(environment.bootstrapGate).resolve();
    environment.bootstrapGate = null;
  },
  publishEvent(eventId: string, emojiIds: number[]) {
    publishEventParticipants(
      eventId,
      emojiIds.map((emojiId, index) => ({ emojiId, joinedAtMs: index })),
    );
  },
  publishEventParticipants,
  counters: getLifecycleCounters,
  remount() {
    run(() => root.unmount());
    root = createRoot(container);
    render();
  },
  dispose() {
    run(() => root.unmount());
  },
};

declare global {
  var bottomControlsHarness: typeof harness;
  var savedEventButton: Element;
  var savedEventAvatars: HTMLImageElement[];
  var savedEventSubscription: EventSubscription;
  var savedEventSubscriptionCount: number;
  var oldEventSubscription: EventSubscription;
  var profileEventSubscription: EventSubscription;
  var profileEventSubscriptionCount: number;
  var savedTimerConfig: ReturnType<
    typeof import("../../src/game/gameControlsStore.ts").getGameControlsSnapshot
  >["presentation"]["gameControls"]["timer"]["config"];
}
window.bottomControlsHarness = harness;
if (mount) render();
