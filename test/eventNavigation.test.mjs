import { required } from "./fixtures/canonicalData.mjs";
import {
  createTestConnection,
  createTestSessionAuth,
  createTestSessionUser,
} from "./fixtures/connection.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

/**
 * @typedef {import("../src/navigation/routeState.ts").RouteState} Route
 * @typedef {{ bootstraps: Route[], teardowns: (Route | undefined)[], profileTeardowns: number, loaded: number, pushes: number, replaces: number, onBootstrap: ((target: Route, skipAutojoin: boolean) => void | Promise<void>) | undefined, onTeardown?: () => void }} HarnessState
 * @typedef {Partial<Pick<Route, "mode" | "inviteId" | "eventId">>} ExpectedView
 */
/** @type {Map<string, HarnessState>} */
const harnesses = new Map();
const harnessKey = Symbol.for("mons.eventNavigation.testHarnesses");
Object.assign(globalThis, { [harnessKey]: harnesses });
let nextHarnessId = 0;

registerTypeScriptTestHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ? new URL(context.parentURL) : null;
    const result = nextResolve(specifier, context);
    const scenario = parent?.searchParams.get("eventNavigationTest");
    if (
      scenario &&
      result.url.startsWith("file:") &&
      result.url.includes("/src/")
    ) {
      const resolved = new URL(result.url);
      resolved.searchParams.set("eventNavigationTest", scenario);
      return { ...result, url: resolved.href };
    }
    return result;
  },
  load(url, context, nextLoad) {
    const parsed = new URL(url);
    const scenario = parsed.searchParams.get("eventNavigationTest");
    if (!scenario) {
      return nextLoad(url, context);
    }
    const harness = `const harness = globalThis[Symbol.for("mons.eventNavigation.testHarnesses")].get(${JSON.stringify(scenario)});`;
    let source;
    if (parsed.pathname.endsWith("/lifecycle/lifecycleManager.ts")) {
      source = `${harness}
        export const teardownMatchScope = (target) => {
          harness.teardowns.push(target);
          harness.onTeardown?.();
        };
        export const teardownProfileScope = () => { harness.profileTeardowns += 1; };`;
    } else if (parsed.pathname.endsWith("/connection/connection.ts")) {
      source = "export const gameClients = {};";
    } else if (parsed.pathname.endsWith("/game/gameController.ts")) {
      source = `${harness}
        export const go = async (target, skipAutojoin) => {
          harness.bootstraps.push({ ...target });
          await harness.onBootstrap?.(target, skipAutojoin);
        };`;
    } else if (parsed.pathname.endsWith("/game/mainGameLoadState.ts")) {
      source = `${harness}
        export const markMainGameRoutePrepared = () => { harness.loaded += 1; };`;
    }
    return source === undefined
      ? nextLoad(url, context)
      : { format: "module", source, shortCircuit: true };
  },
});

/** @param {() => boolean} condition @param {string} message */
const until = async (condition, message) => {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.fail(message);
};

/** @param {test.TestContext} t @param {string} initialPath @param {HarnessState["onBootstrap"]} [onBootstrap] */
const createHarness = async (t, initialPath, onBootstrap) => {
  t.mock.method(console, "log", () => {});
  const id = String(++nextHarnessId);
  /** @type {HarnessState} */
  const h = {
    bootstraps: [],
    teardowns: [],
    profileTeardowns: 0,
    loaded: 0,
    pushes: 0,
    replaces: 0,
    onBootstrap,
  };
  harnesses.set(id, h);
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    "document",
  );
  /** @type {Map<string, Set<(event: { type: string }) => void>>} */
  const listeners = new Map();
  const entries = [new URL(initialPath, "https://mons.link").href];
  let index = 0;
  const location = new URL(
    entries[index] ?? assert.fail("initial history entry missing"),
  );
  const board = {};
  const moveInHistory = (/** @type {number} */ offset) => {
    const nextIndex = index + offset;
    if (nextIndex < 0 || nextIndex >= entries.length) {
      return;
    }
    index = nextIndex;
    location.href = entries[index] ?? assert.fail("history entry missing");
    for (const listener of listeners.get("popstate") ?? []) {
      listener({ type: "popstate" });
    }
  };
  const history = {
    /** @param {unknown} _state @param {string} _unused @param {string | URL} path */
    pushState(_state, _unused, path) {
      h.pushes += 1;
      entries.splice(index + 1);
      entries.push(new URL(path, location).href);
      index = entries.length - 1;
      location.href = entries[index] ?? assert.fail("history entry missing");
    },
    /** @param {unknown} _state @param {string} _unused @param {string | URL} path */
    replaceState(_state, _unused, path) {
      h.replaces += 1;
      entries[index] = new URL(path, location).href;
      location.href = entries[index] ?? assert.fail("history entry missing");
    },
    back: () => moveInHistory(-1),
    forward: () => moveInHistory(1),
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location,
      history,
      setTimeout,
      /** @param {string} type @param {(event: { type: string }) => void} listener */
      addEventListener(type, listener) {
        if (!listeners.has(type)) {
          listeners.set(type, new Set());
        }
        const registered = listeners.get(type);
        assert.ok(registered);
        registered.add(listener);
      },
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      getElementById: (/** @type {string} */ elementId) =>
        elementId === "monsboard" ? board : null,
    },
  });
  t.after(() => {
    for (const [
      key,
      descriptor,
    ] of /** @type {[string, PropertyDescriptor | undefined][]} */ ([
      ["window", originalWindow],
      ["document", originalDocument],
    ])) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
    harnesses.delete(id);
  });
  const load = (/** @type {string} */ path) =>
    import(`${path}?eventNavigationTest=${id}`);
  /** @type {[typeof import("../src/session/AppSessionManager.ts"), typeof import("../src/ui/event/modalState.ts"), typeof import("../src/navigation/routeState.ts"), typeof import("../src/navigation/appNavigation.ts"), typeof import("../src/game/matchSession.ts")]} */
  const [manager, modal, routes, navigation, sessions] = await Promise.all([
    load("../src/session/AppSessionManager.ts"),
    load("../src/ui/event/modalState.ts"),
    load("../src/navigation/routeState.ts"),
    load("../src/navigation/appNavigation.ts"),
    load("../src/game/matchSession.ts"),
  ]);
  const complete = Object.assign(h, {
    manager,
    modal,
    routes,
    navigation,
    sessions,
    location,
    history,
    board,
    settled: () =>
      until(
        () => !manager.isTransitionInProgress(),
        "navigation did not settle",
      ),
    resources: () => ({
      sessionId: sessions.getCurrentSessionId(),
      epoch: sessions.getCurrentSessionEpoch(),
      bootstraps: h.bootstraps.length,
      teardowns: h.teardowns.length,
      profileTeardowns: h.profileTeardowns,
      loaded: h.loaded,
    }),
  });
  manager.initializeAppSessionManager();
  return complete;
};

/** @param {Awaited<ReturnType<typeof createHarness>>} h @param {ExpectedView} expected */
const assertView = (h, { mode = "invite", inviteId, eventId }) => {
  const route = h.routes.getCurrentRouteState();
  const modal = h.modal.getEventModalState();
  assert.equal(route.mode, mode);
  assert.equal(route.inviteId, inviteId ?? null);
  assert.equal(route.eventId, eventId ?? null);
  assert.equal(modal.isOpen, Boolean(eventId));
  assert.equal(modal.eventId, eventId ?? null);
};

/** @returns {Route} */
const inviteTarget = (/** @type {string} */ inviteId) => ({
  mode: "invite",
  path: inviteId,
  inviteId,
  snapshotId: null,
  eventId: null,
  autojoin: false,
});

for (const [path, expected] of /** @type {[string, ExpectedView][]} */ ([
  [
    "/ExactGameID?event=event-A",
    { inviteId: "ExactGameID", eventId: "event-A" },
  ],
  ["/ExactGameID", { inviteId: "ExactGameID" }],
  ["/event/event-A", { mode: "event", eventId: "event-A" }],
  ["/watch?event=event-A", { mode: "watch", eventId: "event-A" }],
  [
    "/snapshot/snapshot%2Fone?event=event-A",
    { mode: "snapshot", eventId: "event-A" },
  ],
])) {
  test(`restores the background and overlay directly from ${path}`, async (t) => {
    const h = await createHarness(t, path);
    await h.settled();
    assertView(h, expected);
    assert.equal(h.bootstraps.length, 1);
    assert.deepEqual(h.bootstraps[0], h.routes.getCurrentRouteState());
    assert.deepEqual(
      h.manager.getCurrentTarget(),
      h.routes.getCurrentRouteState(),
    );
    if (expected.mode === "snapshot") {
      assert.equal(h.bootstraps[0].snapshotId, "snapshot/one");
    }
    assert.equal(h.pushes, 0);
    assert.equal(h.replaces, 0);
  });
}

test("overlay navigation and browser history preserve the active game session", async (t) => {
  const h = await createHarness(t, "/ExactGameID?source=shared#round-2");
  await h.settled();
  const baseline = h.resources();
  const assertPreserved = () => {
    assert.deepEqual(h.resources(), baseline);
    assert.equal(document.getElementById("monsboard"), h.board);
    assert.equal(h.location.searchParams.get("source"), "shared");
    assert.equal(h.location.hash, "#round-2");
  };

  h.modal.openEventModal("event-A");
  assertView(h, { inviteId: "ExactGameID", eventId: "event-A" });
  await h.settled();
  assert.equal(h.pushes, 1);
  h.modal.openEventModal("event-A");
  assert.equal(h.pushes, 1);
  h.modal.openEventModal("event-B");
  assertView(h, { inviteId: "ExactGameID", eventId: "event-B" });
  await h.settled();
  assert.equal(h.pushes, 2);
  await h.modal.closeEventModal();
  assertView(h, { inviteId: "ExactGameID" });
  await h.settled();
  assert.equal(h.modal.getEventModalState().lastCloseReason, "dismiss");
  assert.equal(h.pushes, 3);
  await h.modal.closeEventModal();
  assert.equal(h.pushes, 3);
  assertPreserved();

  for (const eventId of ["event-B", "event-A", null]) {
    h.history.back();
    assertView(h, { inviteId: "ExactGameID", eventId });
    await h.settled();
    assertPreserved();
  }
  for (const eventId of ["event-A", "event-B", null]) {
    h.history.forward();
    assertView(h, { inviteId: "ExactGameID", eventId });
    await h.settled();
    assertPreserved();
  }
  assert.equal(h.pushes, 3);
  assert.equal(h.replaces, 0);
});

test("failed startup and recovery release the match scope and allow an ordinary retry", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = await createHarness(t, "/ExactGameID", () => {
    throw new Error("bootstrap failed");
  });
  await h.settled();
  const route = h.routes.getCurrentRouteState();
  assert.deepEqual(h.bootstraps, [route, route]);
  assert.deepEqual(h.teardowns, [route, undefined, undefined]);
  assert.equal(h.loaded, 0);
  assert.equal(h.manager.getCurrentTarget(), null);
  h.onBootstrap = undefined;
  await h.manager.transition(route);
  assert.equal(h.loaded, 1);
  assert.equal(h.sessions.getCurrentSessionId(), 3);
  await h.manager.transition(route);
  assert.equal(h.bootstraps.length, 3);
});

test("home navigation rebuilds a lobby whose startup and recovery failed", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = await createHarness(t, "/", () => {
    throw new Error("lobby unavailable");
  });
  await h.settled();
  h.onBootstrap = undefined;
  await h.manager.transitionToHome();
  assert.equal(h.loaded, 1);
  assert.equal(h.bootstraps.length, 3);
});

test("a profile reset queued during Home startup runs once without restarting the game", async (t) => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve(undefined));
  const h = await createHarness(t, "/", () => gate.promise);
  await until(() => h.bootstraps.length === 1, "Home did not start");
  const reset = h.manager.transitionToHome({ resetProfileScope: true });
  const sameRoute = h.manager.transitionToHome();
  assert.equal(h.profileTeardowns, 0);
  gate.resolve(undefined);
  await Promise.all([reset, sameRoute]);
  assert.equal(h.profileTeardowns, 1);
  assert.equal(h.bootstraps.length, 1);
  assert.equal(h.teardowns.length, 1);
  assert.equal(h.loaded, 1);

  await h.manager.transitionToHome({ resetProfileScope: true });
  assert.equal(h.profileTeardowns, 2);
  assert.equal(h.bootstraps.length, 1);
});

test("a queued profile reset follows the latest invite and rebuilds its match", async (t) => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve(undefined));
  const h = await createHarness(t, "/ExactGameID", () => gate.promise);
  await until(() => h.bootstraps.length === 1, "invite did not start");
  const route = h.routes.getCurrentRouteState();
  const reset = h.manager.transitionToHome({ resetProfileScope: true });
  const reopen = h.manager.transition(route);
  gate.resolve(undefined);
  await Promise.all([reset, reopen]);
  assert.equal(h.profileTeardowns, 1);
  assert.deepEqual(h.teardowns, [route, undefined]);
  assert.deepEqual(h.bootstraps, [route, route]);
  assert.equal(h.loaded, 2);
  assert.equal(h.pushes, 0);
});

test("opening an overlay rebuilds a missing game before resuming lightweight navigation", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = await createHarness(t, "/ExactGameID", () => {
    throw new Error("game unavailable");
  });
  await h.settled();
  h.onBootstrap = undefined;
  h.modal.openEventModal("event-A");
  await h.settled();
  assert.equal(h.loaded, 1);
  assert.deepEqual(h.bootstraps.at(-1), h.routes.getCurrentRouteState());
  await h.modal.closeEventModal();
  await h.settled();
  assert.equal(h.bootstraps.length, 3);
});

test("a queued retry of the failed route gets a new controller", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = await createHarness(t, "/FirstGame");
  await h.settled();
  const target = inviteTarget("NextGame");
  let failures = 0;
  h.onBootstrap = () => {
    if (failures++ < 2) throw new Error("temporarily unavailable");
  };
  const first = h.manager.transition(target);
  const retry = h.manager.transition(target);
  await Promise.all([first, retry]);
  assert.equal(h.loaded, 2);
  assert.deepEqual(h.bootstraps.slice(1), [target, target, target]);
  assert.deepEqual(h.manager.getCurrentTarget(), target);
});

for (const nextInvite of ["auto_first", "auto_second"]) {
  test(`a queued overlay after failed spectator recovery retries only the original invite as a spectator (${nextInvite})`, async (t) => {
    t.mock.method(console, "error", () => {});
    const h = await createHarness(t, "/auto_first");
    await h.settled();
    /** @type {boolean[]} */
    const admissions = [];
    h.onBootstrap = (_, skipAutojoin) => {
      admissions.push(skipAutojoin);
      if (admissions.length <= 2) throw new Error("temporarily unavailable");
    };
    const refresh = h.manager.transition(h.routes.getCurrentRouteState(), {
      force: true,
      skipNavigation: true,
      skipAutojoin: true,
    });
    h.navigation.pushRoutePath(`/${nextInvite}?event=event-A`);
    await refresh;
    assert.deepEqual(admissions, [
      true,
      nextInvite === "auto_first",
      nextInvite === "auto_first",
    ]);
    assert.deepEqual(
      h.manager.getCurrentTarget(),
      h.routes.getCurrentRouteState(),
    );
  });
}

for (const overlay of ["before", "after", "both"]) {
  test(`explicit autojoin survives an overlay queued ${overlay === "both" ? "before and after" : overlay} the request during failed spectator recovery`, async (t) => {
    t.mock.method(console, "error", () => {});
    const h = await createHarness(t, "/auto_first");
    await h.settled();
    /** @type {boolean[]} */
    const admissions = [];
    h.onBootstrap = (_, skipAutojoin) => {
      admissions.push(skipAutojoin);
      if (admissions.length <= 2) throw new Error("temporarily unavailable");
    };
    const refresh = h.manager.transition(h.routes.getCurrentRouteState(), {
      force: true,
      skipNavigation: true,
      skipAutojoin: true,
    });
    if (overlay !== "after") h.modal.openEventModal("event-A");
    const join = h.manager.transition(h.routes.getCurrentRouteState(), {
      skipAutojoin: false,
    });
    if (overlay !== "before") h.modal.openEventModal("event-B");
    await Promise.all([refresh, join]);
    assert.deepEqual(admissions, [true, true, false]);
    assert.deepEqual(
      h.manager.getCurrentTarget(),
      h.routes.getCurrentRouteState(),
    );
  });
}

test("a cleanup error after failed recovery still runs the latest queued route and settles all callers", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const h = await createHarness(t, "/FirstGame");
  await h.settled();
  const failed = inviteTarget("FailedGame");
  const latest = inviteTarget("LatestGame");
  let attempts = 0;
  h.onBootstrap = (route) => {
    if (route.inviteId !== failed.inviteId) return;
    if (++attempts === 2) {
      h.onTeardown = () => {
        delete h.onTeardown;
        throw new Error("cleanup failed");
      };
    }
    throw new Error("bootstrap failed");
  };
  const first = h.manager.transition(failed);
  const intermediate = h.manager.transition(inviteTarget("IntermediateGame"));
  const last = h.manager.transition(latest);
  await Promise.all([first, intermediate, last]);
  assert.deepEqual(h.bootstraps.slice(1), [failed, failed, latest]);
  assert.deepEqual(h.manager.getCurrentTarget(), latest);
  assert.equal(h.manager.isTransitionInProgress(), false);
  assert.equal(h.loaded, 2);
  assert.deepEqual(
    errors.mock.calls.map(({ arguments: args }) => args[0]),
    [
      "session-transition-failed",
      "session-transition-recovery-failed",
      "session-transition-cleanup-failed",
    ],
  );
});

test("spectator sign-in keeps the shared automatch URL and the session behind the overlay", async (t) => {
  const h = await createHarness(
    t,
    "/auto_match?event=event-A&source=shared#round-2",
  );
  await h.settled();
  const sharedUrl = h.location.href;
  const route = h.routes.getCurrentRouteState();
  const { connection } = createTestConnection({
    sessionAuth: createTestSessionAuth(createTestSessionUser("replacement")),
    getCurrentRouteState: h.routes.getCurrentRouteState,
    transition: h.manager.transition,
    readInviteRoleViaApi: async ({ inviteId }) => ({
      ok: true,
      inviteId,
      hostId: "host",
      guestId: "guest",
      role: "watch",
      actorUid: null,
    }),
  });
  let spectatorAdmissions = 0;
  h.onBootstrap = (_, skipAutojoin) => {
    if (skipAutojoin) spectatorAdmissions++;
  };
  await connection.seeIfFreshlySignedInProfileIsOneOfThePlayers();
  assert.equal(spectatorAdmissions, 1);
  assert.deepEqual(h.teardowns, [route, undefined]);
  assert.equal(h.location.href, sharedUrl);
  assert.equal(h.pushes, 0);
  assert.deepEqual(h.manager.getCurrentTarget(), route);
  assert.deepEqual(h.bootstraps, [route, route]);

  const baseline = h.resources();
  await h.modal.closeEventModal();
  await h.settled();
  assertView(h, { inviteId: "auto_match" });
  assert.equal(h.location.search, "?source=shared");
  assert.equal(h.location.hash, "#round-2");
  assert.deepEqual(h.resources(), baseline);
  h.history.back();
  await h.settled();
  assert.equal(h.location.href, sharedUrl);
  assert.deepEqual(h.resources(), baseline);
});

test("legacy lobby overlays open and dismiss without resetting the lobby", async (t) => {
  const h = await createHarness(t, "/event/event-A?source=shared#bracket");
  await h.settled();
  const baseline = h.resources();
  await h.modal.closeEventModal();
  await h.settled();
  assertView(h, { mode: "home" });
  assert.equal(h.location.pathname, "/");
  assert.equal(h.location.searchParams.get("source"), "shared");
  assert.equal(h.location.hash, "#bracket");
  h.history.back();
  await h.settled();
  assertView(h, { mode: "event", eventId: "event-A" });
  h.modal.openEventModal("event-B");
  await h.settled();
  assert.equal(h.location.pathname, "/event/event-B");
  assert.deepEqual(h.resources(), baseline);
});

for (const [path, expected] of /** @type {[string, ExpectedView][]} */ ([
  [
    "/match/?event=A&source=hello%20world#x",
    { inviteId: "match", eventId: "A" },
  ],
  ["/?event=A", { mode: "home", eventId: "A" }],
])) {
  test(`reopening the current overlay preserves the shared URL ${path}`, async (t) => {
    const h = await createHarness(t, path);
    await h.settled();
    const baseline = h.resources();
    const originalUrl = h.location.href;
    const originalState = h.modal.getEventModalState();
    /** @type {ReturnType<typeof h.modal.getEventModalState>[]} */
    const changes = [];
    const unsubscribe = h.modal.subscribeToEventModalState((state) =>
      changes.push(state),
    );
    t.after(unsubscribe);

    h.modal.openEventModal("A");
    h.modal.openEventModal(" A ");
    await h.settled();

    assertView(h, expected);
    assert.equal(h.location.href, originalUrl);
    assert.equal(h.pushes, 0);
    assert.equal(h.replaces, 0);
    assert.equal(h.modal.getEventModalState(), originalState);
    assert.deepEqual(changes, [originalState]);
    assert.deepEqual(h.resources(), baseline);
  });
}

test("dismissal and pending creation preserve an overlay-free shared URL exactly", async (t) => {
  const h = await createHarness(t, "/match/?source=hello%20world#x");
  await h.settled();
  const baseline = h.resources();
  const originalUrl = h.location.href;
  const assertUnchangedNavigation = () => {
    assert.equal(h.location.href, originalUrl);
    assert.equal(h.pushes, 0);
    assert.equal(h.replaces, 0);
    assert.deepEqual(h.resources(), baseline);
  };

  await h.modal.closeEventModal();
  await h.modal.closeEventModal();
  assertView(h, { inviteId: "match" });
  assertUnchangedNavigation();

  h.modal.openEventModalPendingCreate();
  assert.equal(h.modal.getEventModalState().isOpen, true);
  assert.equal(h.modal.getEventModalState().isPendingCreate, true);
  assert.equal(h.modal.getEventModalState().eventId, null);
  assertUnchangedNavigation();

  await h.modal.closeEventModal();
  await h.settled();
  assertView(h, { inviteId: "match" });
  assert.equal(h.modal.getEventModalState().lastCloseReason, "dismiss");
  assertUnchangedNavigation();
});

test("event creation stays transient until an event ID is available", async (t) => {
  const h = await createHarness(t, "/ExactGameID");
  await h.settled();
  const baseline = h.resources();
  h.modal.openEventModalPendingCreate();
  assert.equal(h.modal.getEventModalState().isPendingCreate, true);
  assert.equal(h.location.href, "https://mons.link/ExactGameID");
  assert.equal(h.pushes, 0);
  h.modal.setEventModalPendingCreateError("Creation failed");
  assert.equal(
    h.modal.getEventModalState().pendingCreateError,
    "Creation failed",
  );
  h.modal.openEventModal("created-event");
  await h.settled();
  assertView(h, { inviteId: "ExactGameID", eventId: "created-event" });
  assert.equal(h.modal.getEventModalState().isPendingCreate, false);
  assert.equal(h.modal.getEventModalState().pendingCreateError, null);
  assert.equal(h.pushes, 1);
  assert.deepEqual(h.resources(), baseline);
});

test("launching the same game only closes its overlay and a different game transitions once", async (t) => {
  const h = await createHarness(t, "/ExactGameID?event=event-A");
  await h.settled();
  const baseline = h.resources();
  /** @type {ReturnType<typeof h.modal.getEventModalState>["lastCloseReason"][]} */
  const closeReasons = [];
  const unsubscribe = h.modal.subscribeToEventModalState((state) => {
    if (!state.isOpen) {
      closeReasons.push(state.lastCloseReason);
    }
  });
  t.after(unsubscribe);

  h.modal.prepareEventModalGameLaunch("ExactGameID");
  await h.manager.transition(inviteTarget("ExactGameID"));
  assertView(h, { inviteId: "ExactGameID" });
  assert.deepEqual(closeReasons, ["launch_game"]);
  assert.equal(h.pushes, 1);
  assert.deepEqual(h.resources(), baseline);

  h.modal.openEventModal("event-A");
  await h.settled();
  const pushesBeforeLaunch = h.pushes;
  h.modal.prepareEventModalGameLaunch("DifferentGameID");
  await h.manager.transition(inviteTarget("DifferentGameID"));
  assertView(h, { inviteId: "DifferentGameID" });
  assert.deepEqual(closeReasons, ["launch_game", "launch_game"]);
  assert.equal(h.pushes, pushesBeforeLaunch + 1);
  assert.equal(h.bootstraps.length, baseline.bootstraps + 1);
  assert.equal(h.teardowns.length, baseline.teardowns + 1);
  assert.equal(required(h.bootstraps.at(-1)).inviteId, "DifferentGameID");
  assert.equal(required(h.bootstraps.at(-1)).eventId, null);
});

test("rapid overlay changes during initial loading keep the latest history state", async (t) => {
  /** @type {PromiseWithResolvers<void>} */
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const h = await createHarness(
    t,
    "/ExactGameID?event=event-A",
    () => gate.promise,
  );
  await until(
    () => h.bootstraps.length === 1,
    "initial game did not start loading",
  );
  assertView(h, { inviteId: "ExactGameID", eventId: "event-A" });
  const sessionId = h.sessions.getCurrentSessionId();
  const epoch = h.sessions.getCurrentSessionEpoch();

  h.modal.openEventModal("event-B");
  await h.modal.closeEventModal();
  h.history.back();
  assertView(h, { inviteId: "ExactGameID", eventId: "event-B" });
  h.history.forward();
  assertView(h, { inviteId: "ExactGameID" });
  gate.resolve();
  await h.settled();
  assertView(h, { inviteId: "ExactGameID" });
  assert.deepEqual(
    h.manager.getCurrentTarget(),
    h.routes.getCurrentRouteState(),
  );
  assert.equal(h.bootstraps.length, 1);
  assert.equal(h.teardowns.length, 1);
  assert.equal(h.sessions.getCurrentSessionId(), sessionId);
  assert.equal(h.sessions.getCurrentSessionEpoch(), epoch);
  assert.equal(h.pushes, 2);
});

test("a forced same-game refresh cannot restore a dismissed or switched overlay", async (t) => {
  const h = await createHarness(t, "/ExactGameID?event=event-A");
  await h.settled();
  /** @type {PromiseWithResolvers<void>} */
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  h.onBootstrap = () => gate.promise;
  const refreshing = h.manager.transition(h.routes.getCurrentRouteState(), {
    force: true,
    skipNavigation: true,
  });
  await until(
    () => h.bootstraps.length === 2,
    "same-game refresh did not start",
  );
  const sessionId = h.sessions.getCurrentSessionId();
  const epoch = h.sessions.getCurrentSessionEpoch();
  h.modal.openEventModal("event-B");
  await h.modal.closeEventModal();
  h.history.back();
  assertView(h, { inviteId: "ExactGameID", eventId: "event-B" });
  gate.resolve();
  await refreshing;
  await h.settled();
  assertView(h, { inviteId: "ExactGameID", eventId: "event-B" });
  assert.deepEqual(
    h.manager.getCurrentTarget(),
    h.routes.getCurrentRouteState(),
  );
  assert.equal(h.bootstraps.length, 2);
  assert.equal(h.teardowns.length, 2);
  assert.equal(h.sessions.getCurrentSessionId(), sessionId);
  assert.equal(h.sessions.getCurrentSessionEpoch(), epoch);
  assert.equal(h.pushes, 2);
});

for (const nextInvite of ["auto_first", "auto_second"]) {
  test(`queued spectator admission follows only the original invite when opening an overlay on ${nextInvite}`, async (t) => {
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve(undefined));
    const h = await createHarness(t, "/auto_first", () => gate.promise);
    await until(() => h.bootstraps.length === 1, "initial game did not start");
    let spectatorAdmission;
    h.onBootstrap = (_, skipAutojoin) => {
      spectatorAdmission = skipAutojoin;
    };
    const reopen = h.manager.transition(h.routes.getCurrentRouteState(), {
      force: true,
      skipNavigation: true,
      skipAutojoin: true,
    });
    h.navigation.pushRoutePath(`/${nextInvite}?event=event-A`);
    gate.resolve(undefined);
    await reopen;
    await h.settled();
    assert.equal(spectatorAdmission, nextInvite === "auto_first");
    assert.deepEqual(h.bootstraps.at(-1), h.routes.getCurrentRouteState());
    assert.equal(h.bootstraps.length, 2);
  });
}

test("queued game navigation uses the latest overlay without extra game bootstraps", async (t) => {
  /** @type {PromiseWithResolvers<void>} */
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const h = await createHarness(
    t,
    "/FirstGameID?event=event-A",
    () => gate.promise,
  );
  await until(
    () => h.bootstraps.length === 1,
    "initial game did not start loading",
  );
  h.navigation.pushRoutePath("/SecondGameID?event=event-B");
  h.modal.openEventModal("event-C");
  await h.modal.closeEventModal();
  assertView(h, { inviteId: "SecondGameID" });
  gate.resolve();
  await h.settled();
  assertView(h, { inviteId: "SecondGameID" });
  assert.deepEqual(
    h.manager.getCurrentTarget(),
    h.routes.getCurrentRouteState(),
  );
  assert.deepEqual(
    h.bootstraps.map(({ inviteId }) => inviteId),
    ["FirstGameID", "SecondGameID"],
  );
  assert.equal(required(h.bootstraps.at(-1)).eventId, null);
  assert.equal(h.teardowns.length, 2);
  assert.equal(h.pushes, 3);
});
