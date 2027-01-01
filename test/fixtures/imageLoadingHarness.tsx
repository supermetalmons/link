import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import BoardStylePicker from "../../src/ui/BoardStylePicker.tsx";
import { getImageResource } from "../../src/resources/imageResources.ts";
import { requireValue } from "./browserAssertions";
import { previewUrl } from "./imageLoadingEnvironment";
const root = createRoot(requireValue(document.getElementById("root")));
const resource = getImageResource(previewUrl);
const decodeRequests: (PromiseWithResolvers<void> & {
  image: HTMLImageElement;
})[] = [];
const loadResults: Awaited<ReturnType<typeof resource.load>>[] = [];
const nativeDecode = HTMLImageElement.prototype.decode;
const NativeImage = window.Image;
let fallbackLoads = 0;
HTMLImageElement.prototype.decode = function () {
  const request = Promise.withResolvers<void>();
  decodeRequests.push({ image: this, ...request });
  return request.promise;
};
const harness = {
  decodeRequests,
  loadResults,
  render(visible = true) {
    flushSync(() =>
      root.render(
        <React.StrictMode>
          {visible ? <BoardStylePicker /> : null}
        </React.StrictMode>,
      ),
    );
  },
  observeLoad() {
    void resource.load().then((value) => loadResults.push(value));
  },
  cachedUrl() {
    return resource.getCachedValue();
  },
  snapshot() {
    const button = document.querySelector(
      '[aria-label="Pangchiu board theme"]',
    );
    const image = button?.querySelector("img");
    return {
      placeholder: !!button?.querySelector(":scope > div"),
      imageUrl: image?.getAttribute("src") ?? null,
      complete: image?.complete ?? false,
      naturalWidth: image?.naturalWidth ?? 0,
    };
  },
  async resolveDecode(index: number) {
    const request = requireValue(decodeRequests[index]);
    await nativeDecode.call(request.image);
    request.resolve();
  },
  rejectDecode(index: number) {
    requireValue(decodeRequests[index]).reject(new Error("decode failed"));
  },
  useOnloadFallback() {
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      value: undefined,
    });
    window.Image = new Proxy(NativeImage, {
      construct(target, args) {
        const image = Reflect.construct(target, args);
        image.addEventListener("load", () => {
          fallbackLoads += 1;
        });
        return image;
      },
    });
  },
  fallbackLoads() {
    return fallbackLoads;
  },
};

declare global {
  var imageLoadingHarness: typeof harness;
}
window.imageLoadingHarness = harness;
