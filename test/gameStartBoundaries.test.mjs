import { createAutomatchFlow } from "../src/game/automatchFlow.ts";
import { createTestSession } from "./fixtures/gameSession.mjs";
import assert from "node:assert/strict";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";

registerTypeScriptTestHooks();

const { createGameControlsStore } =
  await import("../src/game/gameControlsStore.ts");

const pending = /** @type {const} */ ({
  ok: true,
  inviteId: "auto-game",
  mode: "pending",
  matchedImmediately: false,
});

function automatchHarness() {
  const session = createTestSession();
  const store = createGameControlsStore({
    duration: 60,
    progress: 0,
    startedAt: { wallMs: 1, monotonicMs: 1 },
  });
  const events = /** @type {string[]} */ ([]);
  const notifications = /** @type {string[]} */ ([]);
  store.subscribe(() =>
    notifications.push(store.getSnapshot().presentation.waitingText),
  );
  const request =
    /** @type {PromiseWithResolvers<import("@mons/shared/navigation").StartAutomatchResponse>} */ (
      Promise.withResolvers()
    );
  const cancellation =
    /** @type {PromiseWithResolvers<import("@mons/shared/navigation").CancelAutomatchResponse>} */ (
      Promise.withResolvers()
    );
  let active = true;
  let profileCurrent = true;
  const flow = createAutomatchFlow(session, {
    automatchClient: {
      automatch: () => request.promise,
      cancelAutomatch: () => cancellation.promise,
    },
    inviteClient: {
      connectToAutomatch: (id) => events.push("connect:" + id),
    },
    getSessionGuard: () => () => active,
    batch: store.batchUpdates,
    currentRoute: () => session.activeRouteState,
    transition: async (route, options) => {
      assert.deepEqual(options, { force: true, skipNavigation: true });
      events.push("reset:" + route.path);
    },
    transitionToHome: async (options) => {
      assert.deepEqual(options, { forceMatchScopeReset: true });
      events.push("home");
    },
    showWaiting() {
      store.updatePresentation({ waitingText: "waiting" });
      store.updatePresentation({ homeVisible: true });
    },
    clearWaiting() {
      store.updatePresentation({ waitingText: "" });
      events.push("dismiss");
    },
  });
  return {
    ...flow,
    session,
    events,
    notifications,
    store,
    request,
    cancellation,
    cancel: () =>
      flow.cancel(
        () => profileCurrent,
        () => events.push("retry"),
      ),
    invalidate: () => {
      active = false;
    },
    changeProfile: () => {
      profileCurrent = false;
    },
  };
}

test("automatch publishes waiting and completion separately without holding a batch across the request", async () => {
  const h = automatchHarness();
  const started = h.start(() => {
    h.store.updatePresentation({ waitingText: "pending" });
    h.store.updatePresentation({ homeVisible: false });
  });
  assert.equal(h.session.isWaitingForInviteToGetAccepted, true);
  assert.deepEqual(h.notifications, ["waiting"]);
  h.store.updatePresentation({ waitingText: "unrelated update" });
  h.request.resolve(pending);
  await started;
  assert.deepEqual(h.notifications, ["waiting", "unrelated update", "pending"]);
  assert.equal(h.session.pendingAutomatch?.inviteId, pending.inviteId);
  assert.deepEqual(h.events, ["connect:auto-game"]);
});

test("dismissal during the pending callback prevents navigation", async () => {
  const h = automatchHarness();
  const started = h.start(h.dismiss);
  h.request.resolve(pending);
  await started;
  assert.deepEqual(h.events, ["dismiss"]);
  assert.equal(h.session.pendingAutomatch, null);
});

test("only the latest automatch can navigate the same session", async () => {
  const h = automatchHarness();
  const first = h.start(() => assert.fail("superseded response"));
  h.dismiss();
  h.dismiss();
  const next = h.start();
  h.request.resolve(pending);
  await Promise.all([first, next]);
  assert.deepEqual(h.events, ["dismiss", "connect:auto-game"]);
});

for (const outcome of ["resolve", "reject"]) {
  for (const canceled of [false, true]) {
    test(`late automatch ${outcome} is ignored after ${canceled ? "dismissal" : "navigation"}`, async () => {
      const h = automatchHarness();
      const started = h.start(() => assert.fail("late response"));
      if (canceled) h.dismiss();
      else h.invalidate();
      if (outcome === "resolve") h.request.resolve(pending);
      else h.request.reject(new Error("offline"));
      await started;
      assert.deepEqual(h.events, canceled ? ["dismiss"] : []);
    });
  }
}

for (const outcome of ["decline", "reject"]) {
  test(`automatch start failure (${outcome}) restores the current board`, async () => {
    const h = automatchHarness();
    const started = h.start();
    h.session.activeRouteState = {
      ...h.session.activeRouteState,
      mode: "event",
      path: "event/party",
      eventId: "party",
    };
    if (outcome === "reject") h.request.reject(new Error("offline"));
    else h.request.resolve({ ok: false });
    await started;
    assert.equal(h.session.pendingAutomatch, null);
    assert.equal(h.session.isWaitingForInviteToGetAccepted, false);
    assert.deepEqual(h.events, ["dismiss", "reset:event/party"]);
  });
}

for (const outcome of [
  "canceled",
  "declined",
  "offline",
  "navigated",
  "restored",
]) {
  test(`pending automatch waits for cancellation (${outcome})`, async () => {
    const h = automatchHarness();
    const started = h.start((id) => h.events.push("pending:" + id));
    const cancellation = h.cancel();
    h.request.resolve(pending);
    await new Promise(setImmediate);
    assert.deepEqual(h.events, []);
    if (outcome === "navigated") h.invalidate();
    if (outcome === "restored") h.changeProfile();
    if (outcome === "offline") h.cancellation.reject(new Error("offline"));
    else h.cancellation.resolve({ ok: outcome !== "declined" });
    await Promise.all([started, cancellation]);
    if (outcome === "navigated") assert.deepEqual(h.events, []);
    else if (outcome === "declined" || outcome === "offline") {
      assert.deepEqual(h.events, [
        "retry",
        "pending:auto-game",
        "connect:auto-game",
      ]);
    } else {
      assert.deepEqual(h.events, ["dismiss", "reset:"]);
      assert.equal(h.session.pendingAutomatch, null);
      assert.equal(h.session.isWaitingForInviteToGetAccepted, false);
    }
  });
}
