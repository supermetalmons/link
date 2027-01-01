import { invalidateInitialIdentity } from "../services/initialIdentityBootstrap";
import { takeInitialEventBootstrap } from "../services/initialEventBootstrap";
import { seedAutomatchGameBootstrap } from "../services/initialGameBootstrap";
import { withdrawEventPrizeViaApi } from "../services/eventPrizeApi";
import {
  editUsernameViaApi,
  getProfileByIdViaApi,
  readLeaderboardViaApi,
  resolveProfileIdsViaApi,
  updateProfileCustomizationViaApi,
} from "../services/profileApi";
import {
  cancelAutomatchViaApi,
  createEventViaApi,
  disqualifyEventMatchWinnersViaApi,
  joinEventViaApi,
  leaveEventViaApi,
  removeEventParticipantViaApi,
  readEventSnapshotViaApi,
  readProfileEventPrizesViaApi,
  startAutomatchViaApi,
  syncEventStateViaApi,
  toggleEventPrizeSelectionViaApi,
  postponeEventStartViaApi,
} from "../services/gameplayApi";
import { showNotificationBanner } from "../ui/identity/profileUiPort";
import { AuthClient } from "./authClient";
import { AutomatchClient } from "./automatchClient";
import { withAutomatchOperationLock } from "./automatchOperationLock";
import type { ConnectionServices } from "./browserConnectionServices";
import { createConnectionEnvironment } from "./connectionEnvironment";
import { EventClient } from "./eventClient";
import {
  EventUpdatesChannel,
  createEventUpdatesSocketProtocols,
} from "./eventUpdatesChannel";
import { InviteClient } from "./inviteClient";
import { mineRockViaApi } from "../services/miningApi";
import { createMiningClient } from "./miningClient";
import { createNavigationClient } from "./navigationClient";
import { createPollingAuthTokenProvider } from "./pollingAuthTokenProvider";
import { ProfileClient } from "./profileClient";
import { WagerClient } from "./wagerClient";
import { Connection } from "./connectionRuntime";

export function createConnection(services: ConnectionServices) {
  const createSessionGuard = (): (() => boolean) =>
    connection.createSessionGuard();
  const { sessionAuth: auth, storage, ownProfileStore } = services;
  const env = createConnectionEnvironment(services);
  const authClient = new AuthClient(services);
  const getLocalProfileId = () => storage.getProfileId("") || null;
  const getPlayerPresentation = () => {
    const owner = ownProfileStore.confirmedFor(auth.currentUser);
    return {
      emojiId: owner?.emoji ?? services.getPlayersEmojiId(),
      aura: owner?.aura ?? storage.getPlayerEmojiAura("none"),
    };
  };
  const access = {
    ensureAuthenticated: () => authClient.ensureAuthenticated(),
    getUserBoundAuthTokenProvider: (uid?: string) =>
      authClient.getUserBoundAuthTokenProvider(uid),
    getCurrentUser: () => auth.currentUser,
  };
  const navigationClient = createNavigationClient({
    ...env,
    auth: authClient,
    getLoginUid: () => auth.currentUser?.uid ?? null,
    createSessionGuard,
    logError: (...values) => services.console.error(...values),
  });
  const { notifyNavigationGamesChanged } = navigationClient;
  const inviteClient = new InviteClient(services, {
    auth: authClient,
    getPlayerPresentation,
    notifyNavigationGamesChanged,
    createSessionGuard,
  });
  const automatchClient = new AutomatchClient({
    ...access,
    storage,
    getPlayerPresentation,
    notifyNavigationGamesChanged,
    withOperationLock: withAutomatchOperationLock,
    api: { startAutomatchViaApi, cancelAutomatchViaApi },
    seedGameBootstrap: seedAutomatchGameBootstrap,
    now: env.now,
    createOperationId: () => crypto.randomUUID(),
  });
  const profileClient = new ProfileClient({
    ...access,
    getLocalProfileId,
    getVerifiedProfile: () => ownProfileStore.confirmedFor(auth.currentUser),
    saveProfileEdit: services.saveProfileEdit,
    getAuthApiToken: authClient.getAuthApiToken,
    getPlayerRatingSnapshot: (profileId) => {
      const verified = ownProfileStore.profileFor(auth.currentUser);
      if (!verified || (profileId !== undefined && profileId !== verified.id))
        return null;
      try {
        const saved = services.storage.getPlayerRatingSnapshot();
        return saved?.id === verified.id ? saved : null;
      } catch {
        return null;
      }
    },
    getStoredEmojiAura: () =>
      ownProfileStore.profileFor(auth.currentUser)?.aura ??
      services.storage.getPlayerEmojiAura("none"),
    invalidateInitialIdentity,
    api: {
      editUsernameViaApi,
      getProfileByIdViaApi,
      getProfileByLoginIdViaApi: services.getProfileByLoginIdViaApi,
      readLeaderboardViaApi,
      resolveProfileIdsViaApi,
      updateProfileCustomizationViaApi,
    },
    wait: async (milliseconds) => {
      await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
    },
  });
  const miningClient = createMiningClient({
    mineRockViaApi,
    sessionAuth: auth,
    getLocalProfileId,
    getProfileByLoginIdViaApi: services.getProfileByLoginIdViaApi,
    console: services.console,
  });
  const eventClient = new EventClient({
    ...access,
    ...env,
    getLocalProfileId,
    notifyNavigationGamesChanged,
    onAuthStateChanged: (listener) => auth.onAuthStateChanged(listener),
    createPollingAuthTokenProvider: (signal) =>
      createPollingAuthTokenProvider({
        ensureAuthenticated: access.ensureAuthenticated,
        getUserBoundProvider: access.getUserBoundAuthTokenProvider,
        isSessionCurrent: createSessionGuard(),
        ...(signal ? { signal } : {}),
      }),
    getFallbackLoginUid: () => connection.lastLoginUid,
    takeInitialEventBootstrap,
    api: {
      createEventViaApi,
      joinEventViaApi,
      leaveEventViaApi,
      postponeEventStartViaApi,
      removeEventParticipantViaApi,
      disqualifyEventMatchWinnersViaApi,
      syncEventStateViaApi,
      toggleEventPrizeSelectionViaApi,
      readEventSnapshotViaApi,
      readProfileEventPrizesViaApi,
      withdrawEventPrizeViaApi,
    },

    subscribeToEventUpdates: (eventId, onUpdate) => {
      const user = auth.currentUser;
      if (!user) return () => {};
      const channel = new EventUpdatesChannel({
        ...env,
        eventId,
        onUpdate,
        isVisible: env.isForeground,
        getTokenRemainingMs: (token) => auth.getTokenRemainingMs(token),
        getProtocols: async (forceRefresh) => {
          const tokenProvider = authClient.getUserBoundAuthTokenProvider(
            user.uid,
          );
          const token = await tokenProvider(forceRefresh);
          tokenProvider.assertCurrentUser();
          return createEventUpdatesSocketProtocols(token);
        },
        isActive: () => auth.currentUser === user,
        onError: (error) =>
          env.logContextEvent("event.updates.unavailable", {
            eventId,
            error: error instanceof Error ? error.message : String(error),
          }),
      });
      return () => channel.stop();
    },
  });
  const connection: Connection = new Connection(services, {
    authClient,
    profileClient,
    eventClient,
    inviteClient,
    automatchClient,
    notifyNavigationGamesChanged,
    getLocalProfileId,
    getPlayerPresentation,
    addWakeListener: env.addWakeListener,
    logContextEvent: env.logContextEvent,
    createWagerClient: (session) =>
      new WagerClient({
        ...env,
        ...access,
        ...session,
        ...services.wager,
        auth,
        inventory: services.inventory,
        isCurrentAuthUser: (uid) => authClient.isCurrentAuthUser(uid),
        readSettlementProfile: (uid, current, beforeSend) =>
          profileClient.getPlayerProfileWithRetry(uid, current, beforeSend),
        changeObserverCount: (delta) => {
          if (delta === 1)
            services.incrementLifecycleCounter("connectionObservers");
          else services.decrementLifecycleCounter("connectionObservers");
        },
        onInitialWagers: services.didReceiveInitialWagers,
        onReloadRequired: () =>
          showNotificationBanner(
            "Reload to continue wagering",
            "Tap here to reload this page.",
            services.storage.getPlayerEmojiId(1),
            () => services.window.location.reload(),
          ),
        log: (...values) => services.console.log(...values),
        logError: (...values) => services.console.error(...values),
        debug: import.meta.env?.DEV ?? false,
      }),
  });
  return {
    connection,
    authClient,
    profileClient,
    eventClient,
    inviteClient,
    automatchClient,
    navigationClient,
    miningClient,
    matchClient: connection.matchClient,
    wagerClient: connection.wagerClient,
  };
}
