import type { MatchRatingStats } from "@mons/shared/ratings";
import type { PlayerProfile } from "../connection/connectionModels";
import { bindBoardColorChangeHandler } from "../content/boardStyleRuntimePort";
import {
  AssetsSet,
  type BoardStyleSet,
  currentAssetsSet,
  saveBoardPreference,
  setCurrentAssetsSet,
  setCurrentBoardStyleSet,
} from "../content/boardStyles";
import { bindBoardReactionMetadataApi } from "../ui/controls/boardReactionPort";
import { updateShinyCardRatings } from "../ui/shinyCardUiPort";
import type { PlayerMetadataUpdater } from "../utils/playerMetadata";
import { storage } from "../utils/storage";
import { animatedMonsEnabled, setAnimatedMonsPreference } from "./boardImages";
import type { BoardClients } from "./gameConnectionPort";
import { createRenderer } from "./boardRenderer";
import type { WagerSlotLayoutMap } from "./boardWagerModels";
import type { WaitingFrame } from "./boardWaitingAnimation";
import { gameInputRuntime } from "./gameInputPort";

export type BoardRenderer = ReturnType<typeof createRenderer>;

let active: BoardRenderer | null = null;
let waitingHandoff: { inviteId: string; frame: WaitingFrame } | null = null;
let wagerHandler: Parameters<BoardRenderer["setWagerRenderHandler"]>[0] = null;
let initialLayoutRevision = 1;

export function createBoardRenderer(
  clients: BoardClients,
  inviteId: string | null = null,
): BoardRenderer {
  active?.dispose();
  const waitingFrame =
    waitingHandoff?.inviteId === inviteId ? waitingHandoff.frame : null;
  waitingHandoff = null;
  const renderer = createRenderer({
    matchClient: clients.matchClient,
    updatePlayerMetadataWithProfile: clients.updatePlayerMetadataWithProfile,
    waitingFrame,
    initialLayoutRevision,
    onDispose(target, frame, nextRevision) {
      if (active !== renderer) return;
      active = null;
      waitingHandoff = target && frame ? { inviteId: target, frame } : null;
      initialLayoutRevision = nextRevision;
    },
  });
  active = renderer;
  renderer.setWagerRenderHandler(wagerHandler);
  return renderer;
}

export function resetBoardRuntime() {
  active?.dispose();
  if (waitingHandoff) {
    waitingHandoff = null;
    gameInputRuntime.restoreBoardVariantAfterWaitingAnimation();
  }
}

export function setWagerRenderHandler(handler: typeof wagerHandler) {
  wagerHandler = handler;
  active?.setWagerRenderHandler(handler);
}

export function setWagerSlotLayouts(
  layouts: WagerSlotLayoutMap,
  revision: number,
): void;
export function setWagerSlotLayouts(layouts: null): void;
export function setWagerSlotLayouts(
  layouts: WagerSlotLayoutMap | null,
  revision?: number,
) {
  if (layouts && revision !== undefined)
    active?.setWagerSlotLayouts(layouts, revision);
  else active?.setWagerSlotLayouts(null);
}

export const getPlayerUid = () => active?.playerSideMetadata.uid ?? "";
export const getOpponentUid = () => active?.opponentSideMetadata.uid ?? "";
export const isBoardFlipped = () => active?.isFlipped ?? false;
export const hasMonsBoardDisplayAnimationRunning = () =>
  active?.hasMonsBoardDisplayAnimationRunning() ?? false;
export const getPlayersEmojiId = () =>
  active?.getPlayersEmojiId() ?? storage.getPlayerEmojiId(1);
export function refreshPlayerRatings(...players: MatchRatingStats[]) {
  active?.recalculateDisplayNames();
  for (const player of players) updateShinyCardRatings(player);
}

bindBoardReactionMetadataApi({
  showVoiceReactionText: (text, opponent) =>
    active?.showVoiceReactionText(text, opponent),
  isMetadataSideDisplayedAtOpponentSlot: (opponent) =>
    active?.isMetadataSideDisplayedAtOpponentSlot(opponent) ?? opponent,
  getPlayerUid,
  getOpponentUid,
});
bindBoardColorChangeHandler(() => active?.didToggleBoardColors());

export function setupLoggedInPlayerProfile(
  profile: PlayerProfile,
  loginId: string,
  updatePlayerMetadataWithProfile: PlayerMetadataUpdater,
) {
  if (gameInputRuntime.isWatchOnly) return;
  const renderer = active;
  if (!renderer) {
    updatePlayerMetadataWithProfile(profile, loginId, true, () => {});
    return;
  }
  setupPlayerId(loginId, false);
  renderer.didGetPlayerProfile(profile, loginId, true);
}

export const didGetPlayerProfile: BoardRenderer["didGetPlayerProfile"] = (
  ...args
) => active?.didGetPlayerProfile(...args);
export const setupPlayerId: BoardRenderer["setupPlayerId"] = (...args) => {
  if (!active) return;
  const hasBothPlayers =
    active.playerSideMetadata.uid && active.opponentSideMetadata.uid;
  if (
    gameInputRuntime.isOnlineGame &&
    (gameInputRuntime.boardViewMode === "historicalView" ||
      (gameInputRuntime.boardViewMode === "activeLive" && hasBothPlayers))
  )
    return;
  active.setupPlayerId(...args);
};
export const updateEmojiAndAuraIfNeeded: BoardRenderer["updateEmojiAndAuraIfNeeded"] =
  (...args) => active?.updateEmojiAndAuraIfNeeded(...args);
export const didClickAndChangePlayerEmoji: BoardRenderer["didClickAndChangePlayerEmoji"] =
  (...args) => active?.didClickAndChangePlayerEmoji(...args);
export const applyInviteBotButtonLayout: BoardRenderer["applyInviteBotButtonLayout"] =
  (...args) => active?.applyInviteBotButtonLayout(...args);
export const openBoardPlayerInfoProfile: BoardRenderer["openBoardPlayerInfoProfile"] =
  (...args) => active?.openBoardPlayerInfoProfile(...args);

export async function didUpdateIdCardMons() {
  if (!gameInputRuntime.isWatchOnly && animatedMonsEnabled())
    await active?.didToggleItemsStyleSet(true);
}

export function setBoardStyleSet(styleSet: BoardStyleSet) {
  if (setCurrentBoardStyleSet(styleSet)) {
    active?.refreshBoardAfterStyleChange();
  }
}

export function setItemsStyleSet(set: AssetsSet, doNotStore: boolean = false) {
  const didAssetsSetChange = currentAssetsSet !== set;
  const didAnimatedSpritesChange = animatedMonsEnabled();
  if (didAssetsSetChange || !doNotStore) {
    setCurrentAssetsSet(set);
  }
  setAnimatedMonsPreference(false);
  if (!doNotStore) {
    saveBoardPreference(() =>
      storage.setIsExperimentingWithSprites(animatedMonsEnabled()),
    );
  }
  if (didAssetsSetChange || didAnimatedSpritesChange) {
    active?.refreshBoardAfterStyleChange();
  }
}

export function setAnimatedMonsEnabled(
  enabled: boolean,
  doNotStore: boolean = false,
) {
  const didAnimatedSpritesChange = animatedMonsEnabled() !== enabled;
  setAnimatedMonsPreference(enabled);
  if (!doNotStore) {
    saveBoardPreference(() =>
      storage.setIsExperimentingWithSprites(animatedMonsEnabled()),
    );
  }
  if (didAnimatedSpritesChange) {
    active?.refreshBoardAfterStyleChange();
  }
}
