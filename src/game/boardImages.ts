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
type RandomSprites = Partial<Record<Mon, string>>;

export function getProfileMonSprites() {
  const { sprites } = sources;
  if (!sprites || getCurrentRouteState().mode === "watch") return;
  if (!storage.getProfileId("")) return;
  const selected = getMonsSelection(false, null);
  return (kind: Mon) => sprites.getSpriteByKey(getMonId(kind, selected[kind]));
}

export function createBoardImages(
  profileColor: "white" | "black" | null = "white",
  randomSprites: { player: RandomSprites; opponent: RandomSprites } = {
    player: {},
    opponent: {},
  },
) {
  const { assets, sprites } = sources;
  const profileSprite = profileColor ? getProfileMonSprites() : undefined;
  function mon(kind: Mon, color: "white" | "black") {
    const key = color === "black" ? (`${kind}B` as const) : kind;
    if (!sprites) return loadImage(assets[key], key);
    const player = color === (profileColor ?? "white");
    const random = player ? randomSprites.player : randomSprites.opponent;
    const selected = player ? profileSprite?.(kind) : undefined;
    return loadImage(
      selected ?? (random[kind] ??= sprites.getRandomSpriteOfType(kind)),
      key,
      true,
    );
  }
  return {
    assets,
    animated: !!sprites,
    profileColor,
    randomSprites,
    drainer: mon("drainer", "white"),
    angel: mon("angel", "white"),
    demon: mon("demon", "white"),
    spirit: mon("spirit", "white"),
    mystic: mon("mystic", "white"),
    drainerB: mon("drainer", "black"),
    angelB: mon("angel", "black"),
    demonB: mon("demon", "black"),
    spiritB: mon("spirit", "black"),
    mysticB: mon("mystic", "black"),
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
