import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type {
  NavigationItem,
  NavigationGameItem,
  NavigationEventItem,
  NavigationGamesCursor,
} from "@mons/shared/navigation";
import { useNavigationGames } from "../../src/ui/controls/useNavigationGames";
import type { NavigationGamesClient } from "../../src/ui/controls/navigationGamesController";
import NavigationPicker from "../../src/ui/NavigationPicker";
import {
  resolveNavigationGamesCacheScope,
  writeNavigationGamesRuntimeCache,
} from "../../src/services/navigationGamesCache";
import { problems, completedProblemIds } from "./navigationGamesEnvironment";
import { requireValue } from "./browserAssertions";

type Page = Awaited<ReturnType<NavigationGamesClient["getProfileGamesPage"]>>;
type Subscription = {
  limit: number;
  update: (items: NavigationItem[]) => void;
  error: (error: unknown) => void;
  meta: (page: Page) => void;
  active: boolean;
};
type Navigation = ReturnType<typeof useNavigationGames>;
type PickerProps = React.ComponentProps<typeof NavigationPicker>;
type SelectGame = NonNullable<PickerProps["onSelectGame"]>;
const subscriptions: Subscription[] = [];
const pages: (PromiseWithResolvers<Page> & {
  limit: number;
  cursor: NavigationGamesCursor | null;
})[] = [];
const commits: ReturnType<typeof snapshot>[] = [];
let current: Navigation;
const root = createRoot(requireValue(document.getElementById("root")));
const client: NavigationGamesClient = {
  createSessionGuard: () => () => true,
  subscribeProfileGames(limit, update, error, meta) {
    const entry = { limit, update, error, meta, active: true };
    subscriptions.push(entry);
    return () => {
      entry.active = false;
    };
  },
  getProfileGamesPage(limit, cursor) {
    const request = Promise.withResolvers<Page>();
    pages.push({ limit, cursor, ...request });
    return request.promise;
  },
  async removeWaitingNavigationGame() {
    return { ok: true };
  },
};

function snapshot(
  profileId: string,
  nav: Navigation,
  avatars: NavigationEventItem["participantPreview"],
) {
  return {
    profileId,
    snapshotProfile: nav.profileId,
    top: nav.topGames.map((x) => x.id),
    paged: nav.pagedGames.map((x) => x.id),
    loading: nav.isLoading,
    loadingMore: nav.isLoadingMore,
    hasMore: nav.hasMore,
    avatars: avatars.map((x) => x.profileId),
  };
}

function Probe({
  profileId,
  isOpen,
  showPicker,
}: {
  profileId: string;
  isOpen: boolean;
  showPicker: boolean;
}) {
  const nav = useNavigationGames({
    profileId,
    authStatus: profileId ? "authenticated" : "unauthenticated",
    isOpen,
    client,
  });
  const [avatars, setAvatars] = useState<
    NavigationEventItem["participantPreview"]
  >([]);
  const eventRef = useRef<string | null>(null);
  useEffect(() => {
    eventRef.current = null;
    setAvatars([]);
  }, [profileId]);
  useEffect(() => {
    if (eventRef.current === "e") return;
    eventRef.current = "e";
    setAvatars(nav.getEventParticipantPreview("e").slice(0, 4));
  }, [nav.getEventParticipantPreview]);
  const shownAvatars = useMemo(
    () =>
      avatars.length
        ? avatars
        : nav.getEventParticipantPreview("e").slice(0, 4),
    [avatars, nav.getEventParticipantPreview],
  );
  const state = snapshot(profileId, nav, shownAvatars);
  useLayoutEffect(() => {
    current = nav;
    commits.push(state);
  });
  return (
    <>
      <pre id="state">{JSON.stringify(state)}</pre>
      {showPicker && isOpen && (
        <NavigationPicker
          showsHomeNavigation={false}
          topGames={nav.topGames}
          pagedGames={nav.pagedGames}
          isGamesLoading={nav.isLoading}
          isLoadingMoreGames={nav.isLoadingMore}
          hasMoreGames={nav.hasMore}
          onSelectProblem={() => {}}
          onLoadMoreGames={nav.loadMore}
        />
      )}
    </>
  );
}
const interactions = {
  selections: [] as { id: string; options: Parameters<SelectGame>[1] }[],
  removals: [] as string[],
  problems: [] as string[],
  home: 0,
  loads: 0,
};
const defaults: PickerProps = {
  showsHomeNavigation: false,
  onSelectGame: (item, options) =>
    interactions.selections.push({ id: item.id, options }),
  onRemoveGame: (id) => interactions.removals.push(id),
  onSelectProblem: (id) => interactions.problems.push(id),
  navigateHome: () => interactions.home++,
  onLoadMoreGames: () => interactions.loads++,
};
let pickerProps = defaults;
function drawPicker() {
  flushSync(() =>
    root.render(
      <React.StrictMode>
        <NavigationPicker {...pickerProps} />
      </React.StrictMode>,
    ),
  );
}
const harness = {
  required: requireValue,
  commits,
  subscriptions,
  pages,
  interactions,
  render(profileId = "a", isOpen = true, showPicker = false) {
    flushSync(() =>
      root.render(
        <React.StrictMode>
          <Probe
            profileId={profileId}
            isOpen={isOpen}
            showPicker={showPicker}
          />
        </React.StrictMode>,
      ),
    );
  },
  game(id: string, n = 1): NavigationGameItem {
    return {
      id,
      entityType: "game",
      inviteId: id,
      kind: "direct",
      status: "waiting",
      sortBucket: 30,
      listSortAtMs: n,
      hostLoginId: null,
      guestLoginId: null,
      opponentProfileId: null,
      opponentName: null,
      opponentEmoji: null,
      automatchStateHint: null,
      isPendingAutomatch: false,
    };
  },
  event(profile: string): NavigationEventItem {
    return {
      id: "event_e",
      entityType: "event",
      eventId: "e",
      status: "active",
      sortBucket: 10,
      listSortAtMs: 1,
      startAtMs: 1,
      updatedAtMs: 1,
      endedAtMs: null,
      participantCount: 1,
      participantPreview: [
        { profileId: profile, displayName: profile, emojiId: 1, aura: null },
      ],
      winnerDisplayName: null,
    };
  },
  cursor: (n: number) => ({
    sortBucket: 30,
    listSortAtMs: n,
    id: "cursor_" + n,
  }),
  renderPicker(props: Partial<PickerProps> = {}) {
    pickerProps = { ...defaults, ...props };
    drawPicker();
  },
  updatePicker(props: Partial<PickerProps>) {
    pickerProps = { ...pickerProps, ...props };
    drawPicker();
  },
  closePicker() {
    flushSync(() => root.render(null));
  },
  setProblems(items: typeof problems, completed: string[] = []) {
    problems.splice(0, problems.length, ...items);
    completedProblemIds.clear();
    completed.forEach((id) => completedProblemIds.add(id));
  },
  scrollable() {
    return Array.from(document.querySelectorAll("div")).find(
      (element) => getComputedStyle(element).overflowY === "auto",
    );
  },
  seed(profile: string, top: NavigationItem[], paged: NavigationItem[] = []) {
    writeNavigationGamesRuntimeCache(
      resolveNavigationGamesCacheScope(profile),
      top,
      paged,
    );
  },
  snapshot(): ReturnType<typeof snapshot> {
    return JSON.parse(
      requireValue(document.getElementById("state")?.textContent),
    );
  },
  update(items: NavigationItem[], meta?: Page) {
    const sub = requireValue(subscriptions.findLast((x) => x.active));
    flushSync(() => {
      sub.update(items);
      if (meta) sub.meta(meta);
    });
  },
  deliverItems(subscription: Subscription, items: NavigationItem[]) {
    flushSync(() => subscription.update(items));
  },
  guard() {
    return current.createProfileRequestGuard();
  },
  setOptimistic(item: NavigationGameItem) {
    flushSync(() => current.setOptimisticPendingAutomatch(item));
  },
  async resolvePage(index: number, result: Page) {
    requireValue(pages[index]).resolve(result);
    await new Promise((r) => setTimeout(r, 0));
  },
  dispose() {
    flushSync(() => root.unmount());
  },
};
declare global {
  var navigationHarness: typeof harness;
}
window.navigationHarness = harness;
