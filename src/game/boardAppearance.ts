import type { Aura, EmojiId } from "@mons/shared/appearance";
import type { PlayerMetadata } from "../utils/playerMetadata";
import type { PlayerProfile } from "../connection/connectionModels";
import type { GameInputRuntime } from "./gameInputPort";

type Appearance = {
  readonly playerSideMetadata: PlayerMetadata;
  readonly opponentSideMetadata: PlayerMetadata;
  gameInputRuntime: Pick<
    GameInputRuntime,
    | "isWatchOnly"
    | "isOnlineGame"
    | "isGameWithBot"
    | "getDisplayedMatchPresentation"
  >;
  storage: Pick<
    typeof import("../utils/storage").storage,
    "getPlayerEmojiAura" | "getPlayerEmojiId"
  >;
  emojis: Pick<
    typeof import("../content/emojis").emojis,
    "pc" | "getEmojiUrl" | "getRandomEmojiUrlOtherThan"
  >;
  slotIsOpponentForMetadataSide(opponent: boolean): boolean;
  showRaibowAura(visible: boolean, url: string, opponent: boolean): void;
};

type AvatarRenderer<Element> = Appearance & {
  readonly playerAvatar: Element | undefined;
  readonly opponentAvatar: Element | undefined;
  readonly playerAvatarPlaceholder: Element | undefined;
  readonly opponentAvatarPlaceholder: Element | undefined;
  readonly doNotShowPlayerAvatarPlaceholderAgain: boolean;
  readonly doNotShowOpponentAvatarPlaceholderAgain: boolean;
  SVG: {
    setImageUrl(target: Element, url: string): void;
    setImage(target: Element, image: string): void;
    setHidden(target: Element, hidden: boolean): void;
  };
  clearMetadata(opponent: boolean): void;
  preparePlayerInfo(): void;
  updateAuraForAvatarElement(opponent: boolean, element: Element): void;
};

export function createBoardAvatars<
  Element extends Pick<
    SVGElement,
    "getAttribute" | "getAttributeNS" | "setAttribute"
  >,
>(deps: AvatarRenderer<Element>) {
  const {
    gameInputRuntime,
    storage,
    emojis,
    slotIsOpponentForMetadataSide,
    showRaibowAura,
    SVG,
    updateAuraForAvatarElement,
  } = deps;
  let localHumanSeriesOpponentEmojiId: EmojiId | null = null;
  function resetLocalHumanSeriesOpponentAvatar() {
    localHumanSeriesOpponentEmojiId = null;
  }
  function syncAvatarForCurrentMetadata(
    opponent: boolean,
    revealIfPossible: boolean = false,
  ) {
    const slotIsOpponent = slotIsOpponentForMetadataSide(opponent);
    const avatar = slotIsOpponent ? deps.opponentAvatar : deps.playerAvatar;
    const placeholder = slotIsOpponent
      ? deps.opponentAvatarPlaceholder
      : deps.playerAvatarPlaceholder;
    const metadata = opponent
      ? deps.opponentSideMetadata
      : deps.playerSideMetadata;
    if (!avatar) {
      return;
    }
    const getAvatarHref = (target: Element) => {
      const hrefByNamespace = target.getAttributeNS(
        "http://www.w3.org/1999/xlink",
        "href",
      );
      if (hrefByNamespace !== null) {
        return hrefByNamespace;
      }
      return target.getAttribute("href") ?? "";
    };
    const setAvatarUrlIfNeeded = (target: Element, url: string) => {
      if (getAvatarHref(target) === url) {
        return false;
      }
      SVG.setImageUrl(target, url);
      return true;
    };
    const setAvatarBotIfNeeded = (target: Element) => {
      const nextHref = `data:image/webp;base64,${emojis.pc}`;
      if (getAvatarHref(target) === nextHref) {
        return false;
      }
      SVG.setImage(target, emojis.pc);
      return true;
    };
    const setHiddenIfNeeded = (
      target: Element | undefined,
      hidden: boolean,
    ) => {
      if (!target) {
        return false;
      }
      const isHidden = target.getAttribute("display") === "none";
      if (isHidden === hidden) {
        return false;
      }
      SVG.setHidden(target, hidden);
      return true;
    };
    const setAuraVisibilityIfNeeded = (
      target: Element,
      auraVisible: boolean,
    ) => {
      const nextValue = auraVisible ? "1" : "0";
      const currentValue = target.getAttribute("data-aura-visible") ?? "";
      if (currentValue === nextValue) {
        return false;
      }
      target.setAttribute("data-aura-visible", nextValue);
      return true;
    };
    const avatarIsHidden = avatar.getAttribute("display") === "none";
    const placeholderIsHidden = placeholder
      ? placeholder.getAttribute("display") === "none"
      : true;
    const keepHiddenState =
      !revealIfPossible && avatarIsHidden && placeholderIsHidden;
    if (opponent && gameInputRuntime.isGameWithBot) {
      const didSetBotImage = setAvatarBotIfNeeded(avatar);
      let didChangeVisibility = false;
      if (!keepHiddenState) {
        didChangeVisibility = setHiddenIfNeeded(avatar, false);
        if (placeholder) {
          didChangeVisibility =
            setHiddenIfNeeded(placeholder, true) || didChangeVisibility;
        }
      }
      const didUpdateAuraVisibility = setAuraVisibilityIfNeeded(avatar, false);
      showRaibowAura(false, emojis.pc, slotIsOpponent);
      if (didSetBotImage || didChangeVisibility || didUpdateAuraVisibility) {
        try {
          updateAuraForAvatarElement(slotIsOpponent, avatar);
        } catch {}
      }
      return;
    }

    const presentation = gameInputRuntime.getDisplayedMatchPresentation(
      metadata.uid,
    );
    if (presentation) {
      metadata.emojiId = presentation.emojiId;
      metadata.aura = presentation.aura;
    }
    let emojiId = metadata.emojiId;
    let aura =
      metadata.aura ??
      (!opponent && !gameInputRuntime.isWatchOnly
        ? storage.getPlayerEmojiAura("none")
        : "none");
    if (!opponent && !gameInputRuntime.isWatchOnly && emojiId === null) {
      const storedEmojiId = storage.getPlayerEmojiId(null);
      if (storedEmojiId !== null) {
        emojiId = storedEmojiId;
        metadata.emojiId = storedEmojiId;
      }
      if (aura === "none") {
        aura = storage.getPlayerEmojiAura("none");
        metadata.aura = aura;
      }
    }
    if (
      opponent &&
      !gameInputRuntime.isOnlineGame &&
      !gameInputRuntime.isGameWithBot &&
      emojiId === null
    ) {
      if (localHumanSeriesOpponentEmojiId === null) {
        const [fallbackEmojiId] = emojis.getRandomEmojiUrlOtherThan(
          deps.playerSideMetadata.emojiId,
          true,
        );
        localHumanSeriesOpponentEmojiId = fallbackEmojiId;
      }
      emojiId = localHumanSeriesOpponentEmojiId;
      metadata.emojiId = localHumanSeriesOpponentEmojiId;
    }
    if (
      opponent &&
      !gameInputRuntime.isOnlineGame &&
      !gameInputRuntime.isGameWithBot &&
      emojiId !== null
    ) {
      localHumanSeriesOpponentEmojiId = emojiId;
    }

    const emojiUrl = emojiId !== null ? emojis.getEmojiUrl(emojiId) || "" : "";
    if (emojiUrl !== "") {
      const didSetEmojiImage = setAvatarUrlIfNeeded(avatar, emojiUrl);
      let didChangeVisibility = false;
      if (!keepHiddenState) {
        didChangeVisibility = setHiddenIfNeeded(avatar, false);
        if (placeholder) {
          didChangeVisibility =
            setHiddenIfNeeded(placeholder, true) || didChangeVisibility;
        }
      }
      const auraVisible = aura === "rainbow" && !keepHiddenState;
      const didUpdateAuraVisibility = setAuraVisibilityIfNeeded(
        avatar,
        auraVisible,
      );
      showRaibowAura(auraVisible, emojiUrl, slotIsOpponent);
      if (didSetEmojiImage || didChangeVisibility || didUpdateAuraVisibility) {
        try {
          updateAuraForAvatarElement(slotIsOpponent, avatar);
        } catch {}
      }
      return;
    }

    const didClearAvatarImage = setAvatarUrlIfNeeded(avatar, "");
    let didChangeVisibility = false;
    if (!keepHiddenState) {
      didChangeVisibility = setHiddenIfNeeded(avatar, true);
      if (placeholder) {
        didChangeVisibility =
          setHiddenIfNeeded(placeholder, false) || didChangeVisibility;
      }
    }
    const didUpdateAuraVisibility = setAuraVisibilityIfNeeded(avatar, false);
    showRaibowAura(false, "", slotIsOpponent);
    if (didClearAvatarImage || didChangeVisibility || didUpdateAuraVisibility) {
      try {
        updateAuraForAvatarElement(slotIsOpponent, avatar);
      } catch {}
    }
  }
  function hide() {
    if (deps.opponentAvatar && deps.playerAvatar) {
      SVG.setHidden(deps.opponentAvatar, true);
      SVG.setHidden(deps.playerAvatar, true);
      try {
        const opponentUrl =
          emojis.getEmojiUrl(deps.opponentSideMetadata.emojiId) || "";
        const playerUrl =
          emojis.getEmojiUrl(deps.playerSideMetadata.emojiId) || "";
        showRaibowAura(false, opponentUrl, true);
        showRaibowAura(false, playerUrl, false);
      } catch {}
    }

    if (deps.playerAvatarPlaceholder && deps.opponentAvatarPlaceholder) {
      SVG.setHidden(deps.playerAvatarPlaceholder, true);
      SVG.setHidden(deps.opponentAvatarPlaceholder, true);
    }
  }
  function show() {
    syncAvatarForCurrentMetadata(false, true);
    syncAvatarForCurrentMetadata(true, true);
  }
  function reset() {
    if (gameInputRuntime.isWatchOnly) deps.clearMetadata(false);
    deps.clearMetadata(true);
    deps.preparePlayerInfo();
    if (deps.opponentAvatar && deps.playerAvatar) {
      SVG.setHidden(deps.opponentAvatar, false);
      SVG.setHidden(deps.playerAvatar, false);
      try {
        const playerUrl =
          emojis.getEmojiUrl(deps.playerSideMetadata.emojiId) || "";
        const opponentUrl =
          emojis.getEmojiUrl(deps.opponentSideMetadata.emojiId) || "";
        const playerAuraVisible =
          (deps.playerSideMetadata.aura ??
            (!gameInputRuntime.isWatchOnly
              ? storage.getPlayerEmojiAura("none")
              : "")) === "rainbow";
        const opponentAuraVisible =
          (deps.opponentSideMetadata.aura ?? "none") === "rainbow";
        showRaibowAura(playerAuraVisible && playerUrl !== "", playerUrl, false);
        showRaibowAura(
          opponentAuraVisible && opponentUrl !== "",
          opponentUrl,
          true,
        );
        updateAuraForAvatarElement(false, deps.playerAvatar);
        updateAuraForAvatarElement(true, deps.opponentAvatar);
      } catch {}
    }

    if (deps.playerAvatarPlaceholder && deps.opponentAvatarPlaceholder) {
      if (!deps.doNotShowPlayerAvatarPlaceholderAgain) {
        SVG.setHidden(deps.playerAvatarPlaceholder, false);
      }

      if (!deps.doNotShowOpponentAvatarPlaceholderAgain) {
        SVG.setHidden(deps.opponentAvatarPlaceholder, false);
      }
    }
  }
  return {
    hide,
    show,
    reset,
    syncAvatarForCurrentMetadata,
    resetLocalHumanSeriesOpponentAvatar,
  };
}

type AppearanceController = Appearance & {
  recalculateDisplayNames(): void;
  updateWagerPlayerUids(player: string, opponent: string): void;
  updatePlayerMetadataWithProfile: typeof import("../utils/playerMetadata").updatePlayerMetadataWithProfile;
  syncAvatarForCurrentMetadata(opponent: boolean): void;
};

export function createBoardAppearance(deps: AppearanceController) {
  const {
    gameInputRuntime,
    storage,
    emojis,
    slotIsOpponentForMetadataSide,
    showRaibowAura,
    syncAvatarForCurrentMetadata,
    recalculateDisplayNames,
    updatePlayerMetadataWithProfile,
    updateWagerPlayerUids,
  } = deps;
  function getPlayersEmojiId(): number {
    return deps.playerSideMetadata.emojiId ?? 1;
  }
  function updateEmojiAndAuraIfNeeded(
    newEmojiId: EmojiId,
    aura: Aura | undefined,
    isOpponentSide: boolean,
  ) {
    const targetMetadata = isOpponentSide
      ? deps.opponentSideMetadata
      : deps.playerSideMetadata;
    const presentation = gameInputRuntime.getDisplayedMatchPresentation(
      targetMetadata.uid,
    );
    const currentId = targetMetadata.emojiId;
    const nextId = presentation ? presentation.emojiId : newEmojiId;
    const newAura =
      presentation?.aura ??
      aura ??
      (!isOpponentSide && !gameInputRuntime.isWatchOnly
        ? storage.getPlayerEmojiAura("none")
        : "none");
    const currentAura = targetMetadata.aura ?? "none";
    if (currentId === nextId && currentAura === newAura) {
      syncAvatarForCurrentMetadata(isOpponentSide);
      return;
    }
    targetMetadata.emojiId = nextId;
    targetMetadata.aura = newAura;
    syncAvatarForCurrentMetadata(isOpponentSide);
  }
  function didGetPlayerProfile(
    profile: PlayerProfile,
    loginId: string,
    own: boolean,
  ) {
    updatePlayerMetadataWithProfile(profile, loginId, own, () => {
      recalculateDisplayNames();
    });
    recalculateDisplayNames();

    try {
      const emojiId = profile.emoji;
      const aura = profile.aura;
      if (emojiId !== undefined) {
        const isOpponent = loginId === deps.opponentSideMetadata.uid;
        const isPlayer =
          loginId === deps.playerSideMetadata.uid ||
          (deps.playerSideMetadata.uid === "" && own);
        if (isOpponent) {
          updateEmojiAndAuraIfNeeded(emojiId, aura, true);
        } else if (isPlayer) {
          updateEmojiAndAuraIfNeeded(emojiId, aura, false);
        }
      }
    } catch {}
  }
  function setupPlayerId(uid: string, opponent: boolean) {
    const metadata = opponent
      ? deps.opponentSideMetadata
      : deps.playerSideMetadata;
    if (metadata.uid !== uid) {
      const slotIsOpponent = slotIsOpponentForMetadataSide(opponent);
      const previousEmojiUrl = emojis.getEmojiUrl(metadata.emojiId) || "";
      metadata.uid = uid;
      metadata.displayName = undefined;
      metadata.username = undefined;
      metadata.ethAddress = undefined;
      metadata.solAddress = undefined;
      metadata.ens = undefined;
      metadata.voiceReactionText = "";
      metadata.voiceReactionDate = undefined;
      metadata.rating = undefined;
      metadata.profile = null;
      metadata.emojiId = null;
      metadata.aura = "none";
      showRaibowAura(false, previousEmojiUrl, slotIsOpponent);
    } else {
      metadata.uid = uid;
    }
    recalculateDisplayNames();
    syncAvatarForCurrentMetadata(opponent);
    updateWagerPlayerUids(
      deps.playerSideMetadata.uid,
      deps.opponentSideMetadata.uid,
    );
  }
  return {
    getPlayersEmojiId,
    updateEmojiAndAuraIfNeeded,
    didGetPlayerProfile,
    setupPlayerId,
  };
}
