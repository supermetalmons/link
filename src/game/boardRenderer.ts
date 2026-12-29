import { createBoardAvatars, createBoardAppearance } from "./boardAppearance";
import type { Aura } from "@mons/shared/appearance";
import * as MonsRules from "mons-rules";
import { cropAddress } from "@mons/shared/profiles";
import { emojis, type EmojiId } from "../content/emojis";
import * as SVG from "../utils/svg";
import { gameConnection, isGameConnectionBound } from "./gameConnectionPort";
import { gameInputRuntime } from "./gameInputPort";
import {
  Highlight,
  HighlightKind,
  InputModifier,
  Location,
  Sound,
  ItemKind,
} from "../utils/gameModels";
import {
  colors,
  currentAssetsSet,
  AssetsSet,
  isCustomPictureBoardEnabled,
  isPangchiuBoard,
  saveBoardPreference,
} from "../content/boardStyles";
import { isDesktopSafari, defaultInputEventName } from "../utils/misc";
import { playSounds } from "../content/sounds";
import {
  hasNavigationPopupVisible,
  hasBottomPopupsVisible,
} from "../ui/controls/bottomControlsPort";
import {
  didDismissSomethingWithOutsideTapJustNow,
  didNotDismissAnythingWithOutsideTapJustNow,
  resetOutsideTapDismissTimeout,
} from "../ui/controls/outsideTapState";
import { hasMainMenuPopupsVisible } from "../ui/controls/menuPort";
import { hasIslandOverlayVisible } from "../ui/islandOverlayState";
import {
  newEmptyPlayerMetadata,
  getStashedPlayerEthAddress,
  getStashedPlayerSolAddress,
  getEnsNameForUid,
  updatePlayerMetadataWithProfile,
  getStashedUsername,
  getStashedPlayerProfile,
} from "../utils/playerMetadata";
import type { PlayerMetadata } from "../utils/playerMetadata";
import { getNewerRating, subscribeToRatings } from "../utils/playerRatings";
import type { PlayerProfile } from "../connection/connectionModels";
import { preventTouchstartIfNeeded } from "../runtime/touchInputGuard";
import {
  createEmptyPlayerInfoOverlayState,
  setTopBoardOverlayVisible,
  updateBoardComponentForBoardStyleChange,
  showRaibowAura,
  updateAuraForAvatarElement,
  updateWagerPlayerUids,
  setBoardPlayerInfoOverlayState,
} from "./boardUiPort";
import type {
  BoardInviteBotButtonLayout,
  BoardPlayerInfoOverlayState,
  BoardPlayerInfoSlotState,
  BoardTimerColor,
} from "./boardUiPort";
import { storage } from "../utils/storage";
import { MonType } from "../utils/namedMons";
import { getOwnProfilePresentation } from "../connection/ownProfileStore";
import { hasProfilePopupVisible } from "../ui/identity/profileUiPort";
import {
  replaceBoardCardProfile,
  showShinyCard,
  showsShinyCardSomewhere,
} from "../ui/shinyCardUiPort";
import { instructor } from "../assets/talkingDude";
import { soundPlayer } from "../utils/SoundPlayer";
import {
  decrementLifecycleCounter,
  incrementLifecycleCounter,
} from "../lifecycle/lifecycleDiagnostics";
import { hasEventModalVisible } from "../ui/event/modalState";
import { createBoardAnimationRuntime } from "./boardAnimationRuntime";
import type { BotAutomoveMode } from "./botAutomoveMode";
import { createBoardRuntimeScheduler } from "./boardRuntimeScheduler";
import { createConfetti } from "./confetti";
import {
  boardImagesNeedRefresh,
  createBoardImages,
  getProfileMonSprites,
  refreshBoardImageSources,
  loadImage,
} from "./boardImages";
import { createBoardWaves } from "./boardWaves";
import { createBoardEffects } from "./boardEffects";
import { createBoardSprites } from "./boardSprites";
import {
  createWaitingAnimation,
  type WaitingFrame,
} from "./boardWaitingAnimation";

type RenderOptions = {
  initialLayoutRevision: number;
  waitingFrame: WaitingFrame | null;
  onDispose(
    inviteId: string | null,
    waiting: WaitingFrame | null,
    nextLayoutRevision: number,
  ): void;
};

export function createRenderer({
  initialLayoutRevision,
  waitingFrame,
  onDispose,
}: RenderOptions) {
  const scheduler = createBoardRuntimeScheduler();
  const {
    setManagedBoardTimeout,
    setManagedBoardRaf,
    setManagedBoardInterval,
    cancelManagedBoardInterval,
  } = scheduler;
  const { launchConfetti, stopConfetti } = createConfetti(scheduler);
  let images = createBoardImages();
  let imageRequest = 0;
  const waitingAnimation = createWaitingAnimation(scheduler, {
    clear: cleanAllPixels,
    draw: colorPixel,
    nextVariant: () => gameInputRuntime.showNextWaitingAnimationBoardVariant(),
    restoreVariant: () =>
      gameInputRuntime.restoreBoardVariantAfterWaitingAnimation(),
  });
  const {
    start: runMonsBoardAsDisplayWaitingAnimation,
    stop: stopMonsBoardAsDisplayAnimations,
    isRunning: hasMonsBoardDisplayAnimationRunning,
  } = waitingAnimation;

  function refreshBoardAfterStyleChange() {
    updateBoardComponentForBoardStyleChange();
    void didToggleItemsStyleSet();
    setManagedBoardTimeout(updateLayout, 1);
  }

  let playerSideMetadata = newEmptyPlayerMetadata();
  let opponentSideMetadata = newEmptyPlayerMetadata();
  let boardCard: {
    matchId: string;
    uid: string;
    profile: PlayerProfile;
  } | null = null;

  function clearVoiceReactionState() {
    playerSideMetadata.voiceReactionText = "";
    playerSideMetadata.voiceReactionDate = undefined;
    opponentSideMetadata.voiceReactionText = "";
    opponentSideMetadata.voiceReactionDate = undefined;
  }

  let isFlipped = false;
  let isMetadataDisplaySwapped = false;
  let showsPlayerTimer = false;
  let showsOpponentTimer = false;
  type EndOfGameMarker = "none" | "victory" | "resign";
  let playerEndOfGameMarker: EndOfGameMarker = "none";
  let opponentEndOfGameMarker: EndOfGameMarker = "none";

  function setEndOfGameMarkers(
    playerMarker: EndOfGameMarker,
    opponentMarker: EndOfGameMarker,
  ) {
    if (
      playerEndOfGameMarker === playerMarker &&
      opponentEndOfGameMarker === opponentMarker
    ) {
      return;
    }
    playerEndOfGameMarker = playerMarker;
    opponentEndOfGameMarker = opponentMarker;
    wagerRuntime.invalidateLayout();
  }

  const slotIsOpponentForMetadataSide = (
    metadataIsOpponent: boolean,
  ): boolean =>
    isMetadataDisplaySwapped ? !metadataIsOpponent : metadataIsOpponent;
  const metadataSideIsOpponentForSlot = (slotIsOpponent: boolean): boolean =>
    isMetadataDisplaySwapped ? !slotIsOpponent : slotIsOpponent;

  function isMetadataSideDisplayedAtOpponentSlot(
    metadataIsOpponent: boolean,
  ): boolean {
    return slotIsOpponentForMetadataSide(metadataIsOpponent);
  }

  let countdownInterval: number | null = null;
  let boardInputHandler: ((event: Event) => void) | null = null;
  let didRegisterResizeHandler = false;
  let board: HTMLElement | null;
  let highlightsLayer: HTMLElement | null;
  let itemsLayer: HTMLElement | null;
  let effectsLayer: HTMLElement | null;
  let controlsLayer: HTMLElement | null;
  let avatarLayer: HTMLElement | null;
  let boardBackgroundLayer: HTMLElement | null;

  const items: { [key: string]: SVGElement } = {};
  const basesPlaceholders: { [key: string]: SVGElement } = {};
  const opponentMoveStatusItems: SVGElement[] = [];
  const playerMoveStatusItems: SVGElement[] = [];
  const rotatedItemImageCache: Map<ItemKind, string> = new Map();
  const faintedMons = new WeakMap<SVGElement, { kind: ItemKind }>();
  const minHorizontalOffset = 0.21;
  let activeItemOverlay: SVGElement | null = null;
  let dimmingOverlay: SVGElement | undefined;
  let inviteBotButtonContainer: SVGElement | undefined;
  let inviteBotButtonElement: HTMLButtonElement | undefined;
  let cleanupInviteBotButtonThemeListener: (() => void) | null = null;
  let botStrengthControlMode: BotAutomoveMode = "normal";
  let botStrengthControlVisible = false;

  let playerScoreDisplayText = "";
  let opponentScoreDisplayText = "";
  let playerTimerDisplayText = "";
  let opponentTimerDisplayText = "";
  let playerTimerColor: BoardTimerColor = "green";
  let opponentTimerColor: BoardTimerColor = "green";
  let playerInfoPlayerVisible = false;
  let playerInfoOpponentVisible = false;
  let playerInfoPlayerNameVisible = false;
  let playerInfoOpponentNameVisible = false;
  let opponentAvatar: SVGElement | undefined;
  let playerAvatar: SVGElement | undefined;
  let opponentAvatarPlaceholder: SVGElement | undefined;
  let playerAvatarPlaceholder: SVGElement | undefined;
  let doNotShowPlayerAvatarPlaceholderAgain = false;
  let doNotShowOpponentAvatarPlaceholderAgain = false;

  let talkingDude: SVGElement | null = null;
  let instructionsContainerElement: SVGElement | undefined;
  let instructionsCloudBg: SVGPathElement | null = null;
  let suppressBoardInputUntilMs = 0;
  const boardInputSuppressAfterOverlayDismissMs = 180;

  const applyInviteBotButtonColors = (
    button: HTMLButtonElement,
    state: "default" | "hover" | "active",
  ) => {
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    if (dark) {
      if (state === "active") {
        button.style.backgroundColor = "var(--color-gray-55)";
      } else if (state === "hover") {
        button.style.backgroundColor = "var(--color-gray-44)";
      } else {
        button.style.backgroundColor = "var(--color-gray-33)";
      }
      button.style.color = "var(--color-blue-primary-dark)";
    } else {
      if (state === "active") {
        button.style.backgroundColor = "var(--color-gray-d0)";
      } else if (state === "hover") {
        button.style.backgroundColor = "var(--color-gray-e0)";
      } else {
        button.style.backgroundColor = "var(--color-gray-f0)";
      }
      button.style.color = "var(--color-blue-primary)";
    }
  };

  const PLAYER_INFO_REACTION_ONLY_PREFIX = "~ ";
  const PLAYER_INFO_REACTION_PREFIX = " ~ ";
  type PlayerInfoNameTexts = {
    nameText: string;
    nameReactionText: string;
  };
  type PlayerMetadataDisplaySnapshot = {
    username: string | undefined;
    ethAddress: string | undefined;
    solAddress: string | undefined;
    ens: string | undefined;
    displayName: string | undefined;
  };

  const boardAnimations = createBoardAnimationRuntime(
    {
      initialLayoutRevision,
      canLayout: () => !!controlsLayer && !!boardBackgroundLayer,
      getAvatarSize,
      getDisplaySlot: (isOpponent) =>
        slotIsOpponentForMetadataSide(isOpponent) ? "opponent" : "player",
      getFallbackRect: getWagerRectForScale,
      now: () => performance.now(),
      random: () => Math.random(),
      log: (event, payload = {}) => {
        if (import.meta.env.DEV) {
          console.log("wager-debug", { source: "board", event, ...payload });
        }
      },
    },
    scheduler,
  );
  const { wagers: wagerRuntime, instructions } = boardAnimations;
  const waves = createBoardWaves(scheduler);
  const { clear: clearMoveEffects, ...moveEffects } = createBoardEffects({
    get board() {
      return board;
    },
    get effectsLayer() {
      return effectsLayer;
    },
    inBoardCoordinates,
  });
  const {
    startAnimation,
    removeItemAndCleanUpAnimation,
    updateSpriteSheetClipRect,
    addSparkles,
  } = createBoardSprites(scheduler, instructions);

  const {
    setWagerRenderHandler,
    setWagerSlotLayouts,
    markWagerInitialStateReceived,
    suppressWagerPileTransition,
    isWagerWinAnimationPendingOrActive,
    clearWagerPiles,
    clearWagerPilesForNewMatch,
    setWagerPiles,
    showResolvedWager,
  } = wagerRuntime;

  function fastForwardInstructionsIfNeeded() {
    return boardAnimations.fastForwardInstructionsIfNeeded();
  }

  function generateCloudPath(
    x: number,
    y: number,
    w: number,
    h: number,
  ): string {
    const padX = -2;
    const padY = -2;
    const l = x - padX;
    const r = x + w + padX;
    const t = y - padY;
    const b = y + h + padY;

    const totalW = r - l;
    const totalH = b - t;
    const cr = Math.min(totalH * 0.28, totalW * 0.03);
    const bumpH = totalH * 0.12;
    const bumpW = totalH * 0.1;

    const topN = 5;
    const topLen = totalW - 2 * cr;
    const topSeg = topLen / topN;
    const sideN = 1;
    const sideLen = totalH - 2 * cr;
    const sideSeg = sideLen / sideN;

    const topAmps = [0.9, 1.2, 0.8, 1.15, 0.95];
    const bottomAmps = [1.0, 0.85, 1.1, 0.9, 1.05];

    let d = `M ${l + cr} ${t}`;

    for (let i = 0; i < topN; i++) {
      const sx = l + cr + i * topSeg;
      const ex = sx + topSeg;
      const mx = (sx + ex) / 2;
      d += ` Q ${mx} ${t - bumpH * topAmps[i]!} ${ex} ${t}`;
    }

    d += ` Q ${r} ${t} ${r} ${t + cr}`;

    for (let i = 0; i < sideN; i++) {
      const sy = t + cr + i * sideSeg;
      const ey = sy + sideSeg;
      const my = (sy + ey) / 2;
      d += ` Q ${r + bumpW} ${my} ${r} ${ey}`;
    }

    d += ` Q ${r} ${b} ${r - cr} ${b}`;

    for (let i = 0; i < topN; i++) {
      const sx = r - cr - i * topSeg;
      const ex = sx - topSeg;
      const mx = (sx + ex) / 2;
      d += ` Q ${mx} ${b + bumpH * bottomAmps[i]!} ${ex} ${b}`;
    }

    d += ` Q ${l} ${b} ${l} ${b - cr}`;

    for (let i = 0; i < sideN; i++) {
      const sy = b - cr - i * sideSeg;
      const ey = sy - sideSeg;
      const my = (sy + ey) / 2;
      d += ` Q ${l - bumpW} ${my} ${l} ${ey}`;
    }

    d += ` Q ${l} ${t} ${l + cr} ${t}`;
    d += ` Z`;
    return d;
  }

  function showInstructionsText(text: string) {
    showTalkingDude(true);

    if (!instructions.element) {
      const containerGroup = document.createElementNS(SVG.ns, "g");

      const foreignObject = document.createElementNS(SVG.ns, "foreignObject");
      instructionsContainerElement = foreignObject;
      foreignObject.setAttribute("overflow", "visible");

      const textDiv = document.createElement("div");
      textDiv.style.width = "100%";
      textDiv.style.height = "100%";
      textDiv.style.display = "flex";
      textDiv.style.alignItems = "left";
      textDiv.style.justifyContent = "left";
      textDiv.style.padding = "0.4em 0.8em";
      textDiv.style.boxSizing = "border-box";
      textDiv.style.color = "var(--instruction-text-color)";
      textDiv.style.fontFamily = "system-ui, -apple-system, sans-serif";
      textDiv.style.fontSize = "1.55em";
      textDiv.style.fontWeight = "500";
      textDiv.style.textAlign = "left";
      textDiv.style.lineHeight = "1.2";
      textDiv.style.overflow = "visible";
      textDiv.style.pointerEvents = "none";
      textDiv.style.touchAction = "none";

      const cloudPath = document.createElementNS(
        SVG.ns,
        "path",
      ) as SVGPathElement;
      cloudPath.setAttribute("fill", "var(--instruction-bubble-bg)");
      cloudPath.setAttribute("stroke", "var(--instruction-bubble-stroke)");
      cloudPath.setAttribute("stroke-width", "1.5");
      cloudPath.style.filter =
        "drop-shadow(0px 2px 10px var(--instruction-bubble-shadow))";
      cloudPath.style.pointerEvents = "none";
      containerGroup.appendChild(cloudPath);
      instructionsCloudBg = cloudPath;

      foreignObject.appendChild(textDiv);
      containerGroup.appendChild(foreignObject);

      controlsLayer?.appendChild(containerGroup);
      instructions.element = textDiv;
      updateLayout();
    }

    boardAnimations.startTextAnimation(text);

    if (opponentAvatar && opponentAvatarPlaceholder) {
      SVG.setHidden(opponentAvatar, true);
      SVG.setHidden(opponentAvatarPlaceholder, true);
      playerInfoOpponentVisible = false;
      playerInfoOpponentNameVisible = false;
      emitBoardPlayerInfoOverlayState();
    }
    setInviteBotButtonVisible(false);
    setBotStrengthControlVisible(false);
  }

  function showTalkingDude(show: boolean) {
    if (show && talkingDude) {
      instructions.talking = true;
      return;
    } else if (!show && talkingDude) {
      removeItemAndCleanUpAnimation(talkingDude);
      talkingDude = null;
      instructions.talking = true;
      return;
    } else if (show) {
      const sprite = instructor;
      const img = loadImage(sprite, "talkingDude", true);

      controlsLayer?.appendChild(img);
      talkingDude = img;
      updateLayout();
      startAnimation(img, false);
    }
  }

  function flashPuzzleSuccess() {
    launchConfetti();
  }

  function flashPuzzleFailure() {
    setBoardDimmed(true, "#94165135");
    setManagedBoardTimeout(() => {
      setBoardDimmed(false);
    }, 333);
  }

  function setBoardDimmed(dimmed: boolean, color: string = "#00000023") {
    if (dimmingOverlay && !dimmed) {
      dimmingOverlay.remove();
      dimmingOverlay = undefined;
      return;
    } else if (dimmed && dimmingOverlay) {
      dimmingOverlay.remove();
    }

    const overlay = document.createElementNS(SVG.ns, "g");
    dimmingOverlay = overlay;

    const background = createFullBoardBackgroundElement();
    SVG.setFill(background, color);
    overlay.appendChild(background);

    itemsLayer?.appendChild(overlay);

    if (activeItemOverlay) {
      hideItemSelectionOrConfirmationOverlay();
      gameInputRuntime.cleanupCurrentInputs();
    }
  }

  function createFullBoardBackgroundElement(): SVGElement {
    const background = document.createElementNS(SVG.ns, "rect");
    if (isPangchiuBoard()) {
      SVG.setOrigin(background, -0.83, -0.84);
      background.style.transform = `scale(${1 / 0.85892388})`;
      SVG.setSizeStr(background, "100%", "1163.5");
    } else {
      SVG.setOrigin(background, 0, 0);
      SVG.setSizeStr(background, "100%", "1100");
    }
    SVG.setFill(background, "transparent");
    return background;
  }

  function profileMonColor() {
    if (gameInputRuntime.isWatchOnly) return null;
    // A move history flip swaps both the board and the player labels.
    return isFlipped !== isMetadataDisplaySwapped ? "black" : "white";
  }

  function refreshProfileMons() {
    if (!images.profileColor) return;
    const sprite = getProfileMonSprites();
    if (!sprite) return;
    rotatedItemImageCache.clear();
    for (const kind of Object.values(MonType)) {
      const key =
        images.profileColor === "black" ? (`${kind}B` as const) : kind;
      const template = images[key];
      const div = template.firstElementChild as HTMLElement;
      const url = `data:image/webp;base64,${sprite(kind)}`;
      const background = `url("${url}")`;
      if (div.style.backgroundImage === background) continue;
      div.style.backgroundImage = background;
      const selector = `[data-asset-type="${key}"]`;
      const rendered = new Set([
        ...(board?.querySelectorAll<SVGElement>(selector) ?? []),
        ...(itemsLayer?.querySelectorAll<SVGElement>(selector) ?? []),
      ]);
      for (const image of rendered) {
        if (image.hasAttribute("data-base-signature"))
          image.setAttribute("data-base-signature", baseSignature(template));
        const fainted = faintedMons.get(image);
        if (fainted) rotateFaintedMon(image, fainted.kind, url);
        else if (image instanceof SVGImageElement)
          image.setAttribute("href", url);
        else
          (image.firstElementChild as HTMLElement).style.backgroundImage =
            background;
      }
    }
  }

  async function didToggleItemsStyleSet(isProfileMonsChange = false) {
    if (scheduler.disposed) return;
    if (isProfileMonsChange && images.animated) return refreshProfileMons();
    const request = ++imageRequest;
    await refreshBoardImageSources();
    if (scheduler.disposed || imageRequest !== request) return;
    images = createBoardImages(profileMonColor());
    removeHighlights();
    cleanAllPixels();
    waves.refresh(board);
    hideItemSelectionOrConfirmationOverlay();
    rotatedItemImageCache.clear();

    if (!hasMonsBoardDisplayAnimationRunning()) {
      gameInputRuntime.showItemsAfterChangingAssetsStyle();
    }

    const allGridBoardOnlyElements = [
      ...(board?.querySelectorAll('[data-grid-board-only="true"]') ?? []),
    ];
    allGridBoardOnlyElements.forEach((element) => {
      SVG.setHidden(element as SVGElement, isCustomPictureBoardEnabled());
    });
  }

  function initializeBoardElements() {
    board = document.getElementById("monsboard");
    highlightsLayer = document.getElementById("highlightsLayer");
    itemsLayer = document.getElementById("itemsLayer");
    effectsLayer = document.getElementById("effectsLayer");
    controlsLayer = document.getElementById("controlsLayer");
    avatarLayer = document.getElementById("avatarLayer");
    boardBackgroundLayer = document.getElementById("boardBackgroundLayer");
  }

  const appearance = {
    gameInputRuntime,
    storage,
    emojis,
    slotIsOpponentForMetadataSide,
    showRaibowAura,
  };
  const boardAvatars = createBoardAvatars({
    ...appearance,
    clearMetadata(opponent) {
      if (opponent) opponentSideMetadata = newEmptyPlayerMetadata();
      else playerSideMetadata = newEmptyPlayerMetadata();
    },
    preparePlayerInfo() {
      playerInfoPlayerVisible = true;
      playerInfoOpponentVisible = true;
      playerInfoPlayerNameVisible = true;
      playerInfoOpponentNameVisible = true;
      renderPlayersNamesLabels();
      setInviteBotButtonVisible(false);
      setBotStrengthControlVisible(false);
    },
    get playerSideMetadata() {
      return playerSideMetadata;
    },
    get opponentSideMetadata() {
      return opponentSideMetadata;
    },
    get playerAvatar() {
      return playerAvatar;
    },
    get opponentAvatar() {
      return opponentAvatar;
    },
    get playerAvatarPlaceholder() {
      return playerAvatarPlaceholder;
    },
    get opponentAvatarPlaceholder() {
      return opponentAvatarPlaceholder;
    },
    get doNotShowPlayerAvatarPlaceholderAgain() {
      return doNotShowPlayerAvatarPlaceholderAgain;
    },
    get doNotShowOpponentAvatarPlaceholderAgain() {
      return doNotShowOpponentAvatarPlaceholderAgain;
    },
    SVG,
    updateAuraForAvatarElement,
  });
  const { syncAvatarForCurrentMetadata } = boardAvatars;
  const { resetLocalHumanSeriesOpponentAvatar } = boardAvatars;
  const {
    updateEmojiAndAuraIfNeeded,
    didGetPlayerProfile,
    getPlayersEmojiId,
    setupPlayerId,
  } = createBoardAppearance({
    ...appearance,
    get playerSideMetadata() {
      return playerSideMetadata;
    },
    get opponentSideMetadata() {
      return opponentSideMetadata;
    },
    syncAvatarForCurrentMetadata,
    updatePlayerMetadataWithProfile,
    recalculateDisplayNames,
    updateWagerPlayerUids,
  });

  function hideBoardPlayersInfo() {
    clearVoiceReactionState();
    boardAvatars.hide();
    playerScoreDisplayText = "";
    opponentScoreDisplayText = "";
    setEndOfGameMarkers("none", "none");
    playerInfoPlayerVisible = false;
    playerInfoOpponentVisible = false;
    emitBoardPlayerInfoOverlayState();
    setInviteBotButtonVisible(false);
    setBotStrengthControlVisible(false);
  }

  function showBoardPlayersInfo() {
    boardAvatars.show();
    playerInfoPlayerVisible = true;
    playerInfoOpponentVisible = true;
    playerInfoPlayerNameVisible = true;
    playerInfoOpponentNameVisible = true;
    renderPlayersNamesLabels();
  }

  function resetPlayersMetadataForSession() {
    clearVoiceReactionState();
    boardCard = null;
    const nextPlayerMetadata = newEmptyPlayerMetadata();
    const owner = getOwnProfilePresentation(storage.getProfileId(""));
    nextPlayerMetadata.emojiId = owner?.emoji ?? storage.getPlayerEmojiId(null);
    nextPlayerMetadata.aura = owner?.aura ?? storage.getPlayerEmojiAura("none");
    playerSideMetadata = nextPlayerMetadata;
    opponentSideMetadata = newEmptyPlayerMetadata();
    updateWagerPlayerUids("", "");
    syncAvatarForCurrentMetadata(false);
    syncAvatarForCurrentMetadata(true);
    renderPlayersNamesLabels();
  }

  function resetForNewGame() {
    clearMoveEffects();
    setEndOfGameMarkers("none", "none");
    clearVoiceReactionState();
    boardAvatars.reset();
    removeHighlights();
    cleanAllPixels();
    clearWagerPilesForNewMatch();
  }

  function showRandomEmojisForLoopMode() {
    if (!opponentAvatar || !playerAvatar) return;
    const [, playerUrl] = emojis.getRandomEmojiUrl(true);
    const [, opponentUrl] = emojis.getRandomEmojiUrl(true);
    SVG.setImageUrl(playerAvatar, playerUrl);
    SVG.setImageUrl(opponentAvatar, opponentUrl);
    showRaibowAura(
      (playerSideMetadata.aura ?? "none") === "rainbow",
      playerUrl,
      false,
    );
    showRaibowAura(
      (opponentSideMetadata.aura ?? "none") === "rainbow",
      opponentUrl,
      true,
    );
  }

  function showOpponentAsBotPlayer() {
    syncAvatarForCurrentMetadata(true, true);
  }

  function toggleBoardFlipped() {
    isFlipped = !isFlipped;
  }

  function setBoardFlipped(flipped: boolean) {
    isFlipped = flipped;
    if (!images.animated) return;
    const color = profileMonColor();
    if (color === images.profileColor) return;
    images = createBoardImages(color, images.randomSprites);
    rotatedItemImageCache.clear();
  }

  function setBoardMetadataDisplaySwapped(swapped: boolean) {
    if (isMetadataDisplaySwapped === swapped) {
      return;
    }
    isMetadataDisplaySwapped = swapped;
    renderPlayersNamesLabels();
    syncAvatarForCurrentMetadata(false);
    syncAvatarForCurrentMetadata(true);
    updateLayout();
  }

  function setupInviteBotButton() {
    if (!controlsLayer) {
      return;
    }
    if (cleanupInviteBotButtonThemeListener) {
      cleanupInviteBotButtonThemeListener();
      cleanupInviteBotButtonThemeListener = null;
    }
    const container = document.createElementNS(SVG.ns, "foreignObject");
    container.setAttribute("overflow", "visible");
    container.style.pointerEvents = "auto";
    const button = document.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "button",
    ) as HTMLButtonElement;
    button.type = "button";
    button.style.width = "fit-content";
    button.style.height = "100%";
    button.style.display = "flex";
    button.style.alignItems = "center";
    button.style.justifyContent = "center";
    button.style.margin = "0";
    button.style.padding = "0 16px";
    button.style.boxSizing = "border-box";
    button.style.border = "none";
    button.style.cursor = "pointer";
    button.style.userSelect = "none";
    button.style.touchAction = "manipulation";
    button.style.whiteSpace = "nowrap";
    button.style.fontWeight = "600";
    button.style.lineHeight = "1";
    button.style.outline = "none";
    applyInviteBotButtonColors(button, "default");

    const label = document.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "span",
    );
    label.textContent = "Invite Bot";

    button.appendChild(label);

    let pressed = false;
    let hovered = false;
    const refreshColors = () => {
      if (pressed) {
        applyInviteBotButtonColors(button, "active");
      } else if (hovered) {
        applyInviteBotButtonColors(button, "hover");
      } else {
        applyInviteBotButtonColors(button, "default");
      }
    };
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handleThemeChange = () => {
      refreshColors();
    };
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", handleThemeChange);
      cleanupInviteBotButtonThemeListener = () => {
        mediaQuery.removeEventListener("change", handleThemeChange);
      };
    } else if (typeof mediaQuery.addListener === "function") {
      mediaQuery.addListener(handleThemeChange);
      cleanupInviteBotButtonThemeListener = () => {
        mediaQuery.removeListener(handleThemeChange);
      };
    }

    button.addEventListener("mouseenter", () => {
      hovered = true;
      refreshColors();
    });
    button.addEventListener("mouseleave", () => {
      hovered = false;
      pressed = false;
      refreshColors();
    });
    button.addEventListener("mousedown", () => {
      pressed = true;
      refreshColors();
    });
    button.addEventListener("mouseup", () => {
      pressed = false;
      refreshColors();
    });
    button.addEventListener("touchstart", () => {
      pressed = true;
      refreshColors();
    });
    button.addEventListener("touchend", () => {
      pressed = false;
      refreshColors();
    });
    button.addEventListener("touchcancel", () => {
      pressed = false;
      refreshColors();
    });

    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      gameInputRuntime.didClickInviteBotIntoLocalGameButton();
    });

    container.appendChild(button);
    controlsLayer.appendChild(container);
    inviteBotButtonContainer = container;
    inviteBotButtonElement = button;
    setInviteBotButtonVisible(false);
  }

  function setInviteBotButtonVisible(visible: boolean) {
    if (inviteBotButtonContainer) {
      SVG.setHidden(inviteBotButtonContainer, !visible);
    }
    if (inviteBotButtonElement) {
      inviteBotButtonElement.disabled = !visible;
      inviteBotButtonElement.style.pointerEvents = visible ? "auto" : "none";
    }
  }

  function applyInviteBotButtonLayout(
    layout: BoardInviteBotButtonLayout | null,
  ) {
    if (!layout || !inviteBotButtonContainer || !inviteBotButtonElement) {
      return;
    }
    SVG.setFrame(
      inviteBotButtonContainer,
      layout.x,
      layout.y,
      layout.width,
      layout.height,
    );
    inviteBotButtonElement.style.fontSize = `${layout.fontSizePx}px`;
    inviteBotButtonElement.style.borderRadius = "999px";
    inviteBotButtonElement.style.paddingLeft = `${layout.horizontalPaddingPx}px`;
    inviteBotButtonElement.style.paddingRight = `${layout.horizontalPaddingPx}px`;
  }

  function setBotStrengthControlMode(mode: BotAutomoveMode) {
    botStrengthControlMode = mode;
    emitBoardPlayerInfoOverlayState();
  }

  function setBotStrengthControlVisible(visible: boolean) {
    botStrengthControlVisible = visible;
    emitBoardPlayerInfoOverlayState();
  }

  function colorPixel(location: Location) {
    const flippedLocation = new Location(
      isFlipped ? 10 - location.i : location.i,
      location.j,
    );
    placeItem(images.mana, flippedLocation, ItemKind.Mana);
  }

  function cleanAllPixels() {
    for (const key in items) {
      const element = items[key]!;
      removeItemAndCleanUpAnimation(element);
      delete items[key];
    }

    for (const key in basesPlaceholders) {
      const element = basesPlaceholders[key]!;
      removeItemAndCleanUpAnimation(element);
      delete basesPlaceholders[key];
    }
  }

  function getPlayerInfoNameTexts(): {
    player: PlayerInfoNameTexts;
    opponent: PlayerInfoNameTexts;
  } {
    refreshPlayerMetadataDisplayFields(playerSideMetadata);
    refreshPlayerMetadataDisplayFields(opponentSideMetadata);

    const playerMetadata = metadataSideIsOpponentForSlot(false)
      ? opponentSideMetadata
      : playerSideMetadata;
    const opponentMetadata = metadataSideIsOpponentForSlot(true)
      ? opponentSideMetadata
      : playerSideMetadata;

    const currentTime = Date.now();
    const thresholdDelta = 2500;
    const hasPlayerReaction =
      playerMetadata.voiceReactionDate !== undefined &&
      currentTime - playerMetadata.voiceReactionDate < thresholdDelta;
    const hasOpponentReaction =
      opponentMetadata.voiceReactionDate !== undefined &&
      currentTime - opponentMetadata.voiceReactionDate < thresholdDelta;

    if (
      gameInputRuntime.boardViewMode === "waitingLive" ||
      playerScoreDisplayText === ""
    ) {
      return {
        player: {
          nameText: "",
          nameReactionText: getPlayerInfoReactionText(
            hasPlayerReaction,
            playerMetadata.voiceReactionText,
            PLAYER_INFO_REACTION_ONLY_PREFIX,
          ),
        },
        opponent: {
          nameText: "",
          nameReactionText: getPlayerInfoReactionText(
            hasOpponentReaction,
            opponentMetadata.voiceReactionText,
            PLAYER_INFO_REACTION_ONLY_PREFIX,
          ),
        },
      };
    }
    let playerNameString = "";
    let opponentNameString = "";

    if (
      gameInputRuntime.isOnlineGame &&
      opponentMetadata.uid !== "" &&
      !gameInputRuntime.isGameWithBot
    ) {
      const placeholderName = "anon";

      playerNameString =
        playerMetadata.displayName === undefined
          ? placeholderName
          : playerMetadata.displayName;
      opponentNameString =
        opponentMetadata.displayName === undefined
          ? placeholderName
          : opponentMetadata.displayName;

      const ratingPrefix = " • ";
      if (playerMetadata.rating !== undefined) {
        playerNameString += ratingPrefix + `${playerMetadata.rating}`;
      }
      if (opponentMetadata.rating !== undefined) {
        opponentNameString += ratingPrefix + `${opponentMetadata.rating}`;
      }
    }

    return {
      player: {
        nameText: playerNameString,
        nameReactionText: getPlayerInfoReactionText(
          hasPlayerReaction,
          playerMetadata.voiceReactionText,
          PLAYER_INFO_REACTION_PREFIX,
        ),
      },
      opponent: {
        nameText: opponentNameString,
        nameReactionText: getPlayerInfoReactionText(
          hasOpponentReaction,
          opponentMetadata.voiceReactionText,
          PLAYER_INFO_REACTION_PREFIX,
        ),
      },
    };
  }

  function getPlayerInfoProfileMetadataSide(
    metadataIsOpponent: boolean,
  ): boolean | null {
    const metadata = metadataIsOpponent
      ? opponentSideMetadata
      : playerSideMetadata;
    if (metadata.ethAddress === undefined && metadata.solAddress === undefined)
      return null;
    if (!gameInputRuntime.isWatchOnly) {
      const actorUid =
        gameInputRuntime.isOnlineGame && isGameConnectionBound()
          ? gameConnection.getSameProfilePlayerUid()
          : null;
      if (actorUid ? actorUid === metadata.uid : !metadataIsOpponent)
        return null;
    }
    return metadataIsOpponent;
  }

  function getPlayerInfoSlotState(
    slotIsOpponent: boolean,
    nameTexts: PlayerInfoNameTexts,
  ): BoardPlayerInfoSlotState {
    const metadataIsOpponent = metadataSideIsOpponentForSlot(slotIsOpponent);
    const isPlayerSlot = !slotIsOpponent;
    return {
      visible: isPlayerSlot
        ? playerInfoPlayerVisible
        : playerInfoOpponentVisible,
      nameVisible: isPlayerSlot
        ? playerInfoPlayerNameVisible
        : playerInfoOpponentNameVisible,
      scoreText: isPlayerSlot
        ? playerScoreDisplayText
        : opponentScoreDisplayText,
      nameText: nameTexts.nameText,
      nameReactionText: nameTexts.nameReactionText,
      timerText: isPlayerSlot
        ? playerTimerDisplayText
        : opponentTimerDisplayText,
      timerVisible: isPlayerSlot ? showsPlayerTimer : showsOpponentTimer,
      timerColor: isPlayerSlot ? playerTimerColor : opponentTimerColor,
      endOfGameMarker: isPlayerSlot
        ? playerEndOfGameMarker
        : opponentEndOfGameMarker,
      profileMetadataIsOpponent:
        getPlayerInfoProfileMetadataSide(metadataIsOpponent),
    };
  }

  function emitBoardPlayerInfoOverlayState() {
    if (scheduler.disposed) return;
    const names = getPlayerInfoNameTexts();
    const state: BoardPlayerInfoOverlayState = {
      player: getPlayerInfoSlotState(false, names.player),
      opponent: getPlayerInfoSlotState(true, names.opponent),
      topControlSlot: isMetadataDisplaySwapped ? "player" : "opponent",
      botStrengthControlVisible,
      botStrengthControlMode,
      wagerLayoutRevision: wagerRuntime.getLayoutRevision(),
    };
    setBoardPlayerInfoOverlayState(state);
  }

  function renderPlayersNamesLabels() {
    emitBoardPlayerInfoOverlayState();
  }

  const metadataValue = (value: string | null | undefined) =>
    value || undefined;

  const getPlayerInfoReactionText = (
    hasReaction: boolean,
    reactionText: string,
    prefix: string,
  ) => (hasReaction ? prefix + reactionText : "");

  function getPlayerMetadataDisplaySnapshot(
    metadata: PlayerMetadata,
  ): PlayerMetadataDisplaySnapshot | null {
    if (!metadata.uid) {
      return null;
    }

    const profile = getStashedPlayerProfile(metadata.uid);
    const stashedUsername = getStashedUsername(metadata.uid);
    const username = stashedUsername ?? profile?.username;
    const ethAddress = getStashedPlayerEthAddress(metadata.uid) ?? profile?.eth;
    const solAddress = getStashedPlayerSolAddress(metadata.uid) ?? profile?.sol;
    const ens = username ? undefined : getEnsNameForUid(metadata.uid);
    const normalizedUsername = metadataValue(username);
    const normalizedEthAddress = metadataValue(ethAddress);
    const normalizedSolAddress = metadataValue(solAddress);

    let displayName: string | undefined;

    if (normalizedUsername) {
      displayName = normalizedUsername;
    } else if (normalizedEthAddress) {
      displayName = cropAddress(normalizedEthAddress);
    } else if (normalizedSolAddress) {
      displayName = cropAddress(normalizedSolAddress);
    } else if (ens !== undefined) {
      displayName = ens;
    }

    return {
      username: normalizedUsername,
      ethAddress: normalizedEthAddress,
      solAddress: normalizedSolAddress,
      ens,
      displayName,
    };
  }

  function playerMetadataDisplaySnapshotIsDirty(
    metadata: PlayerMetadata,
    snapshot: PlayerMetadataDisplaySnapshot,
  ) {
    return (
      metadata.username !== snapshot.username ||
      metadata.ethAddress !== snapshot.ethAddress ||
      metadata.solAddress !== snapshot.solAddress ||
      metadata.ens !== snapshot.ens ||
      metadata.displayName !== snapshot.displayName
    );
  }

  function boardCardProfile(metadata: PlayerMetadata, profile: PlayerProfile) {
    return { ...profile, emoji: metadata.emojiId ?? profile.emoji };
  }

  function refreshPlayerMetadataDisplayFields(metadata: PlayerMetadata) {
    const snapshot = getPlayerMetadataDisplaySnapshot(metadata);
    if (!snapshot) return;
    if (
      boardCard?.uid === metadata.uid &&
      boardCard.matchId === gameConnection.getActiveMatchId()
    ) {
      const profile = getStashedPlayerProfile(metadata.uid);
      if (profile && profile.id !== boardCard.profile.id) {
        const previous = boardCard.profile;
        boardCard.profile = boardCardProfile(metadata, profile);
        replaceBoardCardProfile(
          previous,
          boardCard.profile,
          snapshot.displayName ?? "anon",
        );
      }
    }
    if (!playerMetadataDisplaySnapshotIsDirty(metadata, snapshot)) return;

    metadata.username = snapshot.username;
    metadata.ethAddress = snapshot.ethAddress;
    metadata.solAddress = snapshot.solAddress;
    metadata.ens = snapshot.ens;
    metadata.displayName = snapshot.displayName;
  }

  const unsubscribeRatings = subscribeToRatings(({ id }) => {
    if (
      getStashedPlayerProfile(playerSideMetadata.uid)?.id === id ||
      getStashedPlayerProfile(opponentSideMetadata.uid)?.id === id
    )
      recalculateDisplayNames();
  });

  function recalculateDisplayNames() {
    if (scheduler.disposed) return;
    let saved;
    try {
      saved = storage.getPlayerRatingSnapshot();
    } catch {}
    for (const metadata of [playerSideMetadata, opponentSideMetadata]) {
      refreshPlayerMetadataDisplayFields(metadata);
      const profile = getStashedPlayerProfile(metadata.uid);
      if (profile)
        metadata.rating = (getNewerRating(profile, saved) ?? profile).rating;
    }

    renderPlayersNamesLabels();
  }

  function showVoiceReactionText(reactionText: string, opponents: boolean) {
    const currentTime = Date.now();

    if (opponents) {
      opponentSideMetadata.voiceReactionText = reactionText;
      opponentSideMetadata.voiceReactionDate = currentTime;
    } else {
      playerSideMetadata.voiceReactionText = reactionText;
      playerSideMetadata.voiceReactionDate = currentTime;
    }

    renderPlayersNamesLabels();
    setManagedBoardTimeout(() => {
      renderPlayersNamesLabels();
    }, 3000);
  }

  function redirectToAddressOnExplorer(opponent: boolean) {
    const metadata = opponent ? opponentSideMetadata : playerSideMetadata;
    const displayName = metadata.displayName;
    if (displayName !== undefined) {
      const profile = getStashedPlayerProfile(metadata.uid);
      if (!profile) return;
      const card = boardCardProfile(metadata, profile);
      const matchId =
        isGameConnectionBound() && gameConnection.getActiveMatchId();
      boardCard = matchId
        ? { matchId, uid: metadata.uid, profile: card }
        : null;
      showShinyCard(card, displayName, true);
    }
  }

  function openBoardPlayerInfoProfile(metadataIsOpponent: boolean) {
    if (
      getPlayerInfoProfileMetadataSide(metadataIsOpponent) !== null &&
      didNotDismissAnythingWithOutsideTapJustNow()
    ) {
      redirectToAddressOnExplorer(metadataIsOpponent);
    }
  }

  function removeItemsNotPresentIn(locations: Location[]) {
    const locationSet = new Set(
      locations.map((location) => inBoardCoordinates(location).toString()),
    );

    for (const key in items) {
      if (!locationSet.has(key)) {
        const element = items[key]!;
        removeItemAndCleanUpAnimation(element);
        delete items[key];
      }
    }

    for (const key in basesPlaceholders) {
      if (!locationSet.has(key)) {
        const element = basesPlaceholders[key]!;
        removeItemAndCleanUpAnimation(element);
        delete basesPlaceholders[key];
      }
    }
  }

  function hideAllMoveStatuses() {
    const allMoveStatusItems = [
      ...opponentMoveStatusItems,
      ...playerMoveStatusItems,
    ];
    allMoveStatusItems.forEach((item) => SVG.setHidden(item, true));
  }

  function updateMoveStatuses(
    color: MonsRules.Color,
    moveCounts: MonsRules.AvailableMoveCounts,
    otherPlayerPotions: number,
  ) {
    const playerSideActive = isFlipped
      ? color === MonsRules.Color.White
      : color === MonsRules.Color.Black;
    const otherItemsToSetup = playerSideActive
      ? playerMoveStatusItems
      : opponentMoveStatusItems;
    const itemsToSetup = playerSideActive
      ? opponentMoveStatusItems
      : playerMoveStatusItems;
    updateStatusElements(itemsToSetup, moveCounts);
    updateStatusElements(otherItemsToSetup, {
      monMoves: 0,
      manaMoves: 0,
      actions: 0,
      potions: otherPlayerPotions,
    });
  }

  function updateStatusElements(
    itemsToSetup: SVGElement[],
    moveCounts: MonsRules.AvailableMoveCounts,
  ) {
    const monMoves = moveCounts.monMoves;
    let manaMoves = moveCounts.manaMoves;
    let actions = moveCounts.actions;
    let potions = moveCounts.potions;
    const total = monMoves + manaMoves + actions + potions;
    for (const [index, item] of itemsToSetup.entries()) {
      if (index < total) {
        SVG.setHidden(item, false);
        if (manaMoves > 0) {
          SVG.setImage(item, emojis.statusMana);
          manaMoves -= 1;
        } else if (potions > 0) {
          SVG.setImage(item, emojis.statusPotion);
          potions -= 1;
        } else if (actions > 0) {
          SVG.setImage(item, emojis.statusAction);
          actions -= 1;
        } else {
          SVG.setImage(item, emojis.statusMove);
        }
      } else {
        SVG.setHidden(item, true);
      }
    }
  }

  function removeItem(location: Location) {
    location = inBoardCoordinates(location);
    const locationKey = location.toString();
    const toRemove = items[locationKey];
    if (toRemove !== undefined) {
      removeItemAndCleanUpAnimation(toRemove);
      delete items[locationKey];
    }
  }

  function showTimer(color: string, remainingSeconds: () => number) {
    const playerSideTimer = isFlipped ? color === "white" : color === "black";
    const timerSide = playerSideTimer ? "player" : "opponent";

    cancelManagedBoardInterval(countdownInterval);
    showsPlayerTimer = playerSideTimer;
    showsOpponentTimer = !playerSideTimer;
    const refresh = () => {
      const seconds = remainingSeconds();
      if (seconds <= 0) {
        cancelManagedBoardInterval(countdownInterval);
        countdownInterval = null;
      }
      updateTimerDisplay(timerSide, Math.floor(seconds));
    };
    countdownInterval = setManagedBoardInterval(refresh, 1000);
    refresh();
  }

  function updateTimerDisplay(
    timerSide: "player" | "opponent",
    seconds: number,
  ) {
    const displayValue = Math.max(0, seconds);
    let color: BoardTimerColor = "green";
    if (displayValue <= 10) {
      color = "red";
    } else if (displayValue <= 30) {
      color = "orange";
    }
    if (timerSide === "player") {
      playerTimerColor = color;
      playerTimerDisplayText = `${displayValue}s`;
    } else {
      opponentTimerColor = color;
      opponentTimerDisplayText = `${displayValue}s`;
    }
    emitBoardPlayerInfoOverlayState();
  }

  function hideTimerCountdownDigits() {
    showsPlayerTimer = false;
    showsOpponentTimer = false;

    cancelManagedBoardInterval(countdownInterval);
    countdownInterval = null;
    emitBoardPlayerInfoOverlayState();
  }

  function updateScore(
    white: number,
    black: number,
    winnerColor?: MonsRules.Color,
    resignedColor?: MonsRules.Color,
    winByTimerColor?: MonsRules.Color,
  ) {
    let whiteMarker: EndOfGameMarker = "none";
    let blackMarker: EndOfGameMarker = "none";

    if (winnerColor !== null && winnerColor !== undefined) {
      if (winnerColor === MonsRules.Color.Black) {
        blackMarker = "victory";
      } else {
        whiteMarker = "victory";
      }
    } else if (winByTimerColor !== null && winByTimerColor !== undefined) {
      if (winByTimerColor === MonsRules.Color.Black) {
        blackMarker = "victory";
      } else {
        whiteMarker = "victory";
      }
    } else if (resignedColor !== null && resignedColor !== undefined) {
      if (resignedColor === MonsRules.Color.Black) {
        blackMarker = "resign";
      } else {
        whiteMarker = "resign";
      }
    }

    const playerScore = isFlipped ? black : white;
    const opponentScore = isFlipped ? white : black;

    const playerMarker = isFlipped ? blackMarker : whiteMarker;
    const opponentMarker = isFlipped ? whiteMarker : blackMarker;

    playerScoreDisplayText = playerScore.toString();
    opponentScoreDisplayText = opponentScore.toString();

    setEndOfGameMarkers(playerMarker, opponentMarker);
    renderPlayersNamesLabels();
  }

  function hideItemSelectionOrConfirmationOverlay() {
    if (activeItemOverlay) {
      closeItemSelectionOrConfirmationOverlay();
      removeHighlights();
    }
  }

  function closeItemSelectionOrConfirmationOverlay() {
    activeItemOverlay = null;
    setTopBoardOverlayVisible(false, null, false);
  }

  function showEndTurnConfirmationOverlay(
    isBlack: boolean,
    finishLocation: Location,
    ok: () => void,
    cancel: () => void,
  ): void {
    showEndOfTurnHighlight(finishLocation);
    const overlay = document.createElementNS(SVG.ns, "g");
    const background = createFullBoardBackgroundElement();
    overlay.appendChild(background);

    const onCancel = () => {
      if (activeItemOverlay !== overlay) return;
      closeItemSelectionOrConfirmationOverlay();
      cancel();
    };

    const onOk = () => {
      if (activeItemOverlay !== overlay) return;
      closeItemSelectionOrConfirmationOverlay();
      ok();
    };

    background.addEventListener(defaultInputEventName, (event) => {
      preventTouchstartIfNeeded(event);
      event.stopPropagation();
      suppressBoardInputUntilMs =
        Date.now() + boardInputSuppressAfterOverlayDismissMs;
      didDismissSomethingWithOutsideTapJustNow();
      onCancel();
    });

    createItemButton(
      overlay,
      392.5,
      365,
      true,
      isBlack ? images.assets.manaB : images.assets.mana,
      () => onCancel(),
    );
    activeItemOverlay = overlay;

    setTopBoardOverlayVisible(true, overlay, true, onOk, onCancel);
  }

  function createItemButton(
    overlay: SVGElement,
    x: number,
    y: number,
    wiggle: boolean,
    asset: string,
    completion: () => void,
  ): void {
    const button = document.createElementNS(SVG.ns, "foreignObject");
    button.setAttribute("x", x.toString());
    button.setAttribute("y", y.toString());
    button.setAttribute("width", "315");
    button.setAttribute("height", "315");
    button.setAttribute("class", "item");
    button.style.overflow = "visible";

    if (wiggle) {
      const wigglePause = 1500;
      const wiggleDuration = 600;
      const wiggleOscillations = 2;
      const wiggleAmplitude = 8;

      const originalX = parseFloat(button.getAttribute("x") || "0");
      let lastPhase = "wiggle";
      let phaseStartTime: number | null = null;

      function animateWiggle(timestamp: number) {
        if (activeItemOverlay !== overlay) return;
        if (!button.isConnected) {
          if (phaseStartTime === null) setManagedBoardRaf(animateWiggle);
          return;
        }
        if (phaseStartTime === null) phaseStartTime = timestamp;
        const phaseElapsed = timestamp - phaseStartTime;

        if (lastPhase === "pause") {
          button.setAttribute("x", originalX.toString());
          if (phaseElapsed >= wigglePause) {
            lastPhase = "wiggle";
            phaseStartTime = timestamp;
          }
        } else if (lastPhase === "wiggle") {
          const progress = Math.min(phaseElapsed / wiggleDuration, 1);
          const angle = progress * wiggleOscillations * 2 * Math.PI;
          const offsetX =
            Math.sin(angle) * wiggleAmplitude * (1 - progress * 0.3);
          button.setAttribute("x", (originalX + offsetX).toString());
          if (phaseElapsed >= wiggleDuration) {
            lastPhase = "pause";
            phaseStartTime = timestamp;
            button.setAttribute("x", originalX.toString());
          }
        }

        setManagedBoardRaf(animateWiggle);
      }

      setManagedBoardRaf(animateWiggle);
    }

    const div = document.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "div",
    ) as HTMLDivElement;
    div.style.width = "100%";
    div.style.height = "100%";
    div.style.display = "block";
    div.style.margin = "0";
    div.style.padding = "0";
    div.style.backgroundImage = `url(data:image/webp;base64,${asset})`;
    div.style.backgroundSize = "contain";
    div.style.backgroundPosition = "center";
    div.style.backgroundRepeat = "no-repeat";
    if (currentAssetsSet === AssetsSet.Pixel) {
      div.style.imageRendering = "pixelated";
    }

    button.appendChild(div);
    overlay.appendChild(button);

    const touchTarget = document.createElementNS(SVG.ns, "rect");
    touchTarget.setAttribute("x", x.toString());
    touchTarget.setAttribute("y", y.toString());
    touchTarget.setAttribute("width", "315");
    touchTarget.setAttribute("height", "315");
    SVG.setFill(touchTarget, "transparent");
    touchTarget.addEventListener(defaultInputEventName, (event) => {
      preventTouchstartIfNeeded(event);
      event.stopPropagation();
      completion();
      closeItemSelectionOrConfirmationOverlay();
    });
    overlay.appendChild(touchTarget);
  }

  function showItemSelection(): void {
    const overlay = document.createElementNS(SVG.ns, "g");
    const background = createFullBoardBackgroundElement();
    overlay.appendChild(background);

    createItemButton(overlay, 220, 365, false, images.assets.bomb, () =>
      gameInputRuntime.didSelectInputModifier(InputModifier.Bomb),
    );
    createItemButton(overlay, 565, 365, false, images.assets.potion, () =>
      gameInputRuntime.didSelectInputModifier(InputModifier.Potion),
    );

    background.addEventListener(defaultInputEventName, (event) => {
      preventTouchstartIfNeeded(event);
      event.stopPropagation();
      gameInputRuntime.didSelectInputModifier(InputModifier.Cancel);
      closeItemSelectionOrConfirmationOverlay();
    });

    activeItemOverlay = overlay;
    setTopBoardOverlayVisible(true, overlay, false);
  }

  function addElementToItemsLayer(element: SVGElement, depth: number) {
    if (!itemsLayer) return;

    if (isPangchiuBoard()) {
      const children = Array.from(itemsLayer.children);
      const insertionIndex = children.findIndex((child) => {
        const childDepth = Number(child.getAttribute("data-depth") || 0);
        return childDepth > depth;
      });

      element.setAttribute("data-depth", depth.toString());

      if (insertionIndex === -1) {
        itemsLayer.appendChild(element);
      } else {
        itemsLayer.insertBefore(element, children[insertionIndex]!);
      }
    } else {
      itemsLayer.appendChild(element);
    }
  }

  function putItem(item: MonsRules.BoardItem, location: Location) {
    switch (item.kind) {
      case "mon": {
        const isBlack = item.mon.color === MonsRules.Color.Black;
        if (item.carrying?.kind === "mana") {
          if (item.carrying.mana.kind === "supermana") {
            placeMonWithSupermana(
              isBlack ? images.drainerB : images.drainer,
              location,
            );
          } else {
            const isBlackMana =
              item.carrying.mana.color === MonsRules.Color.Black;
            placeMonWithMana(
              isBlack ? images.drainerB : images.drainer,
              isBlackMana ? images.manaB : images.mana,
              location,
            );
          }
          break;
        }

        if (item.carrying?.kind === "consumable") {
          switch (item.mon.kind) {
            case MonsRules.MonKind.Demon:
              placeMonWithBomb(
                isBlack ? images.demonB : images.demon,
                location,
              );
              break;
            case MonsRules.MonKind.Drainer:
              placeMonWithBomb(
                isBlack ? images.drainerB : images.drainer,
                location,
              );
              break;
            case MonsRules.MonKind.Angel:
              placeMonWithBomb(
                isBlack ? images.angelB : images.angel,
                location,
              );
              break;
            case MonsRules.MonKind.Spirit:
              placeMonWithBomb(
                isBlack ? images.spiritB : images.spirit,
                location,
              );
              break;
            case MonsRules.MonKind.Mystic:
              placeMonWithBomb(
                isBlack ? images.mysticB : images.mystic,
                location,
              );
              break;
          }
          break;
        }

        const isFainted = item.mon.cooldown > 0;
        switch (item.mon.kind) {
          case MonsRules.MonKind.Demon:
            placeItem(
              isBlack ? images.demonB : images.demon,
              location,
              isBlack ? ItemKind.DemonBlack : ItemKind.Demon,
              isFainted,
            );
            break;
          case MonsRules.MonKind.Drainer:
            placeItem(
              isBlack ? images.drainerB : images.drainer,
              location,
              isBlack ? ItemKind.DrainerBlack : ItemKind.Drainer,
              isFainted,
            );
            break;
          case MonsRules.MonKind.Angel:
            placeItem(
              isBlack ? images.angelB : images.angel,
              location,
              isBlack ? ItemKind.AngelBlack : ItemKind.Angel,
              isFainted,
            );
            break;
          case MonsRules.MonKind.Spirit:
            placeItem(
              isBlack ? images.spiritB : images.spirit,
              location,
              isBlack ? ItemKind.SpiritBlack : ItemKind.Spirit,
              isFainted,
            );
            break;
          case MonsRules.MonKind.Mystic:
            placeItem(
              isBlack ? images.mysticB : images.mystic,
              location,
              isBlack ? ItemKind.MysticBlack : ItemKind.Mystic,
              isFainted,
            );
            break;
        }
        break;
      }
      case "mana":
        switch (item.mana.kind) {
          case "regular": {
            const isBlack = item.mana.color === MonsRules.Color.Black;
            placeItem(
              isBlack ? images.manaB : images.mana,
              location,
              isBlack ? ItemKind.ManaBlack : ItemKind.Mana,
            );
            break;
          }
          case "supermana":
            placeItem(images.supermana, location, ItemKind.Supermana);
            break;
        }
        break;
      case "consumable":
        placeItem(
          images.bombOrPotion,
          location,
          ItemKind.Consumable,
          false,
          true,
        );
        break;
    }
  }

  function setupSquare(square: MonsRules.Square, location: Location) {
    if (square.kind === "mon-base") {
      const isBlack = square.color === MonsRules.Color.Black;
      switch (square.monKind) {
        case MonsRules.MonKind.Demon:
          setBase(isBlack ? images.demonB : images.demon, location);
          break;
        case MonsRules.MonKind.Drainer:
          setBase(isBlack ? images.drainerB : images.drainer, location);
          break;
        case MonsRules.MonKind.Angel:
          setBase(isBlack ? images.angelB : images.angel, location);
          break;
        case MonsRules.MonKind.Spirit:
          setBase(isBlack ? images.spiritB : images.spirit, location);
          break;
        case MonsRules.MonKind.Mystic:
          setBase(isBlack ? images.mysticB : images.mystic, location);
          break;
      }
    }
  }

  function seeIfShouldOffsetFromBorders(): boolean {
    return window.innerWidth / window.innerHeight < 0.72;
  }

  function getOuterElementsMultiplicator(): number {
    return Math.min(
      420 / boardBackgroundLayer!.getBoundingClientRect().width,
      1,
    );
  }

  function getAvatarSize(): number {
    return 0.777 * getOuterElementsMultiplicator();
  }

  function getWagerRectForScale(
    isOpponent: boolean,
    scale: number,
  ): { x: number; y: number; w: number; h: number } {
    const slotIsOpponent = slotIsOpponentForMetadataSide(isOpponent);
    const avatarSize = getAvatarSize();
    const baseY = slotIsOpponent
      ? 1 - avatarSize * 1.203
      : isPangchiuBoard()
        ? 12.75
        : 12.16;
    const baseH = avatarSize;
    const baseW = avatarSize * 2;
    const h = baseH * scale;
    const w = baseW * scale;
    const x = 5.5 - w / 2;
    const y = slotIsOpponent ? baseY + baseH - h : baseY;
    return { x, y, w, h };
  }

  const updateLayout = () => {
    if (
      !boardInputHandler ||
      !opponentAvatar ||
      !playerAvatar ||
      !opponentAvatarPlaceholder ||
      !playerAvatarPlaceholder ||
      opponentMoveStatusItems.length < 9 ||
      playerMoveStatusItems.length < 9
    ) {
      return;
    }
    const multiplicator = getOuterElementsMultiplicator();

    let shouldOffsetFromBorders = seeIfShouldOffsetFromBorders();
    const offsetX = shouldOffsetFromBorders ? minHorizontalOffset : 0;

    for (const isOpponent of [true, false]) {
      const avatarSize = getAvatarSize();

      const y = isOpponent
        ? 1 - avatarSize * 1.203
        : isPangchiuBoard()
          ? 12.75
          : 12.16;

      const statusItemsOffsetX = shouldOffsetFromBorders
        ? 0.21 * multiplicator
        : 0;
      const statusItemsY = y + avatarSize * (isOpponent ? 0.23 : 0.1);
      const statusItemSize = 0.5 * multiplicator;

      for (let x = 0; x < 9; x++) {
        const img = isOpponent
          ? opponentMoveStatusItems[x]!
          : playerMoveStatusItems[x]!;
        SVG.setFrame(
          img,
          11 - (1.15 * x + 1) * statusItemSize - statusItemsOffsetX,
          statusItemsY,
          statusItemSize,
          statusItemSize,
        );
      }

      const avatar = isOpponent ? opponentAvatar : playerAvatar;
      SVG.setFrame(avatar, offsetX, y, avatarSize, avatarSize);
      try {
        updateAuraForAvatarElement(isOpponent, avatar);
      } catch {}

      const placeholder = isOpponent
        ? opponentAvatarPlaceholder
        : playerAvatarPlaceholder;
      SVG.updateCircle(
        placeholder,
        offsetX + avatarSize / 2,
        y + avatarSize / 2,
        avatarSize / 3,
      );
    }

    emitBoardPlayerInfoOverlayState();

    if (instructionsContainerElement && talkingDude) {
      const dudeBaseI = -0.3;
      const dudeBaseJ = -0.23;
      const narrowShiftFactor = 0.5;
      const narrowRightShift = shouldOffsetFromBorders
        ? narrowShiftFactor * minHorizontalOffset
        : 0;
      const location = new Location(dudeBaseI, dudeBaseJ + narrowRightShift);
      setCenterTranformOrigin(talkingDude, location);
      SVG.setOrigin(talkingDude, location.j, location.i);
      talkingDude.setAttribute("data-base-x", (location.j * 100).toString());
      talkingDude.setAttribute("data-base-y", (location.i * 100).toString());

      const instructionsRightMargin = shouldOffsetFromBorders
        ? 0.28 * multiplicator
        : 0;
      const instructionsWidth = 10 - narrowRightShift - instructionsRightMargin;
      SVG.setFrame(
        instructionsContainerElement,
        11 - instructionsWidth - instructionsRightMargin,
        0,
        instructionsWidth,
        0.85,
      );

      if (instructionsCloudBg) {
        const cloudX = (11 - instructionsWidth - instructionsRightMargin) * 100;
        const cloudY = 2.3;
        const cloudW = instructionsWidth * 100;
        const cloudH = 0.77 * 100;
        instructionsCloudBg.setAttribute(
          "d",
          generateCloudPath(cloudX, cloudY, cloudW, cloudH),
        );
      }

      updateSpriteSheetClipRect(talkingDude);
    }

    wagerRuntime.updateLayout();
    emitBoardPlayerInfoOverlayState();
  };

  function doNotShowAvatarPlaceholderAgain(opponent: boolean) {
    if (opponent) {
      doNotShowOpponentAvatarPlaceholderAgain = true;
    } else {
      doNotShowPlayerAvatarPlaceholderAgain = true;
    }
  }

  function setupGameInfoElements(allHiddenInitially: boolean) {
    if (scheduler.disposed) return;
    const statusMove = loadImage(emojis.statusMove, "statusMoveEmoji");
    if (!didRegisterResizeHandler) {
      window.addEventListener("resize", updateLayout);
      didRegisterResizeHandler = true;
      incrementLifecycleCounter("boardDomListeners");
    }

    const owner = getOwnProfilePresentation(storage.getProfileId(""));
    const storedEmojiId = owner?.emoji ?? storage.getPlayerEmojiId(null);
    const playerEmojiId = storedEmojiId ?? emojis.getRandomEmojiId();
    if (storedEmojiId === null)
      saveBoardPreference(() => storage.setPlayerEmojiId(playerEmojiId));

    const playerEmojiUrl = emojis.getEmojiUrl(playerEmojiId);
    const [opponentEmojiId, opponentEmojiUrl] =
      emojis.getRandomEmojiUrlOtherThan(playerEmojiId, true);

    playerSideMetadata.emojiId = playerEmojiId;
    opponentSideMetadata.emojiId = opponentEmojiId;
    playerScoreDisplayText = allHiddenInitially ? "" : "0";
    opponentScoreDisplayText = allHiddenInitially ? "" : "0";
    playerTimerDisplayText = "";
    opponentTimerDisplayText = "";
    playerTimerColor = "green";
    opponentTimerColor = "green";
    showsPlayerTimer = false;
    showsOpponentTimer = false;
    playerInfoPlayerVisible = !allHiddenInitially;
    playerInfoOpponentVisible = !allHiddenInitially;
    playerInfoPlayerNameVisible = true;
    playerInfoOpponentNameVisible = true;

    for (const isOpponent of [true, false]) {
      for (let x = 0; x < 9; x++) {
        const img = statusMove.cloneNode() as SVGElement;
        controlsLayer?.appendChild(img);

        if (isOpponent) {
          opponentMoveStatusItems.push(img);
        } else {
          playerMoveStatusItems.push(img);
        }

        const isActiveSide = isFlipped ? isOpponent : !isOpponent;
        if (isActiveSide) {
          if (allHiddenInitially || x > 4) {
            SVG.setHidden(img, true);
          }
        } else {
          SVG.setHidden(img, true);
        }
      }

      const avatar = loadImage("", "nonGame");
      const placeholder = SVG.circle(0, 0, 1);
      SVG.setFill(placeholder, colors.scoreText);
      SVG.setOpacity(placeholder, 0.23);
      const emojiUrl = isOpponent ? opponentEmojiUrl : playerEmojiUrl;
      SVG.setImageUrl(avatar, emojiUrl);
      if (isOpponent) {
        opponentSideMetadata.aura = opponentSideMetadata.aura ?? "none";
      } else {
        if (!gameInputRuntime.isWatchOnly) {
          playerSideMetadata.aura =
            owner?.aura ?? storage.getPlayerEmojiAura("none");
        } else {
          playerSideMetadata.aura = playerSideMetadata.aura ?? "none";
        }
      }
      const shouldShowAura =
        (isOpponent ? opponentSideMetadata.aura : playerSideMetadata.aura) ===
        "rainbow";
      showRaibowAura(shouldShowAura, emojiUrl, isOpponent);
      try {
        updateAuraForAvatarElement(isOpponent, avatar);
      } catch {}
      avatar.onload = () => {
        if (scheduler.disposed || !avatar.isConnected) {
          return;
        }
        SVG.setHidden(placeholder, true);
        doNotShowAvatarPlaceholderAgain(isOpponent);
      };
      avatar.style.pointerEvents = "auto";
      const targetLayer = avatarLayer ?? controlsLayer;
      targetLayer?.append(placeholder, avatar);
      if (isOpponent) {
        opponentAvatar = avatar;
        opponentAvatarPlaceholder = placeholder;
      } else {
        playerAvatar = avatar;
        playerAvatarPlaceholder = placeholder;
      }

      if (allHiddenInitially) {
        SVG.setHidden(avatar, true);
        SVG.setHidden(placeholder, true);
      }

      avatar.addEventListener(defaultInputEventName, (event) => {
        soundPlayer.initializeOnUserInteraction(false);
        event.stopPropagation();
        preventTouchstartIfNeeded(event);
        playSounds([Sound.Click]);
        const metadataIsOpponent = metadataSideIsOpponentForSlot(isOpponent);
        const shouldChangeEmoji =
          gameInputRuntime.canChangeEmoji(metadataIsOpponent);

        if (shouldChangeEmoji) {
          pickAndDisplayDifferentEmoji(metadataIsOpponent);
        }

        animateAvatarPopForDisplaySlot(avatar, isOpponent);
      });
    }

    setupInviteBotButton();
    updateLayout();
    renderPlayersNamesLabels();
  }

  function pickAndDisplayDifferentEmoji(metadataIsOpponent: boolean) {
    if (metadataIsOpponent) {
      const slotIsOpponent = slotIsOpponentForMetadataSide(true);
      const avatar = slotIsOpponent ? opponentAvatar : playerAvatar;
      if (!avatar) {
        return;
      }
      const [newId, newEmojiUrl] = emojis.getRandomEmojiUrlOtherThan(
        opponentSideMetadata.emojiId,
        true,
      );
      opponentSideMetadata.emojiId = newId;
      SVG.setImageUrl(avatar, newEmojiUrl);
      const visible = (opponentSideMetadata.aura ?? "none") === "rainbow";
      showRaibowAura(visible, newEmojiUrl, slotIsOpponent);
      try {
        updateAuraForAvatarElement(slotIsOpponent, avatar);
      } catch {}
    } else {
      const [newId, newEmojiUrl] = emojis.getRandomEmojiUrlOtherThan(
        playerSideMetadata.emojiId,
        false,
      );
      didClickAndChangePlayerEmoji(newId, newEmojiUrl);
    }
  }

  function didClickAndChangePlayerEmoji(
    newId: EmojiId,
    _newEmojiUrl: string,
    aura?: Aura,
  ) {
    if (!getOwnProfilePresentation(storage.getProfileId(""))) {
      storage.setPlayerEmojiId(newId);
      if (aura !== undefined) storage.setPlayerEmojiAura(aura);
    }
    gameInputRuntime.sendPlayerEmojiUpdate(newId, aura);

    if (!gameInputRuntime.isWatchOnly) {
      updateEmojiAndAuraIfNeeded(newId, aura, false);
    }
  }

  function setupBoard() {
    if (scheduler.disposed || boardInputHandler)
      throw new Error("board-renderer-already-used");
    clearVoiceReactionState();
    opponentSideMetadata.emojiId = null;
    opponentSideMetadata.aura = "none";
    initializeBoardElements();
    boardInputHandler = (event: Event) => {
      if (Date.now() < suppressBoardInputUntilMs) {
        return;
      }
      const hasVisiblePopups =
        hasIslandOverlayVisible() ||
        hasMainMenuPopupsVisible() ||
        hasBottomPopupsVisible() ||
        hasProfilePopupVisible() ||
        hasNavigationPopupVisible() ||
        hasEventModalVisible() ||
        showsShinyCardSomewhere;
      const didDismissSmth = !didNotDismissAnythingWithOutsideTapJustNow();
      if (didDismissSmth || hasVisiblePopups) {
        if (!hasVisiblePopups && didDismissSmth) {
          resetOutsideTapDismissTimeout();
        }
        return;
      }

      const target = event.target as SVGElement;
      if (
        target &&
        target.nodeName === "rect" &&
        target.classList.contains("board-rect")
      ) {
        const rawX = parseInt(target.getAttribute("x") || "-100") / 100;
        const rawY = parseInt(target.getAttribute("y") || "-100") / 100;

        const x = isFlipped ? 10 - rawX : rawX;
        const y = isFlipped ? 10 - rawY : rawY;

        gameInputRuntime.didClickSquare(new Location(y, x));
        event.preventDefault();
        event.stopPropagation();
      } else if (
        !target.closest("a, button, select, [data-notification-banner='true']")
      ) {
        if (activeItemOverlay) {
          didDismissSomethingWithOutsideTapJustNow();
          hideItemSelectionOrConfirmationOverlay();
          gameInputRuntime.cleanupCurrentInputs();
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        hideItemSelectionOrConfirmationOverlay();
        gameInputRuntime.didClickOutsideBoard();
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener(defaultInputEventName, boardInputHandler);
    incrementLifecycleCounter("boardDomListeners");
    for (let y = 0; y < 11; y++) {
      for (let x = 0; x < 11; x++) {
        const rect = document.createElementNS(SVG.ns, "rect");
        SVG.setFrame(rect, x, y, 1, 1);
        SVG.setFill(rect, "transparent");
        rect.classList.add("board-rect");
        itemsLayer?.appendChild(rect);
      }
    }

    waves.refresh(board);
    if (waitingFrame) waitingAnimation.resume(waitingFrame);
    if (boardImagesNeedRefresh()) void didToggleItemsStyleSet();
  }

  function dispose(nextInviteId: string | null = null) {
    if (scheduler.disposed) return;
    unsubscribeRatings();
    const frame = nextInviteId ? waitingAnimation.snapshot() : null;
    scheduler.dispose();
    stopConfetti();
    if (talkingDude) removeItemAndCleanUpAnimation(talkingDude);
    boardAnimations.dispose();
    setWagerRenderHandler(null);
    cleanupInviteBotButtonThemeListener?.();
    if (didRegisterResizeHandler) {
      window.removeEventListener("resize", updateLayout);
      didRegisterResizeHandler = false;
      decrementLifecycleCounter("boardDomListeners");
    }
    if (boardInputHandler) {
      document.removeEventListener(defaultInputEventName, boardInputHandler);
      boardInputHandler = null;
      decrementLifecycleCounter("boardDomListeners");
    }

    cleanAllPixels();
    hideItemSelectionOrConfirmationOverlay();
    itemsLayer?.replaceChildren();
    controlsLayer?.replaceChildren();
    avatarLayer?.replaceChildren();
    clearMoveEffects();
    highlightsLayer?.replaceChildren();
    waves.clear();
    board = null;
    itemsLayer = null;
    controlsLayer = null;
    avatarLayer = null;
    effectsLayer = null;
    highlightsLayer = null;
    boardBackgroundLayer = null;
    setBoardPlayerInfoOverlayState(createEmptyPlayerInfoOverlayState());
    onDispose(nextInviteId, frame, wagerRuntime.getLayoutRevision() + 1);
  }

  function removeHighlights() {
    while (highlightsLayer?.firstChild) {
      highlightsLayer.removeChild(highlightsLayer.firstChild);
    }
  }

  function applyHighlights(highlights: Highlight[]) {
    highlights.forEach((highlight) => {
      switch (highlight.kind) {
        case HighlightKind.Selected:
          highlightSelectedItem(highlight.location, highlight.color);
          break;
        case HighlightKind.EmptySquare:
          highlightEmptyDestination(highlight.location, highlight.color, false);
          break;
        case HighlightKind.TargetSuggestion:
          highlightDestinationItem(highlight.location, highlight.color, false);
          break;
        case HighlightKind.StartFromSuggestion:
          highlightStartFromSuggestion(highlight.location, highlight.color);
          break;
      }
    });
  }

  function popOpponentsEmoji() {
    const slotIsOpponent = slotIsOpponentForMetadataSide(true);
    const targetAvatar = slotIsOpponent ? opponentAvatar : playerAvatar;
    if (!targetAvatar) {
      return;
    }

    animateAvatarPopForDisplaySlot(targetAvatar, slotIsOpponent);
  }

  function animateAvatarPopForDisplaySlot(
    avatar: SVGElement,
    slotIsOpponent: boolean,
  ) {
    if (slotIsOpponent) {
      avatar.style.transition = "transform 0.3s";
      avatar.style.transform = "scale(1.8)";
      setManagedBoardTimeout(() => {
        if (!avatar.isConnected) return;
        avatar.style.transform = "scale(1)";
      }, 300);
      return;
    }

    if (isDesktopSafari) {
      const scale = 1.8;
      const sizeString = (getAvatarSize() * 100).toString();
      const newSizeString = (getAvatarSize() * 100 * scale).toString();

      avatar.animate(
        [
          {
            width: sizeString,
            height: sizeString,
            transform: "translate(0, 0)",
            easing: "ease-out",
          },
          {
            width: newSizeString,
            height: newSizeString,
            transform: `translate(0px, -${getAvatarSize() * 100}pt)`,
            easing: "ease-in-out",
          },
          {
            width: sizeString,
            height: sizeString,
            transform: "translate(0, 0)",
            easing: "ease-in",
          },
        ],
        {
          duration: 420,
          fill: "forwards",
        },
      );
      return;
    }

    avatar.style.transformOrigin = `0px ${isPangchiuBoard() ? 1369 : 1300}px`;
    avatar.style.transform = "scale(1.8)";
    avatar.style.transition = "transform 0.3s";
    setManagedBoardTimeout(() => {
      if (!avatar.isConnected) return;
      avatar.style.transform = "scale(1)";
    }, 300);
  }

  function hasBasePlaceholder(location: Location): boolean {
    location = inBoardCoordinates(location);
    const key = location.toString();
    return Object.prototype.hasOwnProperty.call(basesPlaceholders, key);
  }

  function placeMonWithBomb(item: SVGElement, location: Location) {
    location = inBoardCoordinates(location);
    const img = item.cloneNode(true) as SVGElement;
    SVG.setOrigin(img, location.j, location.i);

    const carriedBomb = images.bomb.cloneNode(true) as SVGElement;
    SVG.setFrame(carriedBomb, location.j + 0.54, location.i + 0.52, 0.5, 0.5);

    const container = document.createElementNS(SVG.ns, "g");
    container.appendChild(img);
    container.appendChild(carriedBomb);

    addElementToItemsLayer(container, location.i);
    items[location.toString()] = container;
    startAnimation(img);
  }

  function placeMonWithSupermana(item: SVGElement, location: Location) {
    location = inBoardCoordinates(location);
    const img = item.cloneNode(true) as SVGElement;
    SVG.setOrigin(img, location.j, location.i);

    const carriedMana = images.supermanaSimple.cloneNode(true) as SVGElement;
    if (item.getAttribute("data-is-sprite-sheet") === "true") {
      SVG.setFrame(
        carriedMana,
        location.j + 0.13,
        location.i - 0.11,
        0.74,
        0.74,
      );
    } else {
      SVG.setFrame(
        carriedMana,
        location.j + 0.14,
        location.i - 0.11,
        0.72,
        0.72,
      );
    }

    const container = document.createElementNS(SVG.ns, "g");
    container.appendChild(img);
    container.appendChild(carriedMana);

    addElementToItemsLayer(container, location.i);
    items[location.toString()] = container;
    startAnimation(img);

    if (isPangchiuBoard()) {
      SVG.setFrame(
        carriedMana,
        location.j + 0.06,
        location.i - 0.33,
        0.88,
        0.88,
      );
    }
  }

  function placeMonWithMana(
    item: SVGElement,
    mana: SVGElement,
    location: Location,
  ) {
    location = inBoardCoordinates(location);
    const img = item.cloneNode(true) as SVGElement;
    SVG.setOrigin(img, location.j, location.i);

    const carriedMana = mana.cloneNode(true) as SVGElement;
    SVG.setFrame(carriedMana, location.j + 0.35, location.i + 0.27, 0.93, 0.93);

    const container = document.createElementNS(SVG.ns, "g");
    container.appendChild(img);
    container.appendChild(carriedMana);

    addElementToItemsLayer(container, location.i);
    items[location.toString()] = container;
    startAnimation(img);

    if (isPangchiuBoard()) {
      SVG.setFrame(carriedMana, location.j + 0.35, location.i + 0.27, 1, 1);
    }
  }

  function setCenterTranformOrigin(item: SVGElement, location: Location) {
    const centerX = location.j * 100 + 50;
    const centerY = location.i * 100 + 50;
    item.style.transformOrigin = `${centerX}px ${centerY}px`;
  }

  function rotateFaintedMon(img: SVGElement, kind: ItemKind, url?: string) {
    const rotation = { kind };
    faintedMons.set(img, rotation);
    const div = img.firstChild as HTMLDivElement;
    const cachedRotated = rotatedItemImageCache.get(kind);
    if (cachedRotated) {
      div.style.backgroundImage = `url(${cachedRotated})`;
      return;
    }
    const imgElem = new Image();
    imgElem.src =
      url ?? div.style.backgroundImage.slice(4, -1).replace(/"/g, "");
    if (!url) div.style.backgroundImage = "none";
    imgElem.onload = () => {
      if (
        scheduler.disposed ||
        !img.isConnected ||
        faintedMons.get(img) !== rotation
      )
        return;
      const canvas = document.createElement("canvas");
      canvas.width = imgElem.height;
      canvas.height = imgElem.width;
      const ctx = canvas.getContext("2d");
      ctx!.translate(canvas.width / 2, canvas.height / 2);
      ctx!.rotate((90 * Math.PI) / 180);
      ctx!.drawImage(imgElem, -imgElem.width / 2, -imgElem.height / 2);
      const rotatedData = canvas.toDataURL("image/webp");
      rotatedItemImageCache.set(kind, rotatedData);
      div.style.backgroundImage = `url(${rotatedData})`;
    };
  }

  function placeItem(
    item: SVGElement,
    location: Location,
    kind: ItemKind,
    fainted = false,
    sparkles = false,
  ) {
    const logicalLocation = location;
    location = inBoardCoordinates(location);
    const key = location.toString();
    if (hasBasePlaceholder(logicalLocation)) {
      SVG.setHidden(basesPlaceholders[key]!, true);
    }
    const img = item.cloneNode(true) as SVGElement;
    setCenterTranformOrigin(img, location);

    if (fainted) {
      SVG.setOrigin(img, location.j, location.i);
      rotateFaintedMon(img, kind);
      addElementToItemsLayer(img, location.i);
      items[key] = img;
    } else if (sparkles && !isCustomPictureBoardEnabled()) {
      const container = document.createElementNS(SVG.ns, "g");
      addElementToItemsLayer(container, location.i);
      addSparkles(container, location);
      SVG.setOrigin(img, location.j, location.i);
      container.appendChild(img);
      items[key] = container;
    } else {
      SVG.setOrigin(img, location.j, location.i);
      addElementToItemsLayer(img, location.i);
      items[key] = img;
    }
    startAnimation(img, fainted, fainted);
  }

  function baseSignature(item: SVGElement) {
    const sourceChild = item.children[0] as HTMLElement | undefined;
    const sourceBackgroundImage = sourceChild?.style.backgroundImage ?? "";
    return [
      item.getAttribute("data-asset-type"),
      sourceBackgroundImage,
      item.hasAttribute("data-is-sprite-sheet") ? "sprite" : "static",
      item.getAttribute("data-total-frames") ?? "",
      item.getAttribute("data-frame-duration") ?? "",
    ].join("|");
  }

  function setBase(item: SVGElement, location: Location) {
    const logicalLocation = location;
    location = inBoardCoordinates(location);
    const key = location.toString();
    const isSpriteSheet = item.getAttribute("data-is-sprite-sheet") === "true";
    const signature = baseSignature(item);
    if (hasBasePlaceholder(logicalLocation)) {
      const existing = basesPlaceholders[key];
      const existingSignature =
        existing?.getAttribute("data-base-signature") ?? "";
      if (existing && existingSignature === signature) {
        SVG.setHidden(existing, false);
        return;
      }
      if (existing) {
        removeItemAndCleanUpAnimation(existing);
        delete basesPlaceholders[key];
      }
    }
    if (!hasBasePlaceholder(logicalLocation)) {
      let img: SVGElement;
      if (!isCustomPictureBoardEnabled()) {
        img = item.cloneNode(true) as SVGElement;
        const firstChild = img.children[0] as HTMLElement;
        firstChild.style.backgroundBlendMode = "saturation";
        firstChild.style.backgroundColor =
          ((location.i + location.j) % 2 === 0
            ? colors.lightSquare
            : colors.darkSquare) + "85";
      } else {
        img = document.createElementNS(SVG.ns, "image");
        SVG.setOpacity(img, 0.5);
        if (currentAssetsSet === AssetsSet.Pixel || isSpriteSheet) {
          img.style.imageRendering = "pixelated";
        }
        const firstChild = item.children[0] as HTMLElement;
        img.setAttribute("href", firstChild.style.backgroundImage.slice(5, -2));

        if (isSpriteSheet) {
          img.setAttribute(
            "data-asset-type",
            item.getAttribute("data-asset-type")!,
          );
          img.setAttribute("data-is-sprite-sheet", "true");
          img.setAttribute(
            "data-total-frames",
            item.getAttribute("data-total-frames") || "4",
          );
          img.setAttribute(
            "data-frame-duration",
            item.getAttribute("data-frame-duration") || "169",
          );
        }
      }

      if (isSpriteSheet) {
        img.setAttribute("data-frame-width", "0.6");
        img.setAttribute("data-frame-height", "0.6");
        SVG.setFrame(img, location.j + 0.2, location.i + 0.2, 0.6 * 4, 0.6);
      } else {
        SVG.setFrame(img, location.j + 0.2, location.i + 0.2, 0.6, 0.6);
      }

      img.setAttribute("data-base-signature", signature);
      board?.appendChild(img);
      basesPlaceholders[key] = img;

      if (isSpriteSheet) {
        startAnimation(img, true);
      }
    } else {
      SVG.setHidden(basesPlaceholders[key]!, false);
    }
  }

  function startBlinking(element: SVGElement) {
    const fadeDuration = 450;
    const delayBetween = 450;
    element.style.opacity = "0";
    element.style.transition = `opacity ${fadeDuration}ms`;

    function blinkCycle() {
      if (!element.parentNode) return;
      setManagedBoardRaf(() => {
        element.style.opacity = "1";
      });

      setManagedBoardTimeout(() => {
        if (!element.parentNode) return;
        element.style.transition = "";
        element.style.opacity = "0";
        element.style.transition = `opacity ${fadeDuration}ms`;
        setManagedBoardTimeout(() => {
          if (!element.parentNode) return;
          blinkCycle();
        }, delayBetween);
      }, fadeDuration);
    }
    setManagedBoardTimeout(() => {
      blinkCycle();
    }, 0);
  }

  function highlightEmptyDestination(
    location: Location,
    color: string,
    blinking: boolean,
  ) {
    location = inBoardCoordinates(location);
    let highlight: SVGElement;

    if (isPangchiuBoard()) {
      highlight = document.createElementNS(SVG.ns, "rect");
      const side = 0.27;
      const originOffset = (1 - side) * 0.5;
      SVG.setFrame(
        highlight,
        location.j + originOffset,
        location.i + originOffset,
        side,
        side,
      );
      highlight.setAttribute("rx", "7");
      highlight.setAttribute("ry", "7");
      if (!blinking) {
        setHighlightBlendMode(highlight);
      }
    } else {
      highlight = SVG.circle(location.j + 0.5, location.i + 0.5, 0.15);
    }

    highlight.style.pointerEvents = "none";
    SVG.setFill(highlight, color);
    highlightsLayer?.append(highlight);

    if (blinking) {
      startBlinking(highlight);
    }
  }

  function showEndOfTurnHighlight(location: Location) {
    const key = location.toString();
    const blinkingColor = "red";
    if (items[key]) {
      highlightDestinationItem(location, blinkingColor, true);
    } else {
      highlightEmptyDestination(location, blinkingColor, true);
    }
  }

  function highlightSelectedItem(location: Location, color: string) {
    location = inBoardCoordinates(location);
    if (isPangchiuBoard()) {
      const highlight = document.createElementNS(SVG.ns, "rect");
      highlight.style.pointerEvents = "none";
      SVG.setFill(highlight, color);
      SVG.setFrame(highlight, location.j, location.i, 1, 1);
      highlight.setAttribute("rx", "10");
      highlight.setAttribute("ry", "10");
      setHighlightBlendMode(highlight);
      highlightsLayer?.append(highlight);
    } else {
      const highlight = document.createElementNS(SVG.ns, "g");
      highlight.style.pointerEvents = "none";

      const circle = SVG.circle(location.j + 0.5, location.i + 0.5, 0.56);
      SVG.setFill(circle, color);

      const mask = document.createElementNS(SVG.ns, "mask");
      mask.setAttribute("id", `highlight-mask-${location.toString()}`);
      const maskRect = document.createElementNS(SVG.ns, "rect");
      SVG.setFrame(maskRect, location.j, location.i, 1, 1);
      SVG.setFill(maskRect);
      mask.appendChild(maskRect);
      highlight.appendChild(mask);

      circle.setAttribute(
        "mask",
        `url(#highlight-mask-${location.toString()})`,
      );
      highlight.appendChild(circle);
      highlightsLayer?.append(highlight);
    }
  }

  const isFirefox = navigator.userAgent.toLowerCase().indexOf("firefox") > -1;

  function setHighlightBlendMode(element: SVGElement) {
    if (isFirefox) {
      element.style.opacity = "0.5";
    } else {
      element.style.mixBlendMode = "color";
    }
  }

  function highlightStartFromSuggestion(location: Location, color: string) {
    location = inBoardCoordinates(location);
    let highlight: SVGElement;

    if (isPangchiuBoard()) {
      highlight = document.createElementNS(SVG.ns, "rect");
      highlight.style.pointerEvents = "none";
      SVG.setFill(highlight, color);
      SVG.setFrame(highlight, location.j, location.i, 1, 1);
      highlight.setAttribute("rx", "10");
      highlight.setAttribute("ry", "10");
      highlight.setAttribute("stroke", color);
      highlight.setAttribute("stroke-width", "20");
      setHighlightBlendMode(highlight);
    } else {
      highlight = document.createElementNS(SVG.ns, "g");
      highlight.style.pointerEvents = "none";

      const circle = SVG.circle(location.j + 0.5, location.i + 0.5, 0.56);
      SVG.setFill(circle, color);

      circle.setAttribute("stroke", colors.startFromStroke);
      circle.setAttribute("stroke-width", "0.023");

      const mask = document.createElementNS(SVG.ns, "mask");
      mask.setAttribute("id", `highlight-mask-${location.toString()}`);
      const maskRect = document.createElementNS(SVG.ns, "rect");
      SVG.setFrame(maskRect, location.j, location.i, 1, 1);
      SVG.setFill(maskRect);
      mask.appendChild(maskRect);
      highlight.appendChild(mask);

      circle.setAttribute(
        "mask",
        `url(#highlight-mask-${location.toString()})`,
      );
      SVG.setOpacity(highlight, 0.69);
      highlight.appendChild(circle);
    }

    highlightsLayer?.append(highlight);

    setManagedBoardTimeout(() => {
      highlight.remove();
    }, 100);
  }

  function highlightDestinationItem(
    location: Location,
    color: string,
    blinking: boolean,
  ) {
    location = inBoardCoordinates(location);

    if (isPangchiuBoard()) {
      const highlight = document.createElementNS(SVG.ns, "g");
      highlight.style.pointerEvents = "none";

      const scale = 0.88;
      const strokeWidth = 17 * scale;
      const centerX = location.j + 0.5;
      const centerY = location.i + 0.5;

      function scaledFrame(x: number, y: number, w: number, h: number) {
        return {
          x: centerX + (x - centerX) * scale,
          y: centerY + (y - centerY) * scale,
          w: w * scale,
          h: h * scale,
        };
      }

      const rect = document.createElementNS(SVG.ns, "rect");
      let { x, y, w, h } = scaledFrame(location.j, location.i, 1, 1);
      SVG.setFrame(rect, x, y, w, h);
      rect.setAttribute("rx", (10 * scale).toString());
      rect.setAttribute("ry", (10 * scale).toString());
      rect.setAttribute("stroke", color);
      rect.setAttribute("stroke-width", strokeWidth.toString());
      if (!blinking) setHighlightBlendMode(rect);
      SVG.setFill(rect, "transparent");

      const mask = document.createElementNS(SVG.ns, "mask");
      mask.setAttribute("id", `highlight-mask-${location.toString()}`);

      const maskBg = document.createElementNS(SVG.ns, "rect");
      ({ x, y, w, h } = scaledFrame(location.j, location.i, 1, 1));
      SVG.setFrame(maskBg, x, y, w, h);
      SVG.setFill(maskBg, "white");
      maskBg.setAttribute("stroke", "white");
      maskBg.setAttribute("stroke-width", strokeWidth.toString());
      mask.appendChild(maskBg);

      let params;

      params = scaledFrame(location.j + 0.3, location.i - 0.1, 0.4, 0.2);
      const cutTop = document.createElementNS(SVG.ns, "rect");
      SVG.setFrame(cutTop, params.x, params.y, params.w, params.h);
      SVG.setFill(cutTop, "black");
      mask.appendChild(cutTop);

      params = scaledFrame(location.j + 0.9, location.i + 0.3, 0.2, 0.4);
      const cutRight = document.createElementNS(SVG.ns, "rect");
      SVG.setFrame(cutRight, params.x, params.y, params.w, params.h);
      SVG.setFill(cutRight, "black");
      mask.appendChild(cutRight);

      params = scaledFrame(location.j + 0.3, location.i + 0.9, 0.4, 0.2);
      const cutBottom = document.createElementNS(SVG.ns, "rect");
      SVG.setFrame(cutBottom, params.x, params.y, params.w, params.h);
      SVG.setFill(cutBottom, "black");
      mask.appendChild(cutBottom);

      params = scaledFrame(location.j - 0.1, location.i + 0.3, 0.2, 0.4);
      const cutLeft = document.createElementNS(SVG.ns, "rect");
      SVG.setFrame(cutLeft, params.x, params.y, params.w, params.h);
      SVG.setFill(cutLeft, "black");
      mask.appendChild(cutLeft);

      highlight.appendChild(mask);
      highlight.appendChild(rect);
      rect.setAttribute("mask", `url(#highlight-mask-${location.toString()})`);

      if (blinking) {
        startBlinking(highlight);
      }

      highlightsLayer?.append(highlight);
    } else {
      const highlight = document.createElementNS(SVG.ns, "g");
      highlight.style.pointerEvents = "none";

      const rect = document.createElementNS(SVG.ns, "rect");
      SVG.setFrame(rect, location.j, location.i, 1, 1);
      SVG.setFill(rect, color);

      const mask = document.createElementNS(SVG.ns, "mask");
      mask.setAttribute("id", `highlight-mask-${location.toString()}`);

      const maskRect = document.createElementNS(SVG.ns, "rect");
      SVG.setFrame(maskRect, location.j, location.i, 1, 1);
      SVG.setFill(maskRect);
      mask.appendChild(maskRect);

      const maskCircle = SVG.circle(location.j + 0.5, location.i + 0.5, 0.56);
      SVG.setFill(maskCircle, "black");
      mask.appendChild(maskCircle);

      highlight.appendChild(mask);
      highlight.appendChild(rect);

      rect.setAttribute("mask", `url(#highlight-mask-${location.toString()})`);

      if (blinking) {
        startBlinking(highlight);
      }

      highlightsLayer?.append(highlight);
    }
  }

  function didToggleBoardColors() {
    waves.updateColors();
    if (!isCustomPictureBoardEnabled()) {
      Object.entries(basesPlaceholders).forEach(([key, element]) => {
        const [i = NaN, j = NaN] = key.split("-").map(Number);
        const squareColor =
          ((i + j) % 2 === 0 ? colors.lightSquare : colors.darkSquare) + "85";
        const firstChild = element.children[0] as HTMLElement;
        firstChild.style.backgroundColor = squareColor;
      });
    }
  }

  function inBoardCoordinates(location: Location): Location {
    if (isFlipped) {
      return new Location(10 - location.i, 10 - location.j);
    } else {
      return new Location(location.i, location.j);
    }
  }

  return {
    get playerSideMetadata() {
      return playerSideMetadata;
    },
    get opponentSideMetadata() {
      return opponentSideMetadata;
    },
    get isFlipped() {
      return isFlipped;
    },
    dispose,
    refreshBoardAfterStyleChange,
    setWagerRenderHandler,
    setWagerSlotLayouts,
    markWagerInitialStateReceived,
    suppressWagerPileTransition,
    isWagerWinAnimationPendingOrActive,
    clearWagerPiles,
    clearWagerPilesForNewMatch,
    setWagerPiles,
    showResolvedWager,
    resetLocalHumanSeriesOpponentAvatar,
    updateEmojiAndAuraIfNeeded,
    didGetPlayerProfile,
    getPlayersEmojiId,
    setupPlayerId,
    isMetadataSideDisplayedAtOpponentSlot,
    fastForwardInstructionsIfNeeded,
    showInstructionsText,
    flashPuzzleSuccess,
    flashPuzzleFailure,
    didToggleItemsStyleSet,
    hideBoardPlayersInfo,
    showBoardPlayersInfo,
    resetPlayersMetadataForSession,
    resetForNewGame,
    showRandomEmojisForLoopMode,
    showOpponentAsBotPlayer,
    toggleBoardFlipped,
    setBoardFlipped,
    setBoardMetadataDisplaySwapped,
    setInviteBotButtonVisible,
    applyInviteBotButtonLayout,
    setBotStrengthControlMode,
    setBotStrengthControlVisible,
    runMonsBoardAsDisplayWaitingAnimation,
    stopMonsBoardAsDisplayAnimations,
    hasMonsBoardDisplayAnimationRunning,
    recalculateDisplayNames,
    showVoiceReactionText,
    openBoardPlayerInfoProfile,
    removeItemsNotPresentIn,
    hideAllMoveStatuses,
    updateMoveStatuses,
    removeItem,
    showTimer,
    hideTimerCountdownDigits,
    updateScore,
    hideItemSelectionOrConfirmationOverlay,
    showEndTurnConfirmationOverlay,
    showItemSelection,
    putItem,
    setupSquare,
    setupGameInfoElements,
    didClickAndChangePlayerEmoji,
    setupBoard,
    removeHighlights,
    applyHighlights,
    popOpponentsEmoji,
    ...moveEffects,
    hasBasePlaceholder,
    didToggleBoardColors,
  };
}
