import { rocksMiningService } from "../services/rocksMiningService";
import { sessionAuth } from "../session/sessionAuth";
import {
  peekInitialIdentity,
  wasInitialIdentityConsumed,
} from "../services/initialIdentityBootstrap";
import {
  didFindInviteThatCanBeJoined,
  didReceiveInviteReactionUpdate,
  didReceiveMatchUpdates,
  didReceiveInitialWagers,
  didReceiveMatchPresentationUpdate,
  didRecoverInviteReactions,
  didRecoverMyMatch,
  enterWatchOnlyMode,
  didFindYourOwnInviteThatNobodyJoined,
  didReceiveRematchesSeriesEndIndicator,
  didDiscoverExistingRematchProposalWaitingForResponse,
  didJustCreateRematchProposalSuccessfully,
  failedToCreateRematchProposal,
  didUpdateRematchSeriesMetadata,
  setGameLoadStatus,
} from "../game/gameController";
import {
  getPlayersEmojiId,
  didGetPlayerProfile,
  setupPlayerId,
} from "../game/board";
import { storage } from "../utils/storage";
import { generateNewInviteId } from "../utils/misc";
import {
  claimMatchVictoryByTimerViaApi,
  endRematchViaApi,
  ensureMatchViaApi,
  joinInviteViaApi,
  readInviteRoleViaApi,
  startMatchTimerViaApi,
  surrenderMatchViaApi,
  submitMoveViaApi,
  updateRatingsViaApi,
  proposeRematchViaApi,
  readMatchSnapshotViaApi,
} from "../services/gameplayApi";
import { profilesForUids } from "../utils/playerMetadataCache";
import {
  getCurrentRouteState,
  getCurrentViewUrl,
} from "../navigation/routeState";
import {
  decrementLifecycleCounter,
  incrementLifecycleCounter,
} from "../lifecycle/lifecycleDiagnostics";
import { InviteReactionChannel } from "./inviteReactionChannel";
import { InviteMetadataChannel } from "./inviteMetadataChannel";
import { MatchSyncChannel } from "./matchSyncChannel";
import { readGameBootstrapViaApi } from "../services/gameBootstrapApi";
import { takeInitialGameBootstrap } from "../services/initialGameBootstrap";
import { readMatchSyncViaApi } from "../services/matchSyncApi";
import { readInviteMetadataViaApi } from "../services/inviteMetadataApi";
import {
  readMatchPresentationViaApi,
  updateMatchPresentationViaApi,
} from "../services/matchPresentationApi";
import { transition, transitionToHome } from "../session/sessionTransitionPort";
export const browserServices = {
  rocksMiningService,
  InviteMetadataChannel,
  InviteReactionChannel,
  MatchSyncChannel,
  claimMatchVictoryByTimerViaApi,
  decrementLifecycleCounter,
  didDiscoverExistingRematchProposalWaitingForResponse,
  setGameLoadStatus,
  didFindInviteThatCanBeJoined,
  didFindYourOwnInviteThatNobodyJoined,
  didGetPlayerProfile,
  didJustCreateRematchProposalSuccessfully,
  didReceiveInitialWagers,
  didReceiveInviteReactionUpdate,
  didReceiveMatchPresentationUpdate,
  didReceiveMatchUpdates,
  didReceiveRematchesSeriesEndIndicator,
  didRecoverInviteReactions,
  didRecoverMyMatch,
  didUpdateRematchSeriesMetadata,
  endRematchViaApi,
  ensureMatchViaApi,
  enterWatchOnlyMode,
  failedToCreateRematchProposal,
  generateNewInviteId,
  getCurrentRouteState,
  getCurrentViewUrl,
  getPlayersEmojiId,
  incrementLifecycleCounter,
  joinInviteViaApi,
  peekInitialIdentity,
  profilesForUids,
  proposeRematchViaApi,
  readGameBootstrapViaApi,
  readInviteMetadataViaApi,
  readInviteRoleViaApi,
  readMatchPresentationViaApi,
  readMatchSnapshotViaApi,
  readMatchSyncViaApi,
  sessionAuth,
  setupPlayerId,
  startMatchTimerViaApi,
  storage,
  submitMoveViaApi,
  surrenderMatchViaApi,
  takeInitialGameBootstrap,
  transition,
  transitionToHome,
  updateMatchPresentationViaApi,
  updateRatingsViaApi,
  wasInitialIdentityConsumed,
  console,
  get window() {
    return globalThis.window;
  },
  get navigator() {
    return globalThis.navigator;
  },
  get document() {
    return globalThis.document;
  },
  createSocket: (url: string, protocols?: string[]) =>
    new WebSocket(url, protocols),
  setTimer: (callback: () => void, delayMs: number) =>
    setTimeout(callback, delayMs),
  clearTimer: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
};
export type ConnectionServices = typeof browserServices;
