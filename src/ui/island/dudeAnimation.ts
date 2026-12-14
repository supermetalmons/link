import { DUDE_FRAME_COUNT, DUDE_SHEET_ROWS } from "./layout";

const animations = {
  mining: { row: 0, frameMs: 175, firstFrame: 0, loop: false },
  walking: { row: 1, frameMs: 120, firstFrame: 1, loop: true },
  petting: { row: 2, frameMs: 175, firstFrame: 0, loop: false },
  standing: { row: 3, frameMs: 200, firstFrame: 0, loop: true },
};

type Kind = keyof typeof animations;
type Layer = {
  style: Pick<
    CSSStyleDeclaration,
    "setProperty" | "removeProperty" | "transform"
  >;
};
type Sprite = {
  wrap: Layer | null;
  frame: Layer | null;
  strip: Layer | null;
  sheet: Pick<HTMLImageElement, "naturalWidth" | "naturalHeight"> | null;
};

function draw(strip: Layer, kind: Kind, frame: number) {
  const x = frame * (100 / DUDE_FRAME_COUNT);
  const y = animations[kind].row * (100 / DUDE_SHEET_ROWS);
  strip.style.transform = `translate(${-x}%, ${-y}%)`;
}

export function createDudeAnimation(
  readSprite: () => Sprite,
  clock: Pick<
    Window,
    "requestAnimationFrame" | "cancelAnimationFrame"
  > = window,
) {
  let active: { kind: Kind; frame: number; raf: number } | null = null;

  function stop() {
    if (active) clock.cancelAnimationFrame(active.raf);
    active = null;
  }

  function resize() {
    const { wrap, frame, strip, sheet } = readSprite();
    if (
      !wrap ||
      !frame ||
      !strip ||
      !sheet?.naturalWidth ||
      !sheet.naturalHeight
    )
      return null;
    const aspect =
      sheet.naturalWidth /
      DUDE_FRAME_COUNT /
      (sheet.naturalHeight / DUDE_SHEET_ROWS);
    wrap.style.setProperty("--dude-frame-aspect", String(aspect));
    frame.style.setProperty("--dude-frame-aspect", String(aspect));
    strip.style.setProperty("--dude-frame-count", String(DUDE_FRAME_COUNT));
    strip.style.setProperty("--dude-strip-rows", String(DUDE_SHEET_ROWS));
    wrap.style.removeProperty("width");
    frame.style.removeProperty("width");
    frame.style.removeProperty("height");
    strip.style.removeProperty("width");
    strip.style.removeProperty("height");
    draw(strip, active?.kind ?? "standing", active?.frame ?? 0);
    return strip;
  }

  function play(kind: Kind, options?: { onStep?: () => void }) {
    if (active?.kind === kind) return;
    const { wrap, sheet } = readSprite();
    if (!wrap || !sheet) return;
    stop();
    const { frameMs, firstFrame, loop } = animations[kind];
    let retries = 0;

    function init(start: number) {
      if (active !== animation) return;
      const strip = resize();
      if (!strip) {
        if (retries++ < 5) animation.raf = clock.requestAnimationFrame(init);
        else stop();
        return;
      }

      const step = (now: number) => {
        if (active !== animation) return;
        const elapsed = Math.floor((now - start) / frameMs);
        const frame = loop
          ? (firstFrame + elapsed) % DUDE_FRAME_COUNT
          : Math.min(elapsed, DUDE_FRAME_COUNT - 1);
        if (animation.frame !== frame) {
          animation.frame = frame;
          draw(strip, kind, frame);
        }
        options?.onStep?.();
        if (active !== animation) return;
        if (!loop && elapsed >= DUDE_FRAME_COUNT) play("standing");
        else animation.raf = clock.requestAnimationFrame(step);
      };
      animation.raf = clock.requestAnimationFrame(step);
    }

    const animation = {
      kind,
      frame: firstFrame,
      raf: clock.requestAnimationFrame(init),
    };
    active = animation;
  }

  return {
    get kind() {
      return active?.kind;
    },
    play,
    stop,
    resize,
  };
}
