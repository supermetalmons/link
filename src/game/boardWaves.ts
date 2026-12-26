import {
  AssetsSet,
  currentAssetsSet,
  colors,
  isCustomPictureBoardEnabled,
} from "../content/boardStyles";
import { Location } from "../utils/gameModels";
import * as SVG from "../utils/svg";
import type { BoardRuntimeScheduler } from "./boardRuntimeScheduler";

type SmoothWaveRenderData = {
  path: SVGPathElement;
  xPoints: number[];
  yBase: number;
  scaledAmplitudes: number[];
  segments: string[];
  speed: number;
  phaseOffset: number;
};

type SmoothWaveAnimationData = {
  container: SVGGElement;
  waves: SmoothWaveRenderData[];
};

const smoothWavePointCount = 12;
const smoothWaveTaperMargin = 0.2;
const smoothWaveFrameIntervalMs = 1000 / 30;
const smoothWaveAngleStep = (2 * Math.PI) / smoothWavePointCount;
const smoothWaveCosStep = Math.cos(smoothWaveAngleStep);
const smoothWaveSinStep = Math.sin(smoothWaveAngleStep);

export function createBoardWaves(scheduler: BoardRuntimeScheduler) {
  const {
    cancelManagedBoardRaf,
    cancelManagedBoardTimeout,
    cancelManagedBoardInterval,
    setManagedBoardRaf,
    setManagedBoardTimeout,
    setManagedBoardInterval,
  } = scheduler;
  const elements: SVGGElement[] = [];
  const wavesIntervalIds = new Set<number>();
  const smoothWaveAnimations = new Set<SmoothWaveAnimationData>();
  let smoothWaveTickerRafId: number | null = null;
  let smoothWaveTickerTimeoutId: number | null = null;
  const wavesFrames: { [key: string]: SVGElement } = {};
  const waveCornerLocations = [
    new Location(0, 0),
    new Location(10, 0),
    new Location(0, 10),
    new Location(10, 10),
  ];
  const clearSmoothWaveAnimations = () => {
    cancelManagedBoardRaf(smoothWaveTickerRafId);
    cancelManagedBoardTimeout(smoothWaveTickerTimeoutId);
    smoothWaveTickerRafId = null;
    smoothWaveTickerTimeoutId = null;
    smoothWaveAnimations.clear();
  };

  const isSmoothWaveAnimationVisible = (animation: SmoothWaveAnimationData) =>
    animation.container.getAttribute("display") !== "none";

  const runSmoothWaveTicker = (timestamp: number) => {
    smoothWaveTickerRafId = null;
    if (smoothWaveAnimations.size === 0) {
      return;
    }
    for (const animation of smoothWaveAnimations) {
      if (!animation.container.isConnected) {
        smoothWaveAnimations.delete(animation);
        continue;
      }
      if (!isSmoothWaveAnimationVisible(animation)) {
        continue;
      }
      for (const wave of animation.waves) {
        updateFlowingWavePathData(
          wave,
          timestamp * wave.speed + wave.phaseOffset,
        );
      }
    }
    if (smoothWaveAnimations.size === 0) {
      return;
    }
    smoothWaveTickerTimeoutId = setManagedBoardTimeout(() => {
      smoothWaveTickerTimeoutId = null;
      smoothWaveTickerRafId = setManagedBoardRaf(runSmoothWaveTicker);
    }, smoothWaveFrameIntervalMs);
  };

  const scheduleSmoothWaveTickerNow = () => {
    if (
      smoothWaveAnimations.size === 0 ||
      smoothWaveTickerRafId !== null ||
      smoothWaveTickerTimeoutId !== null
    ) {
      return;
    }
    smoothWaveTickerRafId = setManagedBoardRaf(runSmoothWaveTicker);
  };

  function clear() {
    wavesIntervalIds.forEach((intervalId) => {
      cancelManagedBoardInterval(intervalId);
    });
    wavesIntervalIds.clear();
    clearSmoothWaveAnimations();
    for (const element of elements) element.remove();
    elements.length = 0;
  }

  function refresh(board: HTMLElement | null) {
    clear();
    if (!board || scheduler.disposed) return;
    for (const location of waveCornerLocations) addWaves(board, location);
  }

  function addWaves(board: HTMLElement, location: Location) {
    const wavesSquareElement = document.createElementNS(SVG.ns, "g");
    wavesSquareElement.setAttribute("data-grid-board-only", "true");
    wavesSquareElement.setAttribute("data-board-wave", "true");
    SVG.setHidden(wavesSquareElement, isCustomPictureBoardEnabled());
    wavesSquareElement.setAttribute(
      "transform",
      `translate(${location.j * 100}, ${location.i * 100})`,
    );
    SVG.setOpacity(wavesSquareElement, 0.5);
    elements.push(wavesSquareElement);
    board.appendChild(wavesSquareElement);

    if (currentAssetsSet !== AssetsSet.Pixel) {
      wavesSquareElement.appendChild(
        createSmoothWavesFrame(wavesSquareElement),
      );
      return;
    }

    let frameIndex = 0;
    wavesSquareElement.appendChild(getWavesFrame(location, frameIndex));
    const intervalId = setManagedBoardInterval(() => {
      frameIndex = (frameIndex + 1) % 9;
      wavesSquareElement.innerHTML = "";
      wavesSquareElement.appendChild(getWavesFrame(location, frameIndex));
    }, 200);
    wavesIntervalIds.add(intervalId);
  }

  function createSmoothWavesFrame(container: SVGGElement) {
    const frame = document.createElementNS(SVG.ns, "g");

    const background = document.createElementNS(SVG.ns, "rect");
    SVG.setFrame(background, 0, 0, 1, 1);
    SVG.setFill(background, colors.manaPool);
    SVG.setOpacity(background, 0.14);
    background.setAttribute("class", "poolBackground");
    frame.appendChild(background);

    const pixel = 1 / 32;
    const waves: SmoothWaveRenderData[] = [];

    for (let i = 0; i < 10; i++) {
      const width = (Math.floor(Math.random() * 4) + 3) * pixel;
      const x = Math.random() * (1 - width);
      const y = pixel * (2 + i * 3) + pixel * 0.35;
      const amplitude = pixel * (0.42 + Math.random() * 0.2);
      const opacity = 0.56 + Math.random() * 0.18;
      const isWave1 = i % 2 === 0;
      const path = document.createElementNS(SVG.ns, "path");
      path.setAttribute("class", `${isWave1 ? "wave1" : "wave2"} smooth-wave`);
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", isWave1 ? colors.wave1 : colors.wave2);
      path.setAttribute("stroke-width", (pixel * 130).toString());
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
      SVG.setOpacity(path, opacity);
      const speed = 0.003 + Math.random() * 0.0012;
      const phaseOffset = Math.random() * Math.PI * 2;
      const wave = buildFlowingWaveRenderData(
        path,
        x,
        y,
        width,
        amplitude,
        speed,
        phaseOffset,
      );
      updateFlowingWavePathData(wave, phaseOffset);
      frame.appendChild(path);
      waves.push(wave);
    }

    const animation: SmoothWaveAnimationData = {
      container,
      waves,
    };
    smoothWaveAnimations.add(animation);
    scheduleSmoothWaveTickerNow();

    return frame;
  }

  function getSmoothWaveTaper(t: number): number {
    if (t < smoothWaveTaperMargin) {
      return 0.5 * (1 - Math.cos((Math.PI * t) / smoothWaveTaperMargin));
    }
    if (t > 1 - smoothWaveTaperMargin) {
      return 0.5 * (1 - Math.cos((Math.PI * (1 - t)) / smoothWaveTaperMargin));
    }
    return 1;
  }

  function buildFlowingWaveRenderData(
    path: SVGPathElement,
    x: number,
    y: number,
    width: number,
    amplitude: number,
    speed: number,
    phaseOffset: number,
  ): SmoothWaveRenderData {
    const xPoints = new Array<number>(smoothWavePointCount + 1);
    const scaledAmplitudes = new Array<number>(smoothWavePointCount + 1);
    for (let i = 0; i <= smoothWavePointCount; i++) {
      const t = i / smoothWavePointCount;
      xPoints[i] = (x + width * t) * 100;
      scaledAmplitudes[i] = amplitude * getSmoothWaveTaper(t) * 100;
    }
    return {
      path,
      xPoints,
      yBase: y * 100,
      scaledAmplitudes,
      segments: new Array<string>(smoothWavePointCount + 1),
      speed,
      phaseOffset,
    };
  }

  function updateFlowingWavePathData(
    wave: SmoothWaveRenderData,
    phase: number,
  ): void {
    let sinPhase = Math.sin(phase);
    let cosPhase = Math.cos(phase);
    for (let i = 0; i <= smoothWavePointCount; i++) {
      wave.segments[i] =
        (i === 0 ? "M" : "L") +
        wave.xPoints[i] +
        " " +
        (wave.yBase + wave.scaledAmplitudes[i]! * sinPhase);
      const nextSin =
        sinPhase * smoothWaveCosStep + cosPhase * smoothWaveSinStep;
      const nextCos =
        cosPhase * smoothWaveCosStep - sinPhase * smoothWaveSinStep;
      sinPhase = nextSin;
      cosPhase = nextCos;
    }
    wave.path.setAttribute("d", wave.segments.join(" "));
  }

  function getWavesFrame(location: Location, frameIndex: number) {
    const pixel = 1 / 32;
    const key = location.toString() + frameIndex.toString();
    if (!wavesFrames[key]) {
      if (frameIndex === 0) {
        const frame = document.createElementNS(SVG.ns, "g");
        for (let i = 0; i < 10; i++) {
          const width = (Math.floor(Math.random() * 4) + 3) * pixel;
          const x = Math.random() * (1 - width);
          const y = pixel * (2 + i * 3);
          const baseColor = i % 2 === 0 ? colors.wave1 : colors.wave2;

          const baseBottomRect = document.createElementNS(SVG.ns, "rect");
          SVG.setFrame(baseBottomRect, x, y, width, pixel);
          SVG.setFill(baseBottomRect, baseColor);
          baseBottomRect.setAttribute(
            "class",
            `wave-bottom ${i % 2 === 0 ? "wave1" : "wave2"}`,
          );

          const slidingBottomRect = document.createElementNS(SVG.ns, "rect");
          SVG.setFrame(slidingBottomRect, x + width, y, 0, pixel);
          SVG.setFill(slidingBottomRect, colors.manaPool);
          slidingBottomRect.setAttribute("class", "wave-bottom poolBackground");

          const slidingTopRect = document.createElementNS(SVG.ns, "rect");
          SVG.setFrame(slidingTopRect, x + width, y - pixel, 0, pixel);
          SVG.setFill(slidingTopRect, baseColor);
          slidingTopRect.setAttribute(
            "class",
            `wave-top ${i % 2 === 0 ? "wave1" : "wave2"}`,
          );

          frame.appendChild(baseBottomRect);
          frame.appendChild(slidingTopRect);
          frame.appendChild(slidingBottomRect);
        }
        wavesFrames[key] = frame;
      } else {
        const prevKey = location.toString() + (frameIndex - 1).toString();
        const frame = wavesFrames[prevKey]!.cloneNode(true) as SVGElement;

        const baseBottomRects = frame.querySelectorAll(
          ".wave-bottom:not(.poolBackground)",
        );
        const slidingBottomRects = frame.querySelectorAll(
          ".wave-bottom.poolBackground",
        );
        const slidingTopRects = frame.querySelectorAll(".wave-top");

        for (let i = 0; i < baseBottomRects.length; i++) {
          const baseBottomRect = baseBottomRects[i]!;
          const slidingBottomRect = slidingBottomRects[i]!;
          const slidingTopRect = slidingTopRects[i]!;
          const baseX =
            parseFloat(baseBottomRect.getAttribute("x") ?? "0") / 100;
          const baseWidth =
            parseFloat(baseBottomRect.getAttribute("width") ?? "0") / 100;
          let sliderX = baseX + baseWidth - pixel * frameIndex;
          const attemptedWidth = Math.min(frameIndex, 3) * pixel;
          const visibleWidth = (() => {
            if (sliderX < baseX) {
              if (sliderX + attemptedWidth <= baseX) {
                return 0;
              } else {
                const visible = attemptedWidth - baseX + sliderX;
                if (visible < pixel / 2) {
                  return 0;
                } else {
                  sliderX = baseX;
                  return visible;
                }
              }
            } else {
              return attemptedWidth;
            }
          })();
          slidingBottomRect.setAttribute("x", (sliderX * 100).toString());
          slidingTopRect.setAttribute("x", (sliderX * 100).toString());
          slidingBottomRect.setAttribute(
            "width",
            (visibleWidth * 100).toString(),
          );
          slidingTopRect.setAttribute("width", (visibleWidth * 100).toString());
        }
        wavesFrames[key] = frame;
      }
    }
    return wavesFrames[key];
  }

  function updateColors() {
    const wave1Color = colors.wave1;
    const wave2Color = colors.wave2;
    const manaColor = colors.manaPool;

    const applyWaveColors = (root: ParentNode) => {
      const wave1Elements = root.querySelectorAll(".wave1");
      const wave2Elements = root.querySelectorAll(".wave2");
      const poolElements = root.querySelectorAll(".poolBackground");

      wave1Elements.forEach((element) => {
        if (element instanceof SVGElement) {
          if (element.classList.contains("smooth-wave")) {
            element.setAttribute("stroke", wave1Color);
          } else {
            SVG.setFill(element, wave1Color);
          }
        }
      });

      wave2Elements.forEach((element) => {
        if (element instanceof SVGElement) {
          if (element.classList.contains("smooth-wave")) {
            element.setAttribute("stroke", wave2Color);
          } else {
            SVG.setFill(element, wave2Color);
          }
        }
      });

      poolElements.forEach((element) => {
        if (element instanceof SVGElement) {
          SVG.setFill(element, manaColor);
        }
      });
    };

    Object.values(wavesFrames).forEach((frame) => {
      applyWaveColors(frame);
    });

    elements.forEach(applyWaveColors);
  }
  return { refresh, clear, updateColors };
}
