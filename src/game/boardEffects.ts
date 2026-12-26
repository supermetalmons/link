import { colors, isPangchiuBoard } from "../content/boardStyles";
import { playSounds } from "../content/sounds";
import { Sound, type Location, type Trace } from "../utils/gameModels";
import * as SVG from "../utils/svg";
import {
  createBoardRuntimeScheduler,
  type BoardRuntimeScheduler,
} from "./boardRuntimeScheduler";

type Target = {
  readonly board: HTMLElement | null;
  readonly effectsLayer: HTMLElement | null;
  inBoardCoordinates(location: Location): Location;
};

export function createBoardEffects(target: Target) {
  const { inBoardCoordinates } = target;
  let particles: BoardRuntimeScheduler | null = null;
  let traceIndex = 0;
  const traces = new Map<Animation, () => void>();
  function getTraceColors(): [string, string] {
    const isGradient = !isPangchiuBoard();

    if (traceIndex === (isGradient ? 6 : 7)) {
      traceIndex = 0;
    }

    traceIndex += 1;

    const a = colors.getRainbow(traceIndex.toString());
    const b = colors.getRainbow((traceIndex + (isGradient ? 1 : 0)).toString());

    return [a!, b!];
  }

  function drawTrace(trace: Trace) {
    const { board } = target;
    if (!board) return;
    const from = inBoardCoordinates(trace.from);
    const to = inBoardCoordinates(trace.to);

    const gradient = document.createElementNS(SVG.ns, "linearGradient");
    gradient.setAttribute(
      "id",
      `trace-gradient-${from.toString()}-${to.toString()}`,
    );
    const colors = getTraceColors();

    const stop1 = document.createElementNS(SVG.ns, "stop");
    stop1.setAttribute("offset", "0%");
    stop1.setAttribute("stop-color", colors[1]);
    gradient.appendChild(stop1);

    const stop2 = document.createElementNS(SVG.ns, "stop");
    stop2.setAttribute("offset", "100%");
    stop2.setAttribute("stop-color", colors[0]);
    gradient.appendChild(stop2);
    board.appendChild(gradient);

    const rect = document.createElementNS(SVG.ns, "rect");
    const fromCenter = { x: from.j + 0.5, y: from.i + 0.5 };
    const toCenter = { x: to.j + 0.5, y: to.i + 0.5 };
    const dx = toCenter.x - fromCenter.x;
    const dy = toCenter.y - fromCenter.y;
    const length = Math.sqrt(dx * dx + dy * dy);
    const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
    const transform = `translate(${fromCenter.x * 100},${fromCenter.y * 100}) rotate(${angle})`;

    SVG.setFrame(rect, 0, -0.1, length, isPangchiuBoard() ? 0.23 : 0.2);
    rect.setAttribute("transform", transform);

    SVG.setFill(
      rect,
      `url(#trace-gradient-${from.toString()}-${to.toString()})`,
    );
    board.append(rect);

    const fadeOut = rect.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 2000,
      easing: isPangchiuBoard() ? "ease-in" : "ease-out",
    });

    const remove = () => {
      traces.delete(fadeOut);
      rect.remove();
      gradient.remove();
    };
    traces.set(fadeOut, remove);
    fadeOut.onfinish = remove;
  }

  type ParticleEffect = keyof typeof import("./particle-effects");

  async function renderEffect(name: ParticleEffect, at: Location) {
    const { effectsLayer } = target;
    if (!effectsLayer) return;
    const scheduler = (particles ??= createBoardRuntimeScheduler());
    const effects = await import("./particle-effects");
    if (scheduler.disposed) return;
    const draw = () =>
      effects[name]({
        location: inBoardCoordinates(at),
        effectsLayer,
        requestFrame: scheduler.setManagedBoardRaf,
      });
    if (name === "showPurpleBubbles") {
      scheduler.setManagedBoardTimeout(() => {
        playSounds([Sound.UsePotion]);
        draw();
      }, 300);
    } else draw();
  }

  function clear() {
    particles?.dispose();
    particles = null;
    target.effectsLayer?.replaceChildren();
    traceIndex = 0;
    for (const [animation, remove] of traces) {
      animation.cancel();
      remove();
    }
  }
  return {
    clear,
    drawTrace,
    indicateElectricHit: (at: Location) =>
      renderEffect("indicateElectricHit", at),
    indicatePotionUsage: (at: Location) =>
      renderEffect("showPurpleBubbles", at),
    indicateBombExplosion: (at: Location) =>
      renderEffect("indicateBombExplosion", at),
    indicateFlameGround: (at: Location) =>
      renderEffect("indicateFlameGround", at),
    indicateSpiritAction: (at: Location) =>
      renderEffect("indicateSpiritAction", at),
    indicateWaterSplash: (at: Location) =>
      renderEffect("indicateWaterSplash", at),
  };
}
