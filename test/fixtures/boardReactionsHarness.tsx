import React, { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import {
  BoardReactionsLayer,
  type BoardReactionsLayerHandle,
} from "../../src/ui/BoardReactionsLayer.tsx";
import { showVideoReaction } from "../../src/ui/controls/boardReactionPort.ts";
import { requireValue } from "./browserAssertions";
import { settle } from "./reactAct";

const root = createRoot(requireValue(document.getElementById("root")));
const timers = new Map<number, { callback: () => void; due: number }>();
const playRequests: (PromiseWithResolvers<void> | null)[] = [];
let nextTimerId = 0;
let now = 1000000;
let visibility = "visible";
let layer: React.RefObject<BoardReactionsLayerHandle | null>;
let parentRenders = 0;
let mountSetups = 0;
let pendingPlayback = false;
Date.now = () => now;
Object.defineProperty(document, "visibilityState", { get: () => visibility });
HTMLMediaElement.prototype.play = function () {
  const request = pendingPlayback ? Promise.withResolvers<void>() : null;
  playRequests.push(request);
  return request?.promise ?? Promise.resolve();
};
document.addEventListener(
  "error",
  (event) => {
    if (event.isTrusted && event.target instanceof HTMLMediaElement)
      event.stopImmediatePropagation();
  },
  true,
);
const setTrackedTimeout = (callback: () => void, delay: number) => {
  const id = ++nextTimerId;
  timers.set(id, { callback, due: now + delay });
  return id;
};
const clearTrackedTimeout = (id: number | null) => {
  if (id !== null) timers.delete(id);
};
const viewport = { left: 12, top: 20, width: 440, height: 564 };
function Probe({
  hasViewport,
  pangchiu,
  mountReaction,
}: {
  hasViewport: boolean;
  pangchiu: boolean;
  mountReaction: number | null;
}) {
  parentRenders++;
  const ref = useRef<BoardReactionsLayerHandle>(null);
  layer = ref;
  useEffect(() => {
    if (mountReaction !== null) {
      mountSetups++;
      showVideoReaction(false, mountReaction);
    }
    return () => timers.clear();
  }, [mountReaction]);
  return (
    <BoardReactionsLayer
      ref={ref}
      viewportRect={hasViewport ? viewport : null}
      isPangchiuBoardLayout={pangchiu}
      setTrackedTimeout={setTrackedTimeout}
      clearTrackedTimeout={clearTrackedTimeout}
      wagerLayer={<div id="wagers" />}
    >
      <div id="overlay" />
    </BoardReactionsLayer>
  );
}
const run = flushSync;
function video(opponent: boolean) {
  const container = requireValue(document.querySelector("#root > div"));
  return requireValue(
    container.children[opponent ? 1 : 2]?.querySelector("video"),
  );
}
const harness = {
  render(
    hasViewport = true,
    pangchiu = false,
    mountReaction: number | null = null,
  ) {
    run(() =>
      root.render(
        <React.StrictMode>
          <Probe
            hasViewport={hasViewport}
            pangchiu={pangchiu}
            mountReaction={mountReaction}
          />
        </React.StrictMode>,
      ),
    );
  },
  show(opponent: boolean, id: number) {
    run(() => showVideoReaction(opponent, id));
  },
  advance(ms: number, runTimers = true) {
    const target = now + ms;
    if (runTimers) {
      while (true) {
        const next = [...timers]
          .filter(([, timer]) => timer.due <= target)
          .sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) break;
        now = next[1].due;
        timers.delete(next[0]);
        run(next[1].callback);
      }
    }
    now = target;
  },
  playing(opponent: boolean, duration: number, currentTime = 0) {
    const target = video(opponent);
    Object.defineProperty(target, "duration", {
      configurable: true,
      value: duration,
    });
    target.currentTime = currentTime;
    run(() => target.dispatchEvent(new Event("playing")));
  },
  error(opponent: boolean, source = false) {
    const target = source
      ? requireValue(video(opponent).querySelector("source"))
      : video(opponent);
    run(() => target.dispatchEvent(new Event("error", { bubbles: true })));
  },
  resume(eventName: string, nextVisibility = "visible") {
    visibility = nextVisibility;
    const target = eventName === "visibilitychange" ? document : window;
    run(() => target.dispatchEvent(new Event(eventName)));
  },
  clear(fade = false) {
    run(() => {
      timers.clear();
      const handle = requireValue(layer.current);
      handle.resetTimeoutRefs();
      handle.clear(fade);
    });
  },
  pendingPlayback(value: boolean) {
    pendingPlayback = value;
  },
  async rejectPlay(index: number, name: string) {
    await settle(() =>
      requireValue(playRequests[index]).reject(
        Object.assign(new Error(name), { name }),
      ),
    );
  },
  snapshot() {
    const container = document.querySelector("#root > div");
    return {
      parentRenders,
      mountSetups,
      playCount: playRequests.length,
      timers: [...timers.values()]
        .map((timer) => timer.due - now)
        .sort((a, b) => a - b),
      children: container
        ? [...container.children].map(
            (element) => element.id || element.tagName,
          )
        : [],
      wrappers: container
        ? [...container.querySelectorAll<HTMLElement>(":scope > *")]
            .slice(1, 3)
            .map((element) => ({
              top: element.style.top,
              height: element.style.height,
              transform: element.style.transform,
            }))
        : [],
      videos: [...document.querySelectorAll("video")].map((element) => ({
        id: Number(
          requireValue(element.querySelector("source"))
            .src.split("/")
            .at(-1)
            ?.split(".")[0],
        ),
        opacity: element.style.opacity,
        transform: element.style.transform,
        muted: element.muted,
        playsInline: element.playsInline,
        sources: [...element.querySelectorAll("source")].map(
          (source) => source.type,
        ),
      })),
    };
  },
  dispose() {
    run(() => root.unmount());
  },
};

declare global {
  var boardReactionsHarness: typeof harness;
}
window.boardReactionsHarness = harness;
