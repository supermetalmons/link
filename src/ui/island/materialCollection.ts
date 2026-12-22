import type { MiningMaterialName as MaterialName } from "@mons/shared/mining";
import { getCachedMaterialImageUrl } from "../../resources/materialImageResources";
import { computeOverlapArea, type Bounds } from "./geometry";
import type { createDudeAnimation } from "./dudeAnimation";

type PullRect = Pick<DOMRect, "left" | "top" | "width" | "height">;
type MaterialPull = { name: MaterialName; rect: PullRect };
type MaterialDrop = {
  name: MaterialName;
  el: {
    isConnected: boolean;
    getBoundingClientRect(): PullRect & Bounds;
    remove(): void;
  };
  shadow: { remove(): void };
};
type MaterialTarget = {
  getBoundingClientRect(): PullRect;
  querySelector(selector: "img"): { getBoundingClientRect(): PullRect } | null;
};
type MaterialAmounts = Record<MaterialName, number>;
type EffectsContainer = { current: HTMLDivElement | null };

function getIslandEffectsContainer(fxContainerRef: EffectsContainer) {
  let fxContainer = fxContainerRef.current;
  if (!fxContainer) {
    fxContainer = document.createElement("div");
    fxContainer.style.position = "fixed";
    fxContainer.style.left = "0";
    fxContainer.style.top = "0";
    fxContainer.style.right = "0";
    fxContainer.style.bottom = "0";
    fxContainer.style.pointerEvents = "none";
    fxContainer.style.zIndex = "90005";
    fxContainerRef.current = fxContainer;
    document.body.appendChild(fxContainer);
  }
  return fxContainer;
}

export function createMaterialCollection<Drop extends MaterialDrop>({
  materialDropsRef,
  getDudeBounds,
  getHeroRect,
  materialItemRefs,
  fxContainerRef,
  amountsDecoupledRef,
  setMaterialAmounts,
  playSheetAnimation,
  playCollectionSound,
}: {
  materialDropsRef: { current: Drop[] };
  getDudeBounds(): Bounds;
  getHeroRect(): PullRect | undefined;
  materialItemRefs: {
    current: Partial<Record<MaterialName, MaterialTarget | null>>;
  };
  fxContainerRef: EffectsContainer;
  amountsDecoupledRef: { current: boolean };
  setMaterialAmounts(
    update: (previous: MaterialAmounts) => MaterialAmounts,
  ): void;
  playSheetAnimation: ReturnType<typeof createDudeAnimation>["play"];
  playCollectionSound(): void;
}) {
  let queue: MaterialPull[] = [];
  let frame: number | null = null;
  const activeEffects = new Map<HTMLImageElement[], number>();

  function animate(
    images: HTMLImageElement[],
    durationMs: number,
    draw: (progress: number) => void,
  ) {
    const start = performance.now();
    function step(now: number) {
      if (!activeEffects.has(images)) return;
      const t = Math.min(1, (now - start) / durationMs);
      draw(1 - Math.pow(1 - t, 3));
      if (t < 1) {
        activeEffects.set(images, requestAnimationFrame(step));
      } else {
        activeEffects.delete(images);
        for (const image of images) image.remove();
      }
    }
    activeEffects.set(images, requestAnimationFrame(step));
  }

  function spawnIconParticles(
    sourceEl: Pick<MaterialTarget, "getBoundingClientRect">,
    src: string,
  ) {
    const numParticles = 10;
    const durationMs = 420;
    const rect = sourceEl.getBoundingClientRect();
    const startX = rect.left + rect.width / 2;
    const startY = rect.top + rect.height / 2;
    const baseSize = Math.max(14, Math.min(28, rect.width * 0.7));
    const els: HTMLImageElement[] = [];
    const fxContainer = getIslandEffectsContainer(fxContainerRef);
    for (let i = 0; i < numParticles; i++) {
      const el = document.createElement("img");
      el.src = src;
      el.draggable = false;
      el.style.position = "absolute";
      el.style.left = "0";
      el.style.top = "0";
      el.style.width = `${baseSize}px`;
      el.style.height = `${baseSize}px`;
      el.style.pointerEvents = "none";
      el.style.zIndex = "90003";
      el.style.backfaceVisibility = "hidden";
      el.style.transform = `translate(${startX - baseSize / 2}px, ${startY - baseSize / 2}px) scale(1)`;
      el.style.opacity = "1";
      el.setAttribute("data-fx", "icon-particle");
      fxContainer.appendChild(el);
      els.push(el);
    }
    const angles = els.map(
      (_, i) =>
        (i / numParticles) * Math.PI * 2 +
        Math.random() * (Math.PI / numParticles) -
        Math.PI / 2,
    );
    const distances = els.map(() => 60 + Math.random() * 80);
    const rotations = els.map(() => (Math.random() - 0.5) * 0.4);
    animate(els, durationMs, (e) => {
      for (let i = 0; i < els.length; i++) {
        const dx = Math.cos(angles[i]!) * distances[i]! * e;
        const dy =
          Math.sin(angles[i]!) * distances[i]! * e +
          0.35 * distances[i]! * e * e;
        const s = 1 - 0.35 * e;
        const r = rotations[i]! * 90 * e;
        els[i]!.style.transform =
          `translate(${startX - baseSize / 2 + dx}px, ${startY - baseSize / 2 + dy}px) scale(${s}) rotate(${r}deg)`;
        els[i]!.style.opacity = `${1 - e}`;
      }
    });
  }

  function pullMaterialToBar({ name, rect: fromRect }: MaterialPull) {
    const url = getCachedMaterialImageUrl(name);
    if (!url) return;
    const host = materialItemRefs.current[name];
    if (!host) return;
    const toRect = (host.querySelector("img") ?? host).getBoundingClientRect();
    const fxContainer = getIslandEffectsContainer(fxContainerRef);
    const startX = fromRect.left + fromRect.width / 2;
    const startY = fromRect.top + fromRect.height / 2;
    const endX = toRect.left + toRect.width / 2;
    const endY = toRect.top + toRect.height / 2;
    const startW = Math.max(1, fromRect.width);
    const startH = Math.max(1, fromRect.height);
    const endW = Math.max(1, toRect.width);
    const endH = Math.max(1, toRect.height);

    const img = document.createElement("img");
    img.src = url;
    img.draggable = false;
    img.style.position = "absolute";
    img.style.left = "0";
    img.style.top = "0";
    img.style.width = `${startW}px`;
    img.style.height = `${startH}px`;
    img.style.pointerEvents = "none";
    img.style.zIndex = "90006";
    img.style.backfaceVisibility = "hidden";
    img.style.transform = `translate(${startX - startW / 2}px, ${startY - startH / 2}px) scale(1)`;
    img.style.opacity = "1";
    img.setAttribute("data-fx", "material-pull");
    fxContainer.appendChild(img);

    animate([img], 500, (e) => {
      const bx = startX + (endX - startX) * e;
      const by = startY + (endY - startY) * e;
      const o = 1 - 0.1 * e;
      const w = startW + (endW - startW) * e;
      const h = startH + (endH - startH) * e;
      img.style.width = `${w}px`;
      img.style.height = `${h}px`;
      img.style.transform = `translate(${bx - w / 2}px, ${by - h / 2}px) scale(1)`;
      img.style.opacity = `${o}`;
    });
    if (amountsDecoupledRef.current) {
      setMaterialAmounts((prev) => ({
        ...prev,
        [name]: prev[name] + 1,
      }));
    }
  }

  function flush() {
    frame = null;
    const pulls = queue;
    queue = [];
    for (const pull of pulls) pullMaterialToBar(pull);
  }

  function collect() {
    const drops = materialDropsRef.current;
    if (!drops.length) return;
    const dude = getDudeBounds();
    const hero = getHeroRect();
    if (!hero) return;
    const width = Math.max(1, hero.width);
    const height = Math.max(1, hero.height);
    const collected: Drop[] = [];
    const pulls: MaterialPull[] = [];
    for (const drop of drops) {
      if (!drop.el.isConnected) {
        collected.push(drop);
        continue;
      }
      const rect = drop.el.getBoundingClientRect();
      const left = (rect.left - hero.left) / width;
      const right = (rect.right - hero.left) / width;
      const top = (rect.top - hero.top) / height;
      const bottom = (rect.bottom - hero.top) / height;
      const area = Math.max(0, right - left) * Math.max(0, bottom - top);
      const overlap = computeOverlapArea(dude, { left, top, right, bottom });
      if (area > 0 && overlap / area > 0.55) {
        collected.push(drop);
        pulls.push({ name: drop.name, rect });
      }
    }
    if (!collected.length) return;
    for (const drop of collected) {
      try {
        drop.el.remove();
      } catch {}
      try {
        drop.shadow.remove();
      } catch {}
    }
    const removed = new Set(collected);
    materialDropsRef.current = drops.filter((drop) => !removed.has(drop));
    if (pulls.length) {
      queue.push(...pulls);
      frame ??= requestAnimationFrame(flush);
    }
    playCollectionSound();
  }

  function startWalkingAnimation() {
    playSheetAnimation("walking", {
      onStep() {
        try {
          collect();
        } catch {}
      },
    });
  }

  function dispose() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    queue = [];
    for (const [images, id] of activeEffects) {
      cancelAnimationFrame(id);
      for (const image of images) image.remove();
    }
    activeEffects.clear();
  }

  return { startWalkingAnimation, spawnIconParticles, dispose };
}
