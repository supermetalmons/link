import React, { useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { FIXED_STICKER_IDS } from "@mons/shared/reactions";
import { VALID_REACTION_IDS } from "@mons/shared/nfts";
import type { AuthState } from "../../src/connection/authModels";
import {
  useReactionPicker,
  STICKER_IMAGE_BASE_URL,
} from "../../src/ui/controls/useReactionPicker";
import { environment } from "./reactionPickerEnvironment";
import { pixel } from "./reactionImage";
import { requireValue } from "./browserAssertions";
import { settle } from "./reactAct";

const identities = new Map<string, AuthState>();
function identity(profileId: string) {
  const existing = identities.get(profileId);
  if (existing) return existing;
  const owner: AuthState = {
    authStatus: profileId ? "authenticated" : "unauthenticated",
    profileId,
    solAddress: profileId ? "sol-" + profileId : "",
    ethAddress: "",
  };
  identities.set(profileId, owner);
  return owner;
}
environment.storedIdentity = identity("a");
Date.now = () => environment.now;
const originalFetch = window.fetch.bind(window);
window.fetch = async (url, options) => {
  if (
    typeof url !== "string" ||
    !url.startsWith(STICKER_IMAGE_BASE_URL + "/")
  ) {
    return originalFetch(url, options);
  }
  const id = Number(url.split("/").at(-1)?.split(".")[0]);
  environment.imageRequests.push(id);
  if (environment.failingImages.has(id))
    throw new Error("temporary image failure");
  return new Response(
    Uint8Array.from(atob(pixel), (character) => character.charCodeAt(0)),
    {
      headers: { "Content-Type": "image/png" },
    },
  );
};
const root = createRoot(requireValue(document.getElementById("root")));
type Picker = ReturnType<typeof useReactionPicker>;
type Snapshot = Pick<Picker, "hasFreshStickerEntitlement" | "stickerUrls"> & {
  profileId: string;
  visibleStickerIds: number[];
};
const commits: Snapshot[] = [];
const clicks: { id: number; allowed: boolean }[] = [];
let current: Picker;
function Probe({ profileId, isOpen }: { profileId: string; isOpen: boolean }) {
  const picker = useReactionPicker({ authState: identity(profileId), isOpen });
  const state = {
    profileId,
    visibleStickerIds: [...picker.visibleStickerIds],
    hasFreshStickerEntitlement: picker.hasFreshStickerEntitlement,
    stickerUrls: picker.stickerUrls,
  };
  useLayoutEffect(() => {
    current = picker;
    commits.push(state);
  });
  return (
    <>
      <pre id="state">{JSON.stringify(state)}</pre>
      {isOpen &&
        picker.visibleStickerIds.map((id) => (
          <button
            key={id}
            id={"sticker-" + id}
            onClick={() =>
              clicks.push({ id, allowed: picker.canSendSticker(id) })
            }
          >
            <img
              alt={"Sticker " + id}
              src={
                picker.stickerUrls[id] ||
                STICKER_IMAGE_BASE_URL + "/" + id + ".webp"
              }
            />
          </button>
        ))}
    </>
  );
}
const harness = {
  required: requireValue,
  environment,
  fixed: [...FIXED_STICKER_IDS],
  extra: VALID_REACTION_IDS.filter((id) => !FIXED_STICKER_IDS.includes(id)),
  commits,
  clicks,
  render(profileId = "a", isOpen = true) {
    flushSync(() =>
      root.render(
        <React.StrictMode>
          <Probe profileId={profileId} isOpen={isOpen} />
        </React.StrictMode>,
      ),
    );
  },
  setOwner(profileId: string) {
    environment.storedIdentity = identity(profileId);
  },
  seed(profileId: string, extraIds: number[], expiresAtMs: number) {
    const { solAddress, ethAddress } = identity(profileId);
    environment.cache = {
      profileId,
      solAddress,
      ethAddress,
      extraIds,
      expiresAtMs,
    };
  },
  snapshot(): Snapshot {
    return JSON.parse(
      requireValue(document.getElementById("state")?.textContent),
    );
  },
  canSend(id: number) {
    return current.canSendSticker(id);
  },
  async resolve(
    index: number,
    ids: number[] = [],
    expiresAtMs = environment.now + 10000,
    ok = true,
  ) {
    const request = requireValue(environment.requests[index]);
    request.settled = true;
    await settle(() =>
      request.resolve({
        data: ok
          ? {
              ok,
              swagpack_avatars: [],
              specials: [],
              swagpack_reactions: ids.map((id) => ({ id, count: 1 })),
            }
          : { ok },
        expiresAtMs,
      }),
    );
  },
  dispose() {
    flushSync(() => root.unmount());
  },
};
declare global {
  var reactionPickerHarness: typeof harness;
}
window.reactionPickerHarness = harness;
