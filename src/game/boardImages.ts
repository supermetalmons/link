import { loadGameAssets } from "../assets/gameAssetsLoader";
import { AssetsSet, currentAssetsSet } from "../content/boardStyles";
import { getCurrentRouteState } from "../navigation/routeState";
import { getMonId, getMonsSelection } from "../utils/namedMons";
import { storage } from "../utils/storage";
import * as SVG from "../utils/svg";

let animated = storage.getIsExperimentingWithSprites(false);

export function animatedMonsEnabled() {
  return animated;
}

export function setAnimatedMonsPreference(value: boolean) {
  animated = value;
}

async function loadSources() {
  const set = currentAssetsSet;
  const [{ gameAssets: assets }, sprites] = await Promise.all([
    loadGameAssets(set),
    animated ? import(`../assets/monsSprites`) : null,
  ]);
  return { set, assets, sprites };
}

let sources = await loadSources();

export function boardImagesNeedRefresh() {
  return sources.set !== currentAssetsSet || !!sources.sprites !== animated;
}

export async function refreshBoardImageSources() {
  const next = await loadSources();
  if (next.set === currentAssetsSet && !!next.sprites === animated)
    sources = next;
}

type Mon = "demon" | "angel" | "drainer" | "spirit" | "mystic";
type OpponentImages = Record<`${Mon}B`, SVGElement>;

export function createBoardImages(previousOpponent?: OpponentImages) {
  const { assets, sprites } = sources;
  const selected =
    sprites &&
    storage.getProfileId("") &&
    getCurrentRouteState().mode !== "watch"
      ? getMonsSelection(false, null)
      : null;
  function mon(kind: Mon) {
    if (!sprites) return loadImage(assets[kind], kind);
    const sprite = selected
      ? sprites.getSpriteByKey(getMonId(kind, selected[kind]))
      : sprites.getRandomSpriteOfType(kind);
    return loadImage(sprite, kind, true);
  }
  function opponent(kind: Mon) {
    const key = `${kind}B` as const;
    if (!sprites) return loadImage(assets[key], key);
    const previous = previousOpponent?.[key];
    if (previous?.getAttribute("data-is-sprite-sheet") === "true")
      return previous;
    return loadImage(sprites.getRandomSpriteOfType(kind), key, true);
  }
  return {
    assets,
    drainer: mon("drainer"),
    angel: mon("angel"),
    demon: mon("demon"),
    spirit: mon("spirit"),
    mystic: mon("mystic"),
    drainerB: opponent("drainer"),
    angelB: opponent("angel"),
    demonB: opponent("demon"),
    spiritB: opponent("spirit"),
    mysticB: opponent("mystic"),
    mana: loadImage(assets.mana, "mana"),
    manaB: loadImage(assets.manaB, "manaB"),
    bombOrPotion: loadImage(assets.bombOrPotion, "bombOrPotion"),
    bomb: loadImage(assets.bomb, "bomb"),
    supermana: loadImage(assets.supermana, "supermana"),
    supermanaSimple: loadImage(assets.supermanaSimple, "supermanaSimple"),
  };
}

export function loadImage(
  data: string,
  assetType: string,
  isSpriteSheet: boolean = false,
): SVGElement {
  if (assetType !== "nonGame" && assetType !== "statusMoveEmoji") {
    return loadBoardAssetImage(data, assetType, isSpriteSheet);
  }
  const image = document.createElementNS(SVG.ns, "image");
  SVG.setImage(image, data);
  SVG.setSize(image, 1, 1);
  image.setAttribute("class", "item");
  image.setAttribute("data-asset-type", assetType);
  return image;
}

function loadBoardAssetImage(
  data: string,
  assetType: string,
  isSpriteSheet: boolean = false,
): SVGElement {
  const isTalkingDude = assetType === "talkingDude";
  const foreignObject = document.createElementNS(SVG.ns, "foreignObject");
  SVG.setSize(foreignObject, 1, 1);
  foreignObject.setAttribute("class", "item");
  foreignObject.setAttribute("data-asset-type", assetType);

  const div = document.createElement("div");
  div.style.width = "100%";
  div.style.height = "100%";
  div.style.backgroundImage = `url(data:image/webp;base64,${data})`;
  div.style.backgroundSize = "100%";
  div.style.backgroundRepeat = "no-repeat";

  if (currentAssetsSet === AssetsSet.Pixel || isSpriteSheet || isTalkingDude) {
    div.style.imageRendering = "pixelated";
  }

  foreignObject.appendChild(div);

  if (isSpriteSheet) {
    foreignObject.setAttribute("data-is-sprite-sheet", "true");
    foreignObject.setAttribute("data-total-frames", isTalkingDude ? "5" : "4");
    foreignObject.setAttribute("data-frame-duration", "169");
    foreignObject.setAttribute("data-frame-width", isTalkingDude ? "1.4" : "1");
    foreignObject.setAttribute(
      "data-frame-height",
      isTalkingDude ? "2.8" : "1",
    );
    const totalFrames = parseInt(
      foreignObject.getAttribute("data-total-frames") || "1",
      10,
    );
    const frameWidth = parseFloat(
      foreignObject.getAttribute("data-frame-width") || "1",
    );
    const frameHeight = parseFloat(
      foreignObject.getAttribute("data-frame-height") || "1",
    );
    SVG.setSize(foreignObject, frameWidth * totalFrames, frameHeight);
  }

  return foreignObject;
}
