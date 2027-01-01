import {
  withMonSelection,
  withStickerSelection,
  isAura,
  isStickerSlot,
  PROFILE_STICKER_CATALOG,
  type EmojiId,
  type ProfileAppearance,
} from "@mons/shared/appearance";
import type { Aura } from "@mons/shared/appearance";
import { emojis, swagpackStart } from "../content/emojis";
import { storage } from "../utils/storage";
import type { PlayerProfile } from "../connection/connectionModels";
import {
  getOwnProfilePresentation,
  ownProfileStore,
  type ProfileEdit,
} from "../connection/ownProfileStore";
import {
  MonType,
  getDefaultMonsSelection,
  getMonsSelection,
  royalAguapwoshiDrainerIndex,
} from "../utils/namedMons";
import type { ProfileClient } from "../connection/profileClient";
import {
  bindShinyCardUi,
  type ActiveInventoryItemSelection,
} from "./shinyCardUiPort";
import {
  ProfileScopedUndoHistory,
  createMonCardEdit,
  createStickerCardEdit,
  type ShinyCardChange,
  getShinyCardUndoEntry,
  getShinyCardUndoUpdateSource,
  isInventoryEmojiId,
  type ShinyCardEdit,
  type ShinyCardUndoEntry,
  type ShinyCardUpdateSource,
} from "./shinyCardModels";
import { ShinyCardSession } from "./shinyCardSession";

const defaultCardBgIndex = 30;
const INVENTORY_ONLY_BG_ID = 100;
const INVENTORY_ONLY_STICKER_TYPE = "big-mon-top-right";
const INVENTORY_ONLY_STICKER_NAME = "gate";
const stickerSlots = Object.keys(PROFILE_STICKER_CATALOG).filter(isStickerSlot);
const monSlots = Object.values(MonType);
type UpdateSource = ShinyCardUpdateSource;

const getCurrentProfileId = (): string | null =>
  storage.getProfileId("").trim() || null;

function getOwnAppearance(
  profileId = getCurrentProfileId(),
): ProfileAppearance {
  return (
    getOwnProfilePresentation(profileId) ?? {
      emoji: storage.getPlayerEmojiId(1),
      aura: storage.getPlayerEmojiAura("none"),
      cardBackgroundId: storage.getCardBackgroundId(defaultCardBgIndex),
      cardSubtitleId: storage.getCardSubtitleId(0),
      profileCounter: storage.getProfileCounter("gp"),
      profileMons: storage.getProfileMons(null),
      cardStickers: storage.getCardStickers({}),
    }
  );
}

function changedCardValues(
  profileId: string,
  before: ProfileAppearance,
  next: ProfileAppearance,
) {
  const changes: ShinyCardChange[] = [];
  if (before.emoji !== next.emoji || before.aura !== next.aura)
    changes.push({
      contentType: "emojiAndAura",
      value: { emojiId: next.emoji, aura: next.aura },
    });
  if (before.cardBackgroundId !== next.cardBackgroundId)
    changes.push({ contentType: "bg", value: next.cardBackgroundId });
  if (before.cardSubtitleId !== next.cardSubtitleId)
    changes.push({ contentType: "subtitle", value: next.cardSubtitleId });
  if (before.profileCounter !== next.profileCounter)
    changes.push({ contentType: "profileCounter", value: next.profileCounter });
  if (before.cardStickers !== next.cardStickers) {
    for (const slot of stickerSlots) {
      if (before.cardStickers[slot] !== next.cardStickers[slot])
        changes.push(
          createStickerCardEdit(slot, before.cardStickers, next.cardStickers),
        );
    }
  }
  if (before.profileMons !== next.profileMons) {
    const oldMons = before.profileMons ?? getDefaultMonsSelection(profileId);
    const newMons = next.profileMons ?? getDefaultMonsSelection(profileId);
    for (const type of monSlots) {
      if (oldMons[type] !== newMons[type])
        changes.push(createMonCardEdit(type, oldMons, newMons));
    }
  }
  return changes;
}

function editedCardFields(edit: ProfileEdit): ShinyCardChange["contentType"][] {
  switch (edit.field) {
    case "username":
      return [];
    case "cardBackgroundId":
      return ["bg"];
    case "cardSubtitleId":
      return ["subtitle"];
    case "profileMons":
      return edit.slot ? [edit.slot] : monSlots;
    case "cardStickers":
      return edit.slot ? [edit.slot] : stickerSlots;
    default:
      return [edit.field];
  }
}

const isInventoryOnlyEmojiId = (
  emojiId: EmojiId | null | undefined,
): boolean => {
  return isInventoryEmojiId(emojiId, swagpackStart);
};

const getActiveInventoryItemSelection = (
  profile = getOwnAppearance(),
): ActiveInventoryItemSelection => {
  const specialIds = new Set<number>();
  if (profile.profileMons?.drainer === royalAguapwoshiDrainerIndex)
    specialIds.add(0);
  if (profile.cardBackgroundId === INVENTORY_ONLY_BG_ID) specialIds.add(1);
  if (
    profile.cardStickers[INVENTORY_ONLY_STICKER_TYPE] ===
    INVENTORY_ONLY_STICKER_NAME
  )
    specialIds.add(2);
  return {
    avatarId: isInventoryOnlyEmojiId(profile.emoji)
      ? profile.emoji - swagpackStart
      : null,
    specialIds,
  };
};

const getUndoUpdateSource = (entry: ShinyCardUndoEntry): UpdateSource => {
  return getShinyCardUndoUpdateSource(entry, {
    inventoryEmojiStartId: swagpackStart,
    inventoryBackgroundId: INVENTORY_ONLY_BG_ID,
    inventoryDrainerId: royalAguapwoshiDrainerIndex,
    inventoryStickerType: INVENTORY_ONLY_STICKER_TYPE,
    inventoryStickerName: INVENTORY_ONLY_STICKER_NAME,
  });
};

export function installShinyCard(
  profileClient: Pick<
    ProfileClient,
    | "updateProfileCounter"
    | "updateCardBackgroundId"
    | "updateCardSubtitleId"
    | "updateProfileMons"
    | "updateCardStickers"
  >,
  board: {
    didClickAndChangePlayerEmoji(
      newId: EmojiId,
      newEmojiUrl: string,
      aura?: Aura,
    ): void;
    didUpdateIdCardMons(): Promise<void>;
  },
) {
  const undoHistory = new ProfileScopedUndoHistory();
  let activeSession: ShinyCardSession | null = null;

  const synchronizeUndoQueueWithCurrentProfile = (): string | null =>
    undoHistory.synchronize(getCurrentProfileId());

  const getOwnSession = (): ShinyCardSession | null =>
    activeSession &&
    !activeSession.isOtherPlayer &&
    activeSession.ownerProfileId === getCurrentProfileId()
      ? activeSession
      : null;

  const unsubscribe = ownProfileStore.subscribe(
    (next, previous, source, failedEdit) => {
      if (!next) {
        undoHistory.synchronize(null);
        return;
      }
      if (next.id !== getCurrentProfileId()) return;
      undoHistory.synchronize(next.id);
      if (next === previous && !failedEdit) return;
      const session = getOwnSession();
      if (!session && source === "preview") return;
      const before =
        session?.displayedAppearance ??
        (previous?.id === next.id ? previous : undefined);
      const changes =
        before && next !== previous
          ? changedCardValues(next.id, before, next)
          : [];
      if (source !== "preview") {
        const fields = changes.map(({ contentType }) => contentType);
        if (failedEdit) fields.push(...editedCardFields(failedEdit));
        undoHistory.discard(...fields);
      }
      if (session) {
        for (const change of changes) session.applyPresentationChange(change);
        session.updateUndoButton();
      }
    },
  );

  const showShinyCard = async (
    profile: PlayerProfile | null,
    displayName: string,
    isOtherPlayer: boolean,
  ): Promise<void> => {
    if (
      isOtherPlayer &&
      profile !== null &&
      activeSession?.isOtherPlayer &&
      activeSession.profile?.id === profile.id
    ) {
      hideShinyCard();
      return;
    }
    if (isOtherPlayer && !profile) return;

    hideShinyCard();
    const ownerProfileId = getCurrentProfileId();
    if (!isOtherPlayer) undoHistory.synchronize(ownerProfileId);

    const session = new ShinyCardSession({
      profile,
      displayName,
      isOtherPlayer,
      ownerProfileId,
      appearance:
        isOtherPlayer && profile ? profile : getOwnAppearance(ownerProfileId),
      onUpdateContent: (edit) => {
        if (getOwnSession() === session) updateContent(edit);
      },
      onUndo: () => {
        if (getOwnSession() === session) undoLastEdit();
      },
      getUndoSize: () => {
        synchronizeUndoQueueWithCurrentProfile();
        return undoHistory.size;
      },
      onMonsChanged: () => {
        if (
          getOwnSession() === session &&
          !getOwnProfilePresentation(ownerProfileId)
        )
          void board.didUpdateIdCardMons();
      },
      onDispose: (disposedSession) => {
        if (activeSession !== disposedSession) return;
        activeSession = null;
      },
    });
    activeSession = session;
    try {
      session.mount();
    } catch (error) {
      session.dispose();
      throw error;
    }
  };

  const hideShinyCard = (): void => {
    activeSession?.dispose();
  };

  const updateShinyCardDisplayName = (displayName: string): void => {
    getOwnSession()?.updateDisplayName(displayName);
  };

  function updateContent(
    edit: ShinyCardEdit,
    source: UpdateSource = "default",
  ): void {
    const updateProfileId = getCurrentProfileId();
    const profile = getOwnProfilePresentation(updateProfileId);
    const session = getOwnSession();
    if (!submitEdit(edit, source, profile)) return;
    const undoEntry = getShinyCardUndoEntry(edit);
    if (undoEntry)
      undoHistory.enqueue(updateProfileId, getCurrentProfileId(), undoEntry);
    if (!profile && session && getOwnSession() === session) {
      session.applyPresentationChange(edit);
    }
    updateUndoButton();
  }

  function submitEdit(
    edit: ShinyCardEdit,
    source: UpdateSource,
    profile: ProfileAppearance | undefined,
  ): boolean {
    const { contentType, value: newId } = edit;
    switch (contentType) {
      case "profileCounter":
        if (!profile) storage.setProfileCounter(newId);
        profileClient.updateProfileCounter(newId);
        break;
      case "emojiAndAura": {
        const nextEmojiId = newId.emojiId;
        const nextAura = newId.aura;
        if (
          source !== "inventory" &&
          (isInventoryOnlyEmojiId(nextEmojiId) || nextAura === "rainbow")
        ) {
          return false;
        }
        if (!profile) storage.setPlayerEmojiAura(nextAura);
        board.didClickAndChangePlayerEmoji(
          nextEmojiId,
          emojis.getEmojiUrl(nextEmojiId),
          nextAura,
        );
        break;
      }
      case "bg":
        if (source !== "inventory" && newId === INVENTORY_ONLY_BG_ID)
          return false;
        if (!profile) storage.setCardBackgroundId(newId);
        profileClient.updateCardBackgroundId(newId);
        break;
      case "subtitle":
        if (!profile) storage.setCardSubtitleId(newId);
        profileClient.updateCardSubtitleId(newId);
        break;
      case MonType.DEMON:
      case MonType.ANGEL:
      case MonType.DRAINER:
      case MonType.SPIRIT:
      case MonType.MYSTIC: {
        if (
          contentType === MonType.DRAINER &&
          source !== "inventory" &&
          newId === royalAguapwoshiDrainerIndex
        ) {
          return false;
        }
        const selection = withMonSelection(
          getMonsSelection(false, null),
          contentType,
          newId,
        );
        if (!profile) storage.setProfileMons(selection);
        profileClient.updateProfileMons(selection, contentType);
        break;
      }
      case "big-mon-top-right":
      case "bottom-left":
      case "bottom-right":
      case "mana":
      case "middle-left":
      case "middle-right":
      case "mini-logo":
      case "type-logo": {
        if (
          source !== "inventory" &&
          contentType === INVENTORY_ONLY_STICKER_TYPE &&
          newId === INVENTORY_ONLY_STICKER_NAME
        ) {
          return false;
        }
        const updatedStickers = withStickerSelection(
          profile?.cardStickers ?? storage.getCardStickers({}),
          contentType,
          newId,
        );
        if (!profile) storage.setCardStickers(updatedStickers);
        profileClient.updateCardStickers(updatedStickers, contentType);
        break;
      }
      default: {
        const unhandled: never = contentType;
        void unhandled;
        return false;
      }
    }
    return true;
  }

  function updateUndoButton(): void {
    synchronizeUndoQueueWithCurrentProfile();
    getOwnSession()?.updateUndoButton();
  }

  function undoLastEdit(): void {
    const entry = undoHistory.pop(synchronizeUndoQueueWithCurrentProfile());
    if (entry) {
      updateContent(
        { ...entry, undo: { kind: "skip" } },
        getUndoUpdateSource(entry),
      );
    }
    updateUndoButton();
  }

  function setOwnershipVerifiedSpecialItem(id: number) {
    switch (id) {
      case 0: {
        if (royalAguapwoshiDrainerIndex < 0) {
          break;
        }
        const ownDrainerIndex = getMonsSelection(false, null).drainer;
        updateContent(
          {
            contentType: MonType.DRAINER,
            value: royalAguapwoshiDrainerIndex,
            undo: { kind: "record", value: ownDrainerIndex },
          },
          "inventory",
        );
        if (!getOwnProfilePresentation(getCurrentProfileId()))
          void board.didUpdateIdCardMons();
        break;
      }
      case 1:
        updateContent(
          {
            contentType: "bg",
            value: INVENTORY_ONLY_BG_ID,
            undo: {
              kind: "record",
              value: getOwnAppearance().cardBackgroundId,
            },
          },
          "inventory",
        );
        break;
      case 2: {
        const type = INVENTORY_ONLY_STICKER_TYPE;
        const currentSticker = getOwnAppearance().cardStickers[type];
        updateContent(
          {
            contentType: type,
            value: INVENTORY_ONLY_STICKER_NAME,
            undo: { kind: "record", value: currentSticker },
          },
          "inventory",
        );
        break;
      }
    }
  }

  function setOwnershipVerifiedIdCardEmoji(id: number, aura: Aura) {
    if (!isInventoryOnlyEmojiId(id) || !isAura(aura)) {
      return;
    }
    const { emoji: oldEmojiId, aura: oldAura } = getOwnAppearance();
    updateContent(
      {
        contentType: "emojiAndAura",
        value: { emojiId: id, aura },
        undo: { kind: "record", value: { emojiId: oldEmojiId, aura: oldAura } },
      },
      "inventory",
    );
  }

  return bindShinyCardUi({
    isVisible: () => activeSession !== null,
    dispose() {
      unsubscribe();
      hideShinyCard();
    },
    show: showShinyCard,
    hide: hideShinyCard,
    updateDisplayName: updateShinyCardDisplayName,
    updateRatings: (stats) => activeSession?.updateRatings(stats),
    replaceBoardProfile(previous, profile, displayName) {
      if (
        activeSession?.isOtherPlayer &&
        activeSession.profile === previous &&
        previous.id !== profile.id
      )
        void showShinyCard(profile, displayName, true);
    },
    getActiveInventoryItemSelection,
    setOwnershipVerifiedSpecialItem,
    setOwnershipVerifiedIdCardEmoji,
  });
}
