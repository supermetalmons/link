import { AssetsSet, currentAssetsSet, colors } from "../content/boardStyles";
import type { Location } from "../utils/gameModels";
import * as SVG from "../utils/svg";
import type { BoardRuntimeScheduler } from "./boardRuntimeScheduler";

export function createBoardSprites(
  scheduler: BoardRuntimeScheduler,
  instructions: { readonly talking: boolean },
) {
  const {
    setManagedBoardRaf,
    setManagedBoardInterval,
    cancelManagedBoardInterval,
  } = scheduler;
  const sparkleIntervals = new Map<SVGElement, number>();
  const animatedSpriteSheets = new WeakSet<SVGElement>();
  const stopSparkles = (item: SVGElement) => {
    const intervalId = sparkleIntervals.get(item);
    if (intervalId === undefined) return;
    sparkleIntervals.delete(item);
    cancelManagedBoardInterval(intervalId);
  };

  function setSpriteSheetClipRect(
    rect: SVGElement,
    image: SVGElement,
    frameWidth: number,
    frameHeight: number,
    isTalkingDude: boolean,
  ) {
    const baseX = parseFloat(
      image.getAttribute("data-base-x") || image.getAttribute("x") || "0",
    );
    const baseY = parseFloat(
      image.getAttribute("data-base-y") || image.getAttribute("y") || "0",
    );
    rect.setAttribute("x", baseX.toString());
    rect.setAttribute("y", baseY.toString());
    rect.setAttribute("width", (frameWidth * 100).toString());
    rect.setAttribute(
      "height",
      (frameHeight * (isTalkingDude ? 50 : 100)).toString(),
    );
  }

  function updateSpriteSheetClipRect(image: SVGElement) {
    const clipPathId = image.getAttribute("data-clip-path-id");
    if (!clipPathId) return;
    const svgRoot = image.ownerSVGElement;
    if (!svgRoot) return;
    const clipPath = svgRoot.querySelector(
      `#${clipPathId}`,
    ) as SVGElement | null;
    const rect = clipPath?.querySelector("rect") as SVGElement | null;
    if (!rect) return;
    const frameWidth = parseFloat(
      image.getAttribute("data-frame-width") || "1",
    );
    const frameHeight = parseFloat(
      image.getAttribute("data-frame-height") || "1",
    );
    const totalFrames = parseInt(
      image.getAttribute("data-total-frames") || "1",
      10,
    );
    const isTalkingDude = totalFrames === 5;
    setSpriteSheetClipRect(rect, image, frameWidth, frameHeight, isTalkingDude);
  }

  function startAnimation(
    image: SVGElement,
    keepStatic: boolean = false,
    isFainted: boolean = false,
  ): void {
    if (image.getAttribute("data-is-sprite-sheet") === "true") {
      const totalFrames = parseInt(
        image.getAttribute("data-total-frames") || "1",
        10,
      );
      const frameDuration = parseInt(
        image.getAttribute("data-frame-duration") || "169",
        10,
      );
      const frameWidth = parseFloat(
        image.getAttribute("data-frame-width") || "1",
      );
      const frameHeight = parseFloat(
        image.getAttribute("data-frame-height") || "1",
      );

      if (isFainted) {
        SVG.setSize(image, frameWidth, frameHeight * totalFrames);
      }

      const isTalkingDude = totalFrames === 5;

      const initialX = parseFloat(
        image.getAttribute("data-base-x") || image.getAttribute("x") || "0",
      );
      const initialY = parseFloat(
        image.getAttribute("data-base-y") || image.getAttribute("y") || "0",
      );
      const clipPathId = `clip-path-${Math.random().toString(36).slice(2, 11)}`;
      const clipPath = document.createElementNS(SVG.ns, "clipPath");
      clipPath.setAttribute("id", clipPathId);

      const rect = document.createElementNS(SVG.ns, "rect");
      setSpriteSheetClipRect(
        rect,
        image,
        frameWidth,
        frameHeight,
        isTalkingDude,
      );
      clipPath.appendChild(rect);

      const svgRoot = image.ownerSVGElement;
      if (svgRoot) {
        let defs = svgRoot.querySelector("defs");
        if (!defs) {
          defs = document.createElementNS(SVG.ns, "defs");
          svgRoot.insertBefore(defs, svgRoot.firstChild);
        }
        defs.appendChild(clipPath);
      } else {
        console.error("SVG root element not found.");
        return;
      }

      image.setAttribute("clip-path", `url(#${clipPathId})`);
      image.setAttribute("data-clip-path-id", clipPathId);

      if (!keepStatic) {
        let currentFrame = 0;
        let lastUpdateTime = Date.now();
        animatedSpriteSheets.add(image);

        function animate() {
          if (!animatedSpriteSheets.has(image) || !image.isConnected) {
            return;
          }

          const now = Date.now();
          if (now - lastUpdateTime >= frameDuration) {
            const baseX = parseFloat(
              image.getAttribute("data-base-x") || initialX.toString(),
            );
            const baseY = parseFloat(
              image.getAttribute("data-base-y") || initialY.toString(),
            );
            const x = baseX - currentFrame * frameWidth * 100;
            const y =
              isTalkingDude && instructions.talking ? baseY - 140 : baseY;
            image.setAttribute("x", x.toString());
            image.setAttribute("y", y.toString());

            currentFrame = (currentFrame + 1) % totalFrames;
            lastUpdateTime = now;
          }
          setManagedBoardRaf(animate);
        }

        setManagedBoardRaf(animate);
      }
    }
  }

  function removeItemAndCleanUpAnimation(item: SVGElement): void {
    stopSparkles(item);
    let spriteSheetItem: SVGElement | null = null;
    if (item.getAttribute("data-is-sprite-sheet") === "true") {
      spriteSheetItem = item;
    } else if (item.tagName === "g") {
      const spriteChild = Array.from(item.children).find(
        (child) => child.getAttribute("data-is-sprite-sheet") === "true",
      );
      if (spriteChild) {
        spriteSheetItem = spriteChild as SVGElement;
      }
    }

    if (spriteSheetItem) {
      animatedSpriteSheets.delete(spriteSheetItem);

      const clipPathId = spriteSheetItem.getAttribute("data-clip-path-id");
      if (clipPathId) {
        const svgRoot = spriteSheetItem.ownerSVGElement;
        if (svgRoot) {
          const clipPath = svgRoot.querySelector(`#${clipPathId}`);
          if (clipPath && clipPath.parentNode) {
            clipPath.parentNode.removeChild(clipPath);
          }
        }
      }
    }

    if (item.parentNode) {
      item.parentNode.removeChild(item);
    }
  }

  function addSparkles(item: SVGElement, location: Location) {
    const container = document.createElementNS(SVG.ns, "g");
    container.setAttribute("class", "item");
    container.setAttribute("data-grid-board-only", "true");
    item.appendChild(container);

    const mask = document.createElementNS(SVG.ns, "mask");
    mask.setAttribute("id", `mask-square-${location.toString()}`);

    const rect = document.createElementNS(SVG.ns, "rect");
    SVG.setFrame(rect, location.j, location.i, 1, 1);
    SVG.setFill(rect);

    mask.appendChild(rect);
    container.appendChild(mask);
    container.setAttribute("mask", `url(#mask-square-${location.toString()})`);

    const pixel = currentAssetsSet === AssetsSet.Pixel;
    const spawn = () => {
      if (!document.hidden) createSparkleParticle(location, container, pixel);
    };
    if (!pixel) spawn();
    const intervalId = setManagedBoardInterval(
      () => {
        if (!item.isConnected) {
          stopSparkles(item);
          return;
        }
        spawn();
      },
      pixel ? 230 : 400,
    );
    sparkleIntervals.set(item, intervalId);
  }

  function createSparkleParticle(
    location: Location,
    container: SVGElement,
    pixel: boolean,
  ) {
    const particle = (pixel ? sparkle : smoothSparkle).cloneNode(
      true,
    ) as SVGSVGElement;
    const y = location.i + Math.random();
    const size = pixel
      ? Math.random() * 0.05 + 0.075
      : Math.random() * 0.08 + 0.12;
    const opacity = pixel
      ? 0.3 + 0.42 * Math.random()
      : 0.45 + 0.4 * Math.random();
    SVG.setFrame(particle, location.j + Math.random(), y, size, size);
    SVG.setOpacity(particle, opacity);
    container.appendChild(particle);

    const velocity = 4 + 2 * Math.random();
    const duration = Math.random() + 2.5;
    const begin = `${particle.getCurrentTime()}s`;
    const animate = (
      attribute: "y" | "opacity",
      from: number,
      to: number,
      seconds: number,
    ) => {
      const animation = document.createElementNS(SVG.ns, "animate");
      animation.setAttribute("attributeName", attribute);
      animation.setAttribute("from", String(from));
      animation.setAttribute("to", String(to));
      animation.setAttribute("dur", `${seconds}s`);
      animation.setAttribute("fill", "freeze");
      animation.setAttribute("begin", begin);
      particle.appendChild(animation);
      return animation;
    };
    const rise = animate("y", y * 100, y * 100 - velocity * duration, duration);
    animate("opacity", opacity, 0, opacity / 0.15);
    rise.addEventListener("endEvent", () => particle.remove(), { once: true });
  }

  const sparkle = (() => {
    const svg = document.createElementNS(SVG.ns, "svg");
    SVG.setSizeStr(svg, "3", "3");
    svg.setAttribute("viewBox", "0 0 3 3");
    SVG.setFill(svg, "transparent");

    const rect1 = document.createElementNS(SVG.ns, "rect");
    SVG.setFrameStr(rect1, "0", "1", "3", "1");
    SVG.setFill(rect1, colors.sparkleLight);
    svg.appendChild(rect1);

    const rect2 = document.createElementNS(SVG.ns, "rect");
    SVG.setFrameStr(rect2, "1", "0", "1", "3");
    SVG.setFill(rect2, colors.sparkleLight);
    svg.appendChild(rect2);

    const rect3 = document.createElementNS(SVG.ns, "rect");
    SVG.setFrameStr(rect3, "1", "1", "1", "1");
    SVG.setFill(rect3, colors.sparkleDark);
    svg.appendChild(rect3);

    return svg;
  })();

  const smoothSparkle = (() => {
    const svg = document.createElementNS(SVG.ns, "svg");
    SVG.setSizeStr(svg, "3", "3");
    svg.setAttribute("viewBox", "0 0 3 3");
    SVG.setFill(svg, "transparent");

    const star = document.createElementNS(SVG.ns, "path");
    star.setAttribute(
      "d",
      "M1.5 0.1 Q1.62 1.38 2.9 1.5 Q1.62 1.62 1.5 2.9 Q1.38 1.62 0.1 1.5 Q1.38 1.38 1.5 0.1Z",
    );
    star.setAttribute("fill", colors.sparkleLight);
    star.setAttribute("opacity", "0.7");
    svg.appendChild(star);

    const center = document.createElementNS(SVG.ns, "circle");
    center.setAttribute("cx", "1.5");
    center.setAttribute("cy", "1.5");
    center.setAttribute("r", "0.28");
    center.setAttribute("fill", colors.sparkleLight);
    svg.appendChild(center);

    return svg;
  })();

  return {
    startAnimation,
    removeItemAndCleanUpAnimation,
    updateSpriteSheetClipRect,
    addSparkles,
  };
}
