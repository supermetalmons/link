import { required } from "./fixtures/canonicalData.mjs";
import { createAutomatchFlow } from "../src/game/automatchFlow.ts";
import { createTestSession } from "./fixtures/gameSession.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import ts from "typescript";

registerTypeScriptTestHooks();

const { createGameControlsStore } =
  await import("../src/game/gameControlsStore.ts");
const { createSessionControlsPresenter } =
  await import("../src/game/sessionControls.ts");
const source = ts.createSourceFile(
  "gameController.ts",
  readFileSync(
    new URL("../src/game/gameController.ts", import.meta.url),
    "utf8",
  ),
  ts.ScriptTarget.Latest,
  true,
);

/** @param {string[]} names @param {Record<string, unknown>} dependencies @returns {unknown} */
function instantiate(names, dependencies) {
  const declarations = names.map((name) => {
    const node = source.statements.find(
      (item) => ts.isFunctionDeclaration(item) && item.name?.text === name,
    );
    assert.ok(node, name);
    return node.getText(source).replace(/^export /, "");
  });
  const { outputText } = ts.transpileModule(
    `${declarations.join("\n")}
    return { ${names.join(", ")} };`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  );
  return new Function(...Object.keys(dependencies), outputText)(
    ...Object.values(dependencies),
  );
}

function harness({ started = false, puzzle = false } = {}) {
  const store = createGameControlsStore({
    duration: 90,
    progress: 0,
    requestDate: 1,
  });
  store.updatePresentation({
    inviteLinkVisible: true,
    botGameVisible: true,
    navigationVisible: true,
  });
  /**
   * @type {import("../src/game/gameControlsModel.ts").GameControlsSnapshot[]}
   */
  const notifications = [];
  store.subscribe(() => notifications.push(store.getSnapshot()));
  /** @type {Array<{ name: string; value: unknown; snapshot: import("../src/game/gameControlsModel.ts").GameControlsSnapshot; notifications: number; }>} */
  const effects = [];
  const record = (
    /** @type {string} */ name,
    /** @type {unknown} */ value = undefined,
  ) =>
    effects.push({
      name,
      value,
      snapshot: store.getSnapshot(),
      notifications: notifications.length,
    });
  /** @type {Parameters<typeof createSessionControlsPresenter>[0]} */
  const commands = {
    setHomeVisible(value) {
      store.updatePresentation({ homeVisible: value });
      record("setHomeVisible", value);
    },
    setInviteLinkActionVisible(value) {
      store.updatePresentation({ inviteLinkVisible: value });
      record("setInviteLinkActionVisible", value);
    },
    setBotGameOptionVisible(value) {
      store.updatePresentation({ botGameVisible: value });
      record("setBotGameOptionVisible", value);
    },
    setNavigationListButtonVisible(value) {
      store.updatePresentation({ navigationVisible: value });
      record("setNavigationListButtonVisible", value);
    },
    showMoveHistoryButton(value) {
      store.updatePresentation({ moveHistoryVisible: value });
      record("showMoveHistoryButton", value);
    },
    setBrushAndNavigationButtonDimmed: (dimmed) => {
      store.updatePresentation({
        navigationDimmed: dimmed,
        appearanceDimmed: dimmed,
      });
    },
    setUndoVisible: (visible) =>
      store.dispatchGameControls({ type: "setUndoVisible", visible }),
    setAutomoveActionVisible: (visible) =>
      store.dispatchGameControls({ type: "setAutomoveVisible", visible }),
    showResignButton: () => store.dispatchGameControls({ type: "showResign" }),
    setIslandButtonDimmed: (value) => {
      record("island", value);
    },
    setAutomatchVisible: (value) => {
      record("automatch-visible", value);
    },
    setAutomatchEnabled: (value) => {
      record("automatch-enabled", value);
    },
    setAutomatchWaitingState: (value) => {
      record("automatch-waiting", value);
    },
    setPlaySamePuzzleAgainButtonVisible: () =>
      assert.fail("unexpected puzzle controls"),
    setAutomoveActionEnabled: () => assert.fail("unexpected automove controls"),
    setUndoEnabled: () => assert.fail("unexpected undo controls"),
    setWatchOnlyVisible: () => assert.fail("unexpected watch controls"),
    showVoiceReactionButton: () => assert.fail("unexpected reaction controls"),
    hideTimerButtons: () => assert.fail("unexpected timer controls"),
    disableAndHideUndoResignAndTimerControls: () =>
      assert.fail("unexpected hidden controls"),
    setEndMatchVisible: () => assert.fail("unexpected end controls"),
    setEndMatchConfirmed: () => assert.fail("unexpected end confirmation"),
    showWaitingStateText: () => assert.fail("unexpected waiting controls"),
    showPrimaryAction: () => assert.fail("unexpected primary action"),
  };
  const game = { toFen: () => "game", activeColor: "white", turnNumber: 1 };
  const session = createTestSession();
  session.didStartLocalGame = started;
  session.currentInputs.push({ i: 1, j: 2, equals: () => false });
  const api =
    /** @type {{applyOutput(previous: readonly string[], fen: string, output: MonsRulesInputResolution, remote: boolean, bot: boolean, assistance: "none"): boolean}} */ (
      instantiate(["applyOutput"], {
        session,
        game,
        isOnlineGame: false,
        isGameWithBot: false,
        puzzleMode: puzzle,
        ...commands,
        ...createSessionControlsPresenter(commands),
        batchGameControlsUpdates: store.batchUpdates,
        ensureLocalRematchSeriesInitialized: () => record("local-history"),
        dismissNotificationBannerIfNeeded: () => record("dismiss-banner"),
        handleStaleOnlineLocalOutput: () => false,
        isCreateInviteRoute: () => true,
        isBotsRoute: () => false,
        MonsRules: { Color: { White: "white", Black: "black" } },
        Board: Object.fromEntries(
          [
            "removeHighlights",
            "hideBoardPlayersInfo",
            "hideAllMoveStatuses",
            "runMonsBoardAsDisplayWaitingAnimation",
          ].map((name) => [name, () => record(name)]),
        ),
        updateBoardMoveStatuses: () => record("move-statuses"),
        updateUndoButtonBasedOnGameState: () => record("undo-sync"),
        syncInviteBotIntoLocalGameButton: () => record("bot-sync"),
        triggerMoveHistoryPopupReload: () => record("history-reload"),
        playSounds: () => {},
      })
    );
  return {
    ...api,
    state: () => session,
    store,
    notifications,
    effects,
  };
}

/** @typedef {import("mons-rules").InputResolution} MonsRulesInputResolution */
const firstMove = (/** @type {ReturnType<typeof harness>} */ h) =>
  h.applyOutput(
    [],
    "",
    { kind: "complete", inputFen: "move", events: [] },
    false,
    false,
    "none",
  );

test("the first local move publishes initialized controls once before ordinary move effects", () => {
  const h = harness();
  assert.equal(firstMove(h), false);
  assert.equal(h.state().didStartLocalGame, true);
  assert.deepEqual(h.state().currentInputs, []);
  assert.deepEqual(h.notifications, [h.store.getSnapshot()]);
  const { presentation } = required(h.notifications[0]);
  assert.equal(presentation.homeVisible, true);
  assert.equal(presentation.inviteLinkVisible, false);
  assert.equal(presentation.botGameVisible, false);
  assert.equal(presentation.navigationVisible, false);
  assert.equal(presentation.moveHistoryVisible, true);
  assert.equal(presentation.gameControls.undo.visible, true);
  assert.equal(presentation.gameControls.automove.visible, true);
  assert.equal(presentation.gameControls.resignVisible, true);
  const initialization = h.effects.find(
    (/** @type {{ name: string; }} */ effect) =>
      effect.name === "showMoveHistoryButton",
  );
  assert.equal(
    required(initialization).snapshot.presentation.moveHistoryVisible,
    true,
  );
  assert.equal(required(initialization).notifications, 0);
  assert.equal(
    required(
      h.effects.find(
        (/** @type {{ name: string; }} */ effect) =>
          effect.name === "move-statuses",
      ),
    ).notifications,
    1,
  );

  const snapshot = h.store.getSnapshot();
  firstMove(h);
  assert.strictEqual(h.store.getSnapshot(), snapshot);
  assert.equal(h.notifications.length, 1);
  assert.equal(
    h.effects.filter(
      (/** @type {{ name: string; }} */ effect) =>
        effect.name === "local-history",
    ).length,
    1,
  );
});

test("first-move initialization preserves puzzle navigation and does not show resignation", () => {
  const h = harness({ puzzle: true });
  firstMove(h);
  assert.equal(h.notifications.length, 1);
  assert.equal(h.store.getSnapshot().presentation.navigationVisible, true);
  assert.equal(
    h.store.getSnapshot().presentation.gameControls.resignVisible,
    false,
  );
});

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
    requestDate: 1,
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
    connection: {
      automatch: () => request.promise,
      cancelAutomatch: () => cancellation.promise,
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
