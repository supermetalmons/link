import { useEffect, useState } from "react";
import type {
  EventParticipant,
  MatchWagerState,
} from "../../src/connection/connectionModels";
import type { AuthStatus } from "../../src/connection/authModels.ts";
import type {
  NavigationGameItem,
  NavigationGamesCursor,
  NavigationItem,
  StartAutomatchResponse,
  CancelAutomatchResponse,
} from "@mons/shared/navigation";
import type { NavigationGamesClient } from "../../src/ui/controls/navigationGamesController.ts";
import type {
  EventModalState,
  EventModalCloseReason,
} from "../../src/ui/event/modalState.ts";
import type { TransitionToHomeOptions } from "../../src/session/sessionTransitionPort.ts";

import type { RematchSeriesNavigatorItem } from "../../src/game/gameController.ts";
import type { GameControlsContext } from "../../src/game/gameControlsModel.ts";
import type { RouteState } from "../../src/navigation/routeState.ts";
import type { AvailableMaterialsSnapshot } from "../../src/services/availableMaterials.ts";

export type FixtureRoute = Pick<RouteState, "mode" | "path"> &
  Partial<RouteState>;
export type FixtureParticipant = Partial<
  Pick<EventParticipant, "profileId" | "displayName" | "joinedAtMs">
> & {
  emojiId?: EventParticipant["emojiId"] | null;
  aura?: EventParticipant["aura"] | null;
};
type FixtureEvent = { participants: Record<string, FixtureParticipant> };
export type EventSubscription = {
  active: boolean;
  eventId: string;
  update: (event: FixtureEvent | null) => void;
};
export type FixtureWager = Pick<MatchWagerState, "proposedBy" | "proposals"> & {
  agreed?: Partial<NonNullable<MatchWagerState["agreed"]>>;
  resolved?: Partial<NonNullable<MatchWagerState["resolved"]>>;
};
export type Materials = Omit<
  AvailableMaterialsSnapshot,
  "availableMaterials"
> & {
  availableMaterials: Partial<AvailableMaterialsSnapshot["availableMaterials"]>;
};
export type Eligibility = Partial<WagerPlayers> & {
  context?: Partial<GameControlsContext>;
  profileId?: string;
  authStatus?: AuthStatus;
};

type PickerData = {
  waiting: NavigationGameItem;
  active: NavigationGameItem;
  cursor: NavigationGamesCursor;
};
declare global {
  var bottomControlsOptions: {
    mobile: boolean;
    mount: boolean;
    productionStyles: boolean;
    realNavigation: boolean;
    picker: PickerData | null;
  };
}

type WagerPlayers = {
  playerUid: string | null;
  opponentUid: string | null;
  opponentProfileId: string | null;
};
type Subscription = {
  update: (items: NavigationItem[]) => void;
  active: boolean;
};
type Modal = Pick<EventModalState, "isOpen" | "eventId" | "lastCloseReason"> &
  Partial<EventModalState>;
type NavigationListener = (
  route: FixtureRoute,
  source: "init" | "push",
) => void;
type AutomatchRequest = PromiseWithResolvers<StartAutomatchResponse> & {
  completion?: Promise<void>;
};

export const environment = {
  route: { mode: "home", path: "" } as FixtureRoute,
  epoch: 0,
  calls: [] as [string, ...unknown[]][],
  callbacks: {} as Record<
    string,
    ((...args: unknown[]) => boolean | void) | undefined
  >,
  automatchRequests: [] as AutomatchRequest[],
  cancelRequests: [] as PromiseWithResolvers<CancelAutomatchResponse>[],
  inviteRequests: [] as ((ok: boolean, inviteId?: string) => void)[],
  subscriptions: [] as Subscription[],
  eventSubscriptions: [] as EventSubscription[],
  eventSnapshots: new Map<string, FixtureEvent>(),
  activeContext: null as {
    inviteId: string;
    matchId: string;
    canWrite: boolean;
    contextId: number;
  } | null,
  inviteEventId: null as string | null,
  inviteEventOwned: false,
  eventModalState: {
    isOpen: false,
    eventId: null,
    lastCloseReason: null,
  } as Modal,
  eventModalListeners: new Set<(state: Modal) => void>(),
  navigationListeners: new Set<NavigationListener>(),
  transientHandlers: new Set<{ close: () => void; clear: () => void }>(),
  wagerEligible: false,
  wagerPlayers: {
    playerUid: "player",
    opponentUid: "opponent",
    opponentProfileId: "opponent-profile",
  } as WagerPlayers,
  wagerState: null as FixtureWager | null,
  wagerConfirmed: true,
  wagerListeners: new Set<(wager: FixtureWager | null) => void>(),
  materialSnapshot: {
    availableMaterials: { dust: 3, slime: 2 },
    frozenMaterialsStatus: "ready",
    hasConfirmedSnapshot: true,
  } as Materials,
  materialListeners: new Set<(materials: Materials) => void>(),
  wagerSendGate: null as PromiseWithResolvers<void> | null,
  homeTransitionGate: null as PromiseWithResolvers<void> | null,
  rematchItems: [] as RematchSeriesNavigatorItem[],
  rematchPreloads: [] as PromiseWithResolvers<number | null>[],
  rematchSelections: [] as (PromiseWithResolvers<boolean> & {
    matchId: string;
  })[],
  bootstraps: [] as (string | null)[],
  bootstrapGate: null as
    (PromiseWithResolvers<void> & { inviteId: string }) | null,
};

export const pendingGame = (inviteId: string): NavigationGameItem => ({
  id: inviteId,
  inviteId,
  entityType: "game",
  kind: "auto",
  status: "pending",
  sortBucket: 20,
  listSortAtMs: 1,
  hostLoginId: null,
  guestLoginId: null,
  opponentProfileId: null,
  opponentName: null,
  opponentEmoji: null,
  automatchStateHint: "pending",
  isPendingAutomatch: true,
});

export const connection = {
  createSessionGuard() {
    const epoch = environment.epoch;
    return () => epoch === environment.epoch;
  },
  getActiveContextSnapshot: () => environment.activeContext,
};
const { picker } = window.bottomControlsOptions;
export const navigationClient = {
  createSessionGuard: connection.createSessionGuard,
  createOptimisticPendingAutomatchItem: pendingGame,
  subscribeProfileGames(_limit, update, _error, meta) {
    if (picker) {
      environment.calls.push(["subscribe"]);
      const items = [picker.waiting];
      update(items);
      meta({ items, hasMore: true, nextCursor: picker.cursor });
      return () => environment.calls.push(["unsubscribe"]);
    }
    const subscription = { update, active: true };
    environment.subscriptions.push(subscription);
    return () => {
      subscription.active = false;
    };
  },
  async getProfileGamesPage(_limit, cursor) {
    if (picker) environment.calls.push(["page", cursor]);
    return {
      items: picker ? [picker.active] : [],
      nextCursor: null,
      hasMore: false,
    };
  },
  async removeWaitingNavigationGame(inviteId) {
    if (picker) environment.calls.push(["remove", inviteId]);
    return { ok: true, skipped: false, deleted: true, reason: null, inviteId };
  },
} satisfies NavigationGamesClient & {
  createOptimisticPendingAutomatchItem: typeof pendingGame;
};
export const inviteClient = {
  didClickInviteButton(callback: (ok: boolean, inviteId?: string) => void) {
    environment.inviteRequests.push(callback);
  },
  connectToAutomatch: () => {},
  connectToInvite(inviteId: string) {
    environment.calls.push(["connect", inviteId]);
    environment.route = { mode: "invite", inviteId, path: inviteId };
  },
};
export const eventClient = {
  subscribeToEvent(eventId: string, update: EventSubscription["update"]) {
    const subscription = { eventId, update, active: true };
    environment.eventSubscriptions.push(subscription);
    const initial = environment.eventSnapshots.get(eventId);
    if (initial) update(initial);
    return () => {
      subscription.active = false;
    };
  },
};
export const matchClient = {
  getCurrentInviteEventId: () => environment.inviteEventId,
  isCurrentInviteEventOwned: () => environment.inviteEventOwned,
  getSameProfilePlayerUid: () => environment.wagerPlayers.playerUid,
  retryMatchResult: () => environment.calls.push(["retryMatchResult"]),
  sendVoiceReaction: (reaction: unknown) =>
    environment.calls.push(["reaction", reaction]),
};
export const wagerClient = {
  sendWagerProposal: async (material: string, count: number) => {
    environment.calls.push(["wager", material, count]);
    if (environment.wagerSendGate) await environment.wagerSendGate.promise;
  },
};
export const gameClients = {
  connection,
  matchClient,
  wagerClient,
  inviteClient,
};

export const fullRoute = (route: FixtureRoute): RouteState => ({
  inviteId: null,
  snapshotId: null,
  eventId: null,
  autojoin: false,
  ...route,
});

export function closeTransientUi() {
  environment.transientHandlers.forEach(({ close, clear }) => {
    close();
    clear();
  });
}

export const setRoute = (route: FixtureRoute) => {
  environment.route = route;
  environment.navigationListeners.forEach((listener) =>
    listener(route, "push"),
  );
};
export const subscribeToNavigationState = (listener: NavigationListener) => {
  environment.navigationListeners.add(listener);
  listener(environment.route, "init");
  return () => environment.navigationListeners.delete(listener);
};
const emit = () =>
  environment.eventModalListeners.forEach((listener) =>
    listener(environment.eventModalState),
  );
export const getEventModalState = () => environment.eventModalState;
export const subscribeToEventModalState = (
  listener: (state: Modal) => void,
) => {
  environment.eventModalListeners.add(listener);
  listener(environment.eventModalState);
  return () => environment.eventModalListeners.delete(listener);
};
export const openEventModal = (eventId: string) => {
  environment.calls.push(["openEvent", eventId]);
  environment.eventModalState = {
    isOpen: true,
    eventId,
    lastCloseReason: null,
  };
  setRoute({ ...environment.route, eventId });
  emit();
};
export const closeEventModal = (reason: EventModalCloseReason = "dismiss") => {
  environment.eventModalState = {
    isOpen: false,
    eventId: null,
    lastCloseReason: reason,
  };
  setRoute({ ...environment.route, eventId: null });
  emit();
};
export const openEventModalPendingCreate = () => {
  closeEventModal();
  environment.eventModalState = {
    isOpen: true,
    eventId: null,
    lastCloseReason: null,
    isPendingCreate: true,
    pendingCreateError: null,
  };
  emit();
};
export const getCurrentTarget = () => environment.route;
export const getCurrentRouteState = getCurrentTarget;
export const isTransitionInProgress = () => false;
export const transitionToHome = async (options?: TransitionToHomeOptions) => {
  environment.calls.push(["transitionHome", options]);
  if (environment.homeTransitionGate)
    await environment.homeTransitionGate.promise;
  environment.route = { mode: "home", path: "" };
};
export const registerBottomControlsTransientUiHandler = (
  close: () => void,
  clear: () => void,
) => {
  const handlers = { close, clear };
  environment.transientHandlers.add(handlers);
  return () => environment.transientHandlers.delete(handlers);
};

export const hasConfirmedWagerSnapshot = () => environment.wagerConfirmed;
export const subscribeToWagerState = (
  listener: (wager: FixtureWager | null) => void,
) => {
  environment.wagerListeners.add(listener);
  listener(environment.wagerState);
  return () => environment.wagerListeners.delete(listener);
};
export const useAvailableMaterials = () => {
  const [snapshot, setSnapshot] = useState(() => environment.materialSnapshot);
  useEffect(() => {
    environment.materialListeners.add(setSnapshot);
    setSnapshot(environment.materialSnapshot);
    return () => {
      environment.materialListeners.delete(setSnapshot);
    };
  }, []);
  return snapshot;
};

export const isMobile = window.bottomControlsOptions.mobile;
export const defaultEarlyInputEventName = isMobile ? "touchstart" : "mousedown";
export const soundPlayer = { initializeOnUserInteraction() {} };
export const playReaction = () => {};
export const playSounds = () => {};
export const newReactionOfKind = (kind: string) => ({ kind });
export const newStickerReaction = () => ({});
export const STICKER_IMAGE_BASE_URL = "";
export const useReactionPicker = () => ({
  visibleStickerIds: [],
  hasFreshStickerEntitlement: false,
  stickerUrls: {},
  canSendSticker: () => false,
});
export const MATERIALS = ["dust", "slime"];
export const getStashedPlayerProfile = () =>
  environment.wagerEligible
    ? { id: environment.wagerPlayers.opponentProfileId }
    : undefined;
export const problems = [{ id: "test-puzzle", label: "Test puzzle" }];
export const getCompletedProblemIds = () => new Set();
export const useGameAssets = () => ({ assets: null });
export const useMaterialImages = () => ({});
export const emojis = {
  getEmojiUrl: (emojiId: number) => "/__emoji/" + emojiId + ".svg",
};
