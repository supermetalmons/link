import {
  getWagerState,
  setCurrentWagerMatch,
  setWagerState,
  syncCurrentWagerMatchState,
} from "../game/wagerState";
import {
  applyFrozenMaterialsDelta,
  computeAvailableMaterials,
  getFrozenMaterials,
  getFrozenMaterialsStatus,
  onInventoryOpen,
  setFrozenMaterials,
  setFrozenMaterialsStatus,
} from "../services/wagerMaterialsService";
import { MoveDelivery } from "./moveDelivery";
import { readInviteWagersViaApi } from "../services/inviteWagersApi";
import { getProfileByLoginIdViaApi } from "../services/profileApi";
import type { WagerClientDependencies } from "./wagerClient";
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
  acceptWagerProposalViaApi,
  cancelWagerProposalViaApi,
  createInviteViaApi,
  declineWagerProposalViaApi,
  readWagerFrozenViaApi,
  resolveWagerOutcomeViaApi,
  sendWagerProposalViaApi,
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
const wager: Pick<
  WagerClientDependencies,
  | "wagerStore"
  | "materialStore"
  | "api"
  | "createWagerChannel"
  | "createFrozenPoller"
> = {
  wagerStore: {
    getWagerState,
    setCurrentWagerMatch,
    setWagerState,
    syncCurrentWagerMatchState,
  },
  materialStore: {
    applyFrozenMaterialsDelta,
    computeAvailableMaterials,
    getFrozenMaterials,
    getFrozenMaterialsStatus,
    onInventoryOpen,
    setFrozenMaterials,
    setFrozenMaterialsStatus,
  },
  api: {
    resolveWagerOutcomeViaApi,
    sendWagerProposalViaApi,
    cancelWagerProposalViaApi,
    declineWagerProposalViaApi,
    acceptWagerProposalViaApi,
    readInviteWagersViaApi,
    readWagerFrozenViaApi,
  },
};
export const browserServices = {
  wager,
  MoveDelivery,
  getProfileByLoginIdViaApi,
  createInviteViaApi,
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
