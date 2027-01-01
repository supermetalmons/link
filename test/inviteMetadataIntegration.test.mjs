import {
  createTestConnection,
  createTestSessionAuth,
} from "./fixtures/connection.mjs";
import { canonicalProfile, required } from "./fixtures/canonicalData.mjs";
import { canonicalScoreMatchPair } from "./fixtures/completedMatchPair.mjs";
import { createTestSession, showTestArchive } from "./fixtures/gameSession.mjs";
import {
  harness,
  match,
  response,
  sessionUser,
  settle,
  snapshot,
  wagerRecord,
} from "./fixtures/inviteSession.ts";
import assert from "node:assert/strict";
import { whiteOpening } from "./support/matchScenarios.ts";
import { registerTypeScriptTestHooks } from "./support/typescriptHooks.mjs";
import test from "node:test";
import { moveBatchHistory } from "@mons/shared/game-sessions";
import { moveDeliveryStorageKey } from "../src/connection/moveDelivery.ts";
import {
  readPendingRematchEnd,
  rematchEndDeliveryStorageKey,
} from "../src/connection/rematchEndDelivery.ts";
import { INVITE_METADATA_REFRESH_MS } from "@mons/shared/invite-metadata";

registerTypeScriptTestHooks();

const { createGameControlsStore } =
  await import("../src/game/gameControlsStore.ts");
const { GameBootstrapApiError } =
  await import("../src/services/gameBootstrapApi.ts");
const { SessionApiError, SessionNetworkError } =
  await import("../src/services/sessionApi.ts");
const { InviteMetadataApiError } =
  await import("../src/services/inviteMetadataApi.ts");
const { InviteMetadataChannel: ActualInviteMetadataChannel } =
  await import("../src/connection/inviteMetadataChannel.ts");
const {
  GameplayApiError,
  createInviteViaApi,
  joinInviteViaApi,
  ensureMatchViaApi,
  proposeRematchViaApi,
  endRematchViaApi,
  surrenderMatchViaApi,
} = await import("../src/services/gameplayApi.ts");

/**
 * @typedef {import("../src/session/sessionAuth.ts").SessionUser} SessionUser
 * @typedef {import("@mons/shared/invite-metadata").InviteMetadataSnapshot} Metadata
 * @typedef {import("@mons/shared/invite-metadata").InviteMetadataViewer} Viewer
 * @typedef {import("@mons/shared/invite-metadata").ReadInviteMetadataResponse} MetadataResponse
 * @typedef {typeof import("../src/services/gameplayApi.ts")} GameplayApi
 * @typedef {ConstructorParameters<typeof ActualInviteMetadataChannel>[0]} MetadataChannelOptions
 */
/** @template [T=void] @returns {PromiseWithResolvers<T>} */
const deferred = () => Promise.withResolvers();

/** @param {unknown[] | string | undefined} entry @returns {Error} */
function loggedError(entry) {
  const error = Array.isArray(entry) ? entry.at(-1) : undefined;
  assert.ok(error instanceof Error);
  return error;
}

/** @param {(unknown[] | string)[]} errors */
function assertPausedDelivery(errors) {
  assert.equal(errors.length, 1);
  const entry = errors[0];
  assert.ok(Array.isArray(entry));
  assert.equal(entry[1], "paused");
  assert.equal(loggedError(entry).message, "move-authentication-changed");
}

const { createOnlineRematchControls } =
  await import("../src/game/onlineRematchControls.ts");
/**
 * @param {ReturnType<typeof harness>} h
 * @param {{reconnecting?: boolean; waiting?: boolean; historical?: boolean}} [options]
 */
function clickEndMatch(
  h,
  { reconnecting = false, waiting = false, historical = false } = {},
) {
  const session = createTestSession();
  if (historical) showTestArchive(session);
  else if (waiting) session.boardView.showWaiting();
  session.openInvite(false);
  if (reconnecting) session.recoverPlayer(true);
  else {
    session.beginConnection(true);
    session.completeConnection();
  }
  if (waiting) session.waitForRematch("discovered");
  else session.finishRound({ reason: "score", winner: "white" });
  const store = createGameControlsStore({
    duration: 60,
    progress: 0,
    startedAt: { wallMs: 0, monotonicMs: 0 },
  });
  session.bindControls({
    getCurrentSessionId: () => 1,
    isAwaitingMatchResult: () => false,
    isSeriesEnded: () => !!h.matchClient.rematchSeriesEndIsIndicated(),
    updateGameControlsContext: store.publishSession,
  });
  store.subscribe(() => {
    const { presentation } = store.getSnapshot();
    if (presentation.endMatchConfirmed) {
      assert.equal(presentation.gameControls.primaryAction, "none");
      assert.ok(h.matchClient.rematchSeriesEndIsIndicated());
      h.events.ui.push("optimistic-ended");
    }
  });
  const dependencies = {
    batchGameControlsUpdates: store.batchUpdates,
    connection: h.matchClient,
    session,
    restoreLiveBoardView: () => {},
    triggerMoveHistoryPopupReload: () => {},
  };
  return createOnlineRematchControls(dependencies).didClickEndMatchButton();
}

/** @param {{ synchronousUser?: (Pick<SessionUser, "uid"> & Partial<Omit<SessionUser, "uid">>) | null }} [options] */
function signInHarness({ synchronousUser = null } = {}) {
  const sessionAuth = createTestSessionAuth();
  const h = harness({ sessionAuth });
  const initialListeners = sessionAuth.listenerCount();
  const creation = deferred();
  let creates = 0;
  let unsubscribes = 0;
  const subscribe = sessionAuth.onAuthStateChanged;
  sessionAuth.onAuthStateChanged = (listener) => {
    const unsubscribe = subscribe(listener);
    if (synchronousUser) sessionAuth.currentUser = sessionUser(synchronousUser);
    listener(sessionAuth.currentUser);
    return () => {
      unsubscribes++;
      unsubscribe();
    };
  };
  sessionAuth.signInAnonymously = () => {
    creates++;
    return creation.promise;
  };
  return {
    ...h,
    creation,
    signInListeners: () => sessionAuth.listenerCount() - initialListeners,
    creates: () => creates,
    unsubscribes: () => unsubscribes,
    publish: h.authChange,
  };
}

test("sign-in waiters return a published replacement while anonymous creation is still pending", async () => {
  for (const lateFailure of [false, true]) {
    const h = signInHarness();
    /** @type {string | undefined} */
    let result = "pending";
    const signingIn = h.authClient.signIn().then((uid) => {
      result = uid;
      return uid;
    });
    try {
      await settle();
      assert.equal(h.creates(), 1);
      assert.equal(h.signInListeners(), 1);
      assert.equal(result, "pending");
      h.publish({ uid: "replacement" });
      await settle();
      assert.equal(result, "replacement");
      assert.equal(await signingIn, "replacement");
      assert.equal(h.signInListeners(), 0);
      assert.equal(h.unsubscribes(), 1);
      if (lateFailure)
        required(h.creation.reject)(new Error("old-anonymous-create-failed"));
      else required(h.creation.resolve)();
      await settle();
      assert.equal(result, "replacement");
      assert.deepEqual(h.events.errors, []);
    } finally {
      required(h.creation.resolve)();
      await signingIn;
    }
  }
});

test("a failed anonymous creation without a published user releases the sign-in listener", async () => {
  const h = signInHarness();
  const signingIn = h.authClient.signIn();
  await settle();
  assert.equal(h.signInListeners(), 1);
  required(h.creation.reject)(new Error("anonymous-create-unavailable"));
  assert.equal(await signingIn, undefined);
  assert.equal(h.signInListeners(), 0);
  assert.equal(h.unsubscribes(), 1);
  assert.equal(h.events.errors.length, 1);
  assert.match(
    loggedError(h.events.errors[0]).message,
    /anonymous-create-unavailable/,
  );
});

test("failed recovery sign-in only marks the current invite unavailable", async () => {
  for (const leave of [false, true]) {
    const h = signInHarness();
    h.instance.signInIfNeededAndConnectToGame("invite", false);
    await settle();
    if (leave) h.instance.detachFromMatchSession();
    h.creation.reject(new Error("anonymous-create-unavailable"));
    await settle();
    assert.deepEqual(h.events.ui, leave ? [] : ["load-failed"]);
    assert.equal(h.events.bootstrapReads.length, 0);
    assert.equal(h.signInListeners(), 0);
  }
});

test("a synchronous auth notification also releases the sign-in listener", async () => {
  const h = signInHarness({ synchronousUser: { uid: "replacement" } });
  /** @type {string | undefined} */
  let result = "pending";
  const signingIn = h.authClient.signIn().then((uid) => {
    result = uid;
    return uid;
  });
  try {
    await settle();
    assert.equal(result, "replacement");
    assert.equal(h.signInListeners(), 0);
    assert.equal(h.unsubscribes(), 1);
    required(h.creation.resolve)();
    assert.equal(await signingIn, "replacement");
    assert.deepEqual(h.events.errors, []);
  } finally {
    required(h.creation.resolve)();
    await signingIn;
  }
});

test("game bootstrap preserves linked-login actors and recovers before independent wagers", async (t) => {
  const wagers = {
    invite: wagerRecord({
      state: "agreed",
      agreed: {
        material: "dust",
        count: 3,
        total: 6,
        proposerId: "host",
        accepterId: "guest",
        acceptedAt: 1,
      },
    }),
  };
  const loginUid = "linked-login";
  let refreshes = 0;
  const sessionAuth = createTestSessionAuth(
    sessionUser({
      uid: loginUid,
      getIdToken: async (refresh) => {
        if (refresh) refreshes++;
        return "token";
      },
    }),
  );
  const h = harness({ wagers, loginUid, sessionAuth });
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  assert.deepEqual(
    h.events.matchReads.map(({ playerId, matchId }) => ({ playerId, matchId })),
    [{ playerId: "host", matchId: "invite" }],
  );
  assert.ok(required(h.events.matchReads[0]).signal instanceof AbortSignal);
  assert.equal(h.events.wagerReads.length, 1);
  assert.equal(required(h.context()).loginUid, loginUid);
  assert.equal(required(h.context()).actorUid, "host");
  assert.equal(required(h.events.wagerStates[0]).state, null);
  assert.deepEqual(h.wager(), wagers.invite);
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(required(h.events.bootstrapReads[0]).loginUid, loginUid);
  assert.ok(
    h.events.ui.indexOf("recover") < h.events.ui.indexOf("wagers-known"),
  );
  assert.equal(refreshes, 0);
  required(h.channel()).emit(
    snapshot({ revision: 2, hostRematches: { state: "open", indices: [1] } }),
  );
  assert.deepEqual(h.wager(), wagers.invite);
  h.instance.detachFromMatchSession();
});

const firstMove = "l10,5;l9,4";
const secondMove = "l9,4;l8,5";
const confirmed = whiteOpening([firstMove]);
const advanced = whiteOpening([firstMove, secondMove]);
const alternative = whiteOpening(["l10,5;l9,5"]);

function pendingEndRecord(matchId = "invite") {
  return {
    loginUid: "login",
    inviteId: "invite",
    actorUid: "host",
    matchId,
    operationId: crypto.randomUUID(),
  };
}

/** @param {ReturnType<typeof pendingEndRecord>} record */
function journalWithPendingMove(record) {
  const scope = {
    loginUid: record.loginUid,
    inviteId: record.inviteId,
    matchId: record.matchId,
    playerId: record.actorUid,
  };
  return new Map([
    [
      rematchEndDeliveryStorageKey(record),
      JSON.stringify({ version: 1, record }),
    ],
    [
      moveDeliveryStorageKey(scope),
      JSON.stringify({
        version: 1,
        scope,
        confirmed: { fen: match.fen, flatMovesString: match.flatMovesString },
        pending: [{ moveFen: firstMove, fen: confirmed.fen }],
      }),
    ],
  ]);
}

test("prefetched bootstrap is reused only while no matching move recovery has started", async () => {
  const metadata = response();
  /** @type {import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse} */
  const prefetched = {
    ok: true,
    schemaVersion: 1,
    metadata: metadata.snapshot,
    viewer: metadata.viewer,
    hasPendingProposal: false,
    match: {
      inviteId: "invite",
      matchId: "invite",
      revision: 1,
      hostPlayerId: "host",
      guestPlayerId: "guest",
      hostMatch: match,
      guestMatch: { ...match, color: "black" },
    },
  };
  for (const recoveryTiming of ["none", "before-adoption", "during-adoption"]) {
    /** @type {PromiseWithResolvers<import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse>} */
    const pending = deferred();
    let adoptions = 0;
    const h = harness({
      records:
        recoveryTiming === "none"
          ? new Map()
          : journalWithPendingMove(pendingEndRecord()),
      takeBootstrap: () => {
        adoptions++;
        return { promise: pending.promise, abort: () => {} };
      },
      readMatch: () => confirmed,
      submitMove: async () => ({
        ok: true,
        inviteId: "invite",
        matchId: "invite",
        actorUid: "host",
        outcome: "applied",
      }),
    });
    const recoverMove = async () => {
      h.wake();
      await settle();
      const delivery = required(h.events.deliveries[0]);
      assert.equal(delivery.confirmationVersion, 1);
      assert.equal(delivery.hasPendingMoves, false);
    };
    if (recoveryTiming === "before-adoption") {
      required(pending.resolve)(prefetched);
      await recoverMove();
    }
    h.instance.connectToGame("login", "invite", false);
    await settle();
    if (recoveryTiming === "during-adoption") await recoverMove();
    required(pending.resolve)(prefetched);
    await settle();
    assert.deepEqual(h.events.errors, [], recoveryTiming);
    assert.equal(h.context()?.actorUid, "host", recoveryTiming);
    assert.equal(
      required(h.currentMatch()).fen,
      recoveryTiming === "none" ? match.fen : confirmed.fen,
    );
    assert.equal(
      h.events.bootstrapReads.length,
      recoveryTiming === "none" ? 0 : 1,
    );
    assert.equal(adoptions, 1);
    h.instance.detachFromMatchSession();
  }
});

for (const outcome of ["approved", "conflict", "canceled"]) {
  test(`a cancellation settled before admission discards the pending prefetch (${outcome})`, async (t) => {
    const record = {
      ...pendingEndRecord("invite1"),
      cancelPending: true,
      opponentUid: "guest",
      inviteRevision: 1,
    };
    const proposal = { state: /** @type {const} */ ("open"), indices: [1] };
    const pending = snapshot({ hostRematches: proposal });
    const canceled = outcome === "canceled";
    const latest = snapshot({
      revision: 2,
      hostRematches: canceled ? { ...proposal, state: "ended" } : proposal,
      guestRematches: canceled ? pending.guestRematches : proposal,
    });
    const end = t.mock.fn(async () => {
      if (!canceled)
        throw new GameplayApiError(
          "failed-precondition",
          "rematch-no-longer-pending",
        );
      return {
        ok: /** @type {const} */ (true),
        inviteId: record.inviteId,
        actorUid: record.actorUid,
        rematches: latest.hostRematches,
      };
    });
    const h = harness({
      records: new Map([
        [
          rematchEndDeliveryStorageKey(record),
          JSON.stringify({ version: 1, record }),
        ],
      ]),
      end,
      read: (attempt) =>
        response(attempt === 1 && outcome !== "approved" ? pending : latest),
      takeBootstrap: () => ({
        abort() {},
        promise: Promise.resolve({
          ok: true,
          schemaVersion: 1,
          metadata: pending,
          viewer: response().viewer,
          hasPendingProposal: true,
          match: {
            inviteId: record.inviteId,
            matchId: record.matchId,
            revision: 1,
            hostPlayerId: record.actorUid,
            guestPlayerId: record.opponentUid,
            hostMatch: match,
            guestMatch: null,
          },
        }),
      }),
    });
    t.after(() => h.instance.detachFromMatchSession());
    h.wake();
    await settle();
    assert.equal(h.pendingEnd(), null);
    await h.connect();
    assert.equal(h.events.bootstrapReads.length, 1);
    assert.equal(
      h.context()?.matchId,
      canceled ? record.inviteId : record.matchId,
    );
    assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), canceled);
    assert.ok(!h.events.ui.includes("pending-rematch"));
    assert.equal(end.mock.callCount(), outcome === "approved" ? 0 : 1);
  });
}

test("selection drift after adopting the initial request refetches once with the current choice", async () => {
  for (const original of ["current", "approved"]) {
    /** @type {PromiseWithResolvers<import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse>} */
    const pending = deferred();
    const startingEnd = original === "current";
    const record = pendingEndRecord();
    const records = new Map();
    if (!startingEnd)
      records.set(
        rematchEndDeliveryStorageKey(record),
        JSON.stringify({ version: 1, record }),
      );
    const hold = deferred();
    /** @type {string[]} */
    const selections = [];
    let prefetch = !startingEnd;
    const h = harness({
      records,
      initial: response(
        snapshot({ hostRematches: { state: "open", indices: [1] } }),
      ),
      takeBootstrap: (_id, _user, selection) => {
        if (!prefetch) return null;
        selections.push(required(selection));
        return { promise: pending.promise, abort: () => {} };
      },
      end: async () => {
        if (startingEnd) await hold.promise;
        return {
          ok: true,
          inviteId: "invite",
          actorUid: "host",
          rematches: { state: "ended", indices: [] },
        };
      },
    });
    if (startingEnd) {
      h.setResponse(response());
      await h.connect();
      h.setResponse(
        response(snapshot({ hostRematches: { state: "open", indices: [1] } })),
      );
      prefetch = true;
    }
    const reads = h.events.bootstrapReads.length;
    h.instance.connectToGame("login", "invite", false);
    await settle();
    if (startingEnd) assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    else h.wake();
    await settle();
    assert.equal(!!h.pendingEnd(), startingEnd);
    required(pending.reject)(
      new GameBootstrapApiError("initial-game-bootstrap-selection-changed"),
    );
    await settle();
    assert.deepEqual(h.events.errors, []);
    assert.deepEqual(selections, [original]);
    assert.equal(h.events.bootstrapReads.length, reads + 1);
    assert.equal(
      required(h.events.bootstrapReads.at(-1)).selection,
      startingEnd ? "approved" : "current",
    );
    assert.equal(
      required(h.context()).matchId,
      startingEnd ? "invite" : "invite1",
    );
    hold.resolve();
    await settle();
    h.instance.detachFromMatchSession();
  }
});

test("explicit adopted game failures do not trigger selection recovery reads", async () => {
  for (const status of [404, 429]) {
    /** @type {PromiseWithResolvers<import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse>} */
    const pending = deferred();
    const h = harness({
      takeBootstrap: () => ({ promise: pending.promise, abort: () => {} }),
    });
    h.instance.connectToGame("login", "invite", false);
    required(pending.reject)(
      new GameBootstrapApiError(`http-${status}`, status),
    );
    await settle();
    assert.equal(h.events.bootstrapReads.length, 0);
    assert.equal(h.context(), null);
    assert.ok(
      h.events.ui.includes(status === 404 ? "not-found" : "load-failed"),
    );
  }
});

test("a selection change from a canceled initial attempt cannot read or install a game", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-bootstrap").ReadGameBootstrapResponse>} */
  const pending = deferred();
  const h = harness({
    takeBootstrap: () => ({ promise: pending.promise, abort: () => {} }),
  });
  h.instance.connectToGame("login", "invite", false);
  h.instance.detachFromMatchSession();
  required(pending.reject)(
    new GameBootstrapApiError("initial-game-bootstrap-selection-changed"),
  );
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(h.events.bootstrapReads.length, 0);
  assert.equal(h.events.observed.length, 0);
  assert.equal(h.context(), null);
});

test("a loaded game remains available while wagers are unknown and rejects wager writes", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-wagers").ReadInviteWagersResponse>} */
  const pending = deferred();
  const h = harness({ readWagers: () => pending.promise });
  await h.connect();
  assert.equal(required(h.context()).actorUid, "host");
  assert.equal(h.wager(), null);
  assert.ok(h.events.ui.includes("recover"));
  assert.ok(!h.events.ui.includes("wagers-known"));
  const result = await h.wagerClient.sendWagerProposal("dust", 1);
  assert.deepEqual(result, { ok: false });
  required(pending.resolve)({ ok: true, snapshot: wagerSnapshot(1) });
  await settle();
  assert.ok(h.events.ui.includes("wagers-known"));
  assert.equal(h.wager(), null);
  h.instance.detachFromMatchSession();
});

for (const scenario of [
  "timeout",
  "offline",
  "rate limit",
  "session renewal",
  "account switch",
  "navigate",
  "forbidden",
  "exhausted",
]) {
  test(`replacement admission handles ${scenario} after the old channel closes`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
    const next = response(snapshot({ revision: 4, guestId: "next-guest" }));
    const h = harness({
      read: async (attempt) => {
        if (attempt === 1) return response(snapshot());
        if (scenario === "exhausted")
          throw new TypeError("network unavailable");
        if (attempt !== 2) return next;
        if (scenario === "rate limit")
          throw new GameBootstrapApiError("http-429", 429, 60_000);
        if (scenario === "forbidden")
          throw new GameBootstrapApiError("http-403", 403);
        throw new GameBootstrapApiError("timeout");
      },
    });
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const channel = required(h.channel());
    channel.emit(next.snapshot);
    await settle();
    assert.equal(channel.stops, 1);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(h.context(), null);
    assert.equal(h.events.bootstrapReads.length, 2);
    if (scenario === "forbidden") {
      t.mock.timers.tick(60_000);
      await settle();
      assert.equal(h.events.ui.at(-1), "load-failed");
      assert.equal(h.events.bootstrapReads.length, 2);
      return;
    }
    assert.equal(h.events.ui.at(-1), "retrying");
    if (scenario === "navigate" || scenario === "account switch") {
      if (scenario === "navigate") h.instance.detachFromMatchSession();
      else h.authChange({ uid: "other" });
      h.wake();
      t.mock.timers.tick(60_000);
      await settle();
      assert.equal(h.events.bootstrapReads.length, 2);
      assert.equal(h.events.bootstrapReads[1]?.signal?.aborted, true);
      assert.equal(h.context(), null);
      return;
    }
    if (scenario === "exhausted") {
      for (let index = 0; index < 6; index++) {
        t.mock.timers.tick(60_000);
        await settle();
      }
      assert.equal(h.events.bootstrapReads.length, 5);
      assert.equal(h.events.ui.at(-1), "load-failed");
      return;
    }
    if (scenario === "session renewal") {
      h.authChange({ uid: "login", generation: "refreshed" });
      t.mock.timers.tick(1_000);
    } else if (scenario === "offline") {
      h.setOnline(false);
      t.mock.timers.tick(30_000);
      await settle();
      assert.equal(h.events.bootstrapReads.length, 2);
      h.setOnline(true);
      h.wake();
    } else if (scenario === "rate limit") {
      h.wake();
      t.mock.timers.tick(59_999);
      await settle();
      assert.equal(h.events.bootstrapReads.length, 2);
      t.mock.timers.tick(1);
    } else t.mock.timers.tick(1_000);
    await settle();
    assert.equal(h.matchClient.getOpponentId(), "next-guest");
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(h.events.bootstrapReads.length, 3);
    assert.ok(!h.events.ui.includes("load-failed"));
    assert.deepEqual(h.events.errors, []);
  });
}

test("a finished journal without player IDs requires a matching unsealed room read and two verified positions", async (t) => {
  const scope = {
    loginUid: "login",
    inviteId: "invite",
    matchId: "invite",
    playerId: "host",
  };
  const key = moveDeliveryStorageKey(scope);
  const saved = JSON.stringify({
    version: 1,
    scope,
    pending: [],
    finished: true,
    confirmed: { fen: confirmed.fen, flatMovesString: firstMove },
  });
  const records = new Map([[key, saved]]);
  const h = harness({
    records,
    initial: response(snapshot({ revision: 3, guestId: "new-guest" })),
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  const channel = required(h.events.matches.at(-1)).options;
  const current = required(channel.initialSnapshot);
  assert.equal(h.matchClient.isAwaitingMatchResult(), true);
  channel.onSnapshot(current);
  channel.onSnapshot(current, false, { ...current, revision: 2 });
  channel.onSnapshot(current, false, { ...current, guestPlayerId: "other" });
  const inconsistent = {
    ...current,
    revision: 4,
    guestMatch: { ...required(current.guestMatch), fen: alternative.fen },
  };
  channel.onSnapshot(inconsistent, false, inconsistent);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(records.get(key), saved);
  const corrected = { ...current, revision: 5 };
  channel.onSnapshot(corrected, false, corrected);
  assert.equal(h.matchClient.isAwaitingMatchResult(), false);
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(h.currentMatch()?.flatMovesString, "");
  assert.equal(records.has(key), false);
});

for (const guestId of ["guest", null]) {
  test(`guest replacement backs off during repeated reads of ${guestId ? "the previous guest" : "a vacant seat"}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
    const current = response(snapshot({ revision: 4, guestId: "replacement" }));
    const stale = response(snapshot({ revision: 2, guestId }));
    const h = harness({
      read: async (attempt) => {
        if (attempt === 1) return response();
        return Date.now() < 10_500 ? stale : current;
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    required(h.channel()).emit(current.snapshot);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 3);
    assert.equal(h.events.ui.at(-1), "retrying");
    assert.equal(h.context(), null);
    t.mock.timers.tick(999);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 3);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 4);
    assert.equal(h.matchClient.getOpponentId(), "replacement");
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.deepEqual(h.events.errors, []);
  });
}

test("guest replacement keeps the verified guest through stale snapshots after restoring a missing seat", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const original = response(snapshot());
  const current = response(snapshot({ revision: 4, guestId: "replacement" }));
  const h = harness({
    read: async (attempt) =>
      attempt === 2 || attempt >= 5 ? current : original,
    readMatch: (attempt) => (attempt === 2 ? null : match),
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  required(h.channel()).emit(current.snapshot);
  await settle();
  assert.equal(h.events.ensuredMatches.length, 1);
  assert.equal(h.context(), null);
  assert.equal(h.events.ui.at(-1), "retrying");
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 5);
  assert.equal(h.events.ensuredMatches.length, 1);
  assert.equal(h.matchClient.getOpponentId(), "replacement");
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.deepEqual(h.events.errors, []);
});

test("guest replacement waits for a current board and ignores late updates from the old guest", async (t) => {
  const gate = deferred();
  const old = response(snapshot({ revision: 2 }));
  const next = response(snapshot({ revision: 4, guestId: "new-guest" }));
  const h = harness({
    wagers: {},
    read: async (attempt) => {
      if (attempt === 2) await gate.promise;
      return attempt > 2 ? next : old;
    },
  });
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  const original = required(h.channel());
  required(h.wagerChannel()).emit(
    wagerSnapshot(3, { invite: proposalState(4) }),
  );
  original.emit({ ...next.snapshot, revision: 1 });
  original.emit({ ...next.snapshot, revision: 2 });
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(h.matchClient.getOpponentId(), "guest");
  original.emit(next.snapshot);
  await settle();
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(h.wager(), null);
  gate.resolve();
  await settle();
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(h.events.matches.length, 2);
  original.emit({ ...old.snapshot, revision: 6 });
  assert.equal(h.matchClient.getOpponentId(), "new-guest");
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.deepEqual(h.events.errors, []);
  h.instance.detachFromMatchSession();
});

for (const source of ["reconnect", "metadata"]) {
  test(`a newer guest on ${source} replaces the live pairing without inheriting its board, wagers or series`, async (t) => {
    const h = harness({
      initial: response(
        snapshot({ hostRematches: { state: "ended", indices: [] } }),
      ),
      wagers: {},
      readMatch: (attempt) => (attempt === 1 ? confirmed : match),
    });
    t.after(() => h.instance.detachFromProfileSession());
    await h.connect();
    const original = required(h.channel());
    required(h.wagerChannel()).emit(
      wagerSnapshot(3, { invite: proposalState(4) }),
    );
    assert.deepEqual(h.wager(), proposalState(4));
    const next = response(snapshot({ revision: 4, guestId: "another-guest" }));
    h.setResponse(next);
    if (source === "reconnect") await h.connect();
    else original.emit(next.snapshot);
    await settle();
    const latest = required(h.events.matches.at(-1)).options;
    assert.equal(latest.initialSnapshot?.guestPlayerId, "another-guest");
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.equal(original.stops, 1);
    assert.equal(h.currentMatch()?.flatMovesString, "");
    assert.equal(h.wager(), null);
    assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), false);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.deepEqual(h.events.errors, []);
    h.instance.detachFromMatchSession();
  });
}

for (const prior of ["move", "surrender"]) {
  test(`immediate readmission with a new guest drops the previous guest's confirmed ${prior}`, async () => {
    const h = harness({
      surrender: async () => ({ ok: true }),
    });
    await h.connect();
    if (prior === "move") {
      const { options } = required(h.events.matches.at(-1));
      options.onSnapshot({
        ...required(options.initialSnapshot),
        hostMatch: whiteOpening(["l10,5;l9,4"]),
        revision: 3,
      });
      await settle();
      assert.equal(h.currentMatch()?.flatMovesString, "l10,5;l9,4");
    } else {
      assert.equal(h.matchClient.surrender(), true);
      await settle();
      assert.equal(h.currentMatch()?.status, "surrendered");
    }
    h.instance.detachFromMatchSession();
    h.setResponse(
      response(snapshot({ revision: 4, guestId: "another-guest" })),
    );
    await h.connect();
    assert.equal(h.currentMatch()?.status, "active");
    assert.equal(h.currentMatch()?.flatMovesString, "");
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.deepEqual(h.events.errors, []);
    h.instance.detachFromMatchSession();
  });
}

test("fresh replacement metadata cancels End Match while its older read and the replacement bootstrap are in flight", async (t) => {
  const endRead = deferred();
  const admission = deferred();
  const old = response(snapshot({ revision: 3 }));
  const replacement = response(
    snapshot({ revision: 4, guestId: "replacement" }),
  );
  let posts = 0;
  const h = harness({
    read: async (attempt) => {
      if (attempt === 2) await endRead.promise;
      if (attempt >= 3) {
        await admission.promise;
        return replacement;
      }
      return old;
    },
    end: async ({ inviteId }) => {
      posts++;
      return {
        ok: true,
        inviteId,
        actorUid: "host",
        rematches: { state: "ended", indices: [] },
      };
    },
  });
  t.after(() => {
    endRead.resolve();
    admission.resolve();
    h.instance.detachFromMatchSession();
  });
  await h.connect();
  assert.equal(h.matchClient.sendEndMatchIndicator(), true);
  await settle();
  assert.equal(h.events.reads.length, 2);
  required(h.channel()).emit(replacement.snapshot);
  await settle();
  assert.equal(h.context(), null);
  endRead.resolve();
  await settle();
  assert.equal(posts, 0);
  assert.equal(h.pendingEnd(), null);
  admission.resolve();
  await settle();
  assert.equal(h.matchClient.getOpponentId(), "replacement");
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), false);
});

for (const command of ["end", "surrender"]) {
  test(`a replacement guest cancels ${command} while the HTTP token is loading`, async (t) => {
    const token = deferred();
    const next = response(snapshot({ revision: 2, guestId: "replacement" }));
    const h = harness({});
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      Response.json({
        ok: true,
        inviteId: "invite",
        matchId: "invite",
        actorUid: "host",
        rematches: { state: "ended", indices: [] },
      }),
    );
    t.after(() => {
      token.resolve();
      h.instance.detachFromMatchSession();
    });
    const getToken = t.mock.fn(async () => {
      await token.promise;
      return "fixture-token";
    });
    const services = h.services;
    services.surrenderMatchViaApi = (request, _provider, options) =>
      surrenderMatchViaApi(request, getToken, options);
    services.endRematchViaApi = (request, _provider, options) =>
      endRematchViaApi(request, getToken, options);
    await h.connect();
    assert.equal(
      command === "end"
        ? h.matchClient.sendEndMatchIndicator()
        : h.matchClient.surrender(),
      true,
    );
    await settle();
    assert.equal(getToken.mock.callCount(), 1);
    h.setResponse(next);
    required(h.channel()).emit(next.snapshot);
    token.resolve();
    await settle();
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(h.matchClient.getOpponentId(), "replacement");
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.deepEqual(h.events.errors, []);
  });
}

for (const staleRevision of [1, 3, 4]) {
  test(`queued surrender survives conflicting revision ${staleRevision} until the original guest is readmitted`, async (t) => {
    const ack = deferred(),
      fresh = deferred();
    const current = response(snapshot({ revision: 4 }));
    const h = harness({
      read: async (attempt) => {
        if (attempt === 1) return response(snapshot({ revision: 3 }));
        if (attempt === 2)
          return response(
            snapshot({ revision: staleRevision, guestId: "stale-guest" }),
          );
        if (attempt === 3) await fresh.promise;
        return current;
      },
      readMatch: (attempt) => (attempt >= 3 ? confirmed : match),
      submitMove: async ({ inviteId, matchId, playerId }) => {
        await ack.promise;
        return {
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "applied",
        };
      },
      surrender: async () => ({ ok: true }),
    });
    t.after(() => {
      fresh.resolve();
      ack.resolve();
      h.instance.detachFromMatchSession();
    });
    await h.connect();
    h.matchClient.sendMove(firstMove, confirmed.fen, "invite");
    assert.equal(h.matchClient.surrender(), true);
    await settle();
    required(h.channel()).emit(current.snapshot);
    h.instance.detachFromMatchSession();
    await h.connect();
    assert.equal(h.writes.counts().surrenders, 1);
    assert.equal(h.context(), null);
    fresh.resolve();
    ack.resolve();
    await settle();
    assert.equal(h.matchClient.getOpponentId(), "guest");
    assert.equal(h.events.surrenders.length, 1);
    const board = required(h.events.matches.at(-1)).options;
    board.onSnapshot({
      ...required(board.initialSnapshot),
      revision: 5,
      hostMatch: { ...confirmed, status: "surrendered" },
    });
    assert.equal(h.currentMatch()?.status, "surrendered");
    assert.deepEqual(h.events.errors, []);
  });
}

test("readmission backs off when successive bootstraps show an older guest than a queued surrender", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const ack = deferred();
  const current = response(snapshot({ revision: 4 }));
  let reads = 0;
  let moved = false;
  const h = harness({
    read: async () => {
      reads++;
      if (reads === 4) throw new GameBootstrapApiError("http-429", 429, 2_000);
      return reads === 1 || reads >= 5
        ? current
        : response(snapshot({ revision: 1, guestId: "old-guest" }));
    },
    readMatch: () => (moved ? confirmed : match),
    submitMove: async ({ inviteId, matchId, playerId }) => {
      await ack.promise;
      return {
        ok: true,
        inviteId,
        matchId,
        actorUid: playerId,
        outcome: "applied",
      };
    },
  });
  t.after(() => {
    ack.resolve();
    h.instance.detachFromMatchSession();
  });
  await h.connect();
  h.matchClient.sendMove(firstMove, confirmed.fen, "invite");
  assert.equal(h.matchClient.surrender(), true);
  h.instance.detachFromMatchSession();
  await h.connect();
  assert.equal(reads, 3);
  assert.equal(h.events.ui.at(-1), "retrying");
  h.wake();
  t.mock.timers.tick(999);
  await settle();
  assert.equal(reads, 3);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(reads, 4);
  assert.equal(h.context(), null);
  h.wake();
  t.mock.timers.tick(1_999);
  await settle();
  assert.equal(reads, 4);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(reads, 5);
  assert.equal(h.events.surrenders.length, 0);
  moved = true;
  ack.resolve();
  await settle();
  assert.equal(h.events.surrenders.length, 1);
  assert.equal(h.matchClient.getOpponentId(), "guest");
  assert.deepEqual(h.events.errors, []);
});

for (const sent of [false, true]) {
  test(`replacement metadata retires a ${sent ? "dispatched" : "queued"} surrender before the new board arrives`, async (t) => {
    const gate = deferred();
    const ack = deferred();
    const next = response(snapshot({ revision: 2, guestId: "another-guest" }));
    const h = harness({
      read: async (attempt) => {
        if (attempt === 1) return response();
        await gate.promise;
        return next;
      },
      submitMove: async ({ inviteId, matchId, playerId }) => {
        if (!sent) await ack.promise;
        return {
          ok: true,
          outcome: "applied",
          inviteId,
          matchId,
          actorUid: playerId,
        };
      },
      surrender: async () => {
        await ack.promise;
        return { ok: true };
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    h.matchClient.sendMove(firstMove, confirmed.fen, "invite");
    assert.equal(h.matchClient.surrender(), true);
    await settle();
    assert.equal(h.events.surrenders.length, Number(sent));
    required(h.channel()).emit(next.snapshot);
    await settle();
    assert.equal(h.context(), null);
    ack.resolve();
    await settle();
    assert.equal(h.events.surrenders.length, Number(sent));
    assert.equal(h.writes.counts().confirmedSurrenders, 0);
    gate.resolve();
    await settle();
    assert.equal(h.currentMatch()?.status, "active");
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.deepEqual(h.events.errors, []);
  });
}

for (const timing of ["during admission", "after admission", "after detach"]) {
  test(`a host surrender acknowledged ${timing} cannot finish a game with a replacement guest`, async () => {
    const ack = deferred();
    const read = deferred();
    const h = harness({
      readMatch: async (attempt) => {
        if (attempt === 1) return confirmed;
        if (timing === "during admission") await read.promise;
        return match;
      },
      surrender: async () => {
        await ack.promise;
        return { ok: true };
      },
    });
    await h.connect();
    assert.equal(h.matchClient.surrender(), true);
    await settle();
    assert.equal(h.events.surrenders.length, 1);
    h.instance.detachFromMatchSession();
    h.setResponse(
      response(snapshot({ revision: 4, guestId: "another-guest" })),
    );
    await h.connect();
    assert.equal(h.context() === null, timing === "during admission");
    if (timing === "after detach") h.instance.detachFromMatchSession();
    ack.resolve();
    await settle();
    read.resolve();
    await settle();
    assert.equal(h.writes.counts().surrenders, 0);
    assert.equal(h.writes.counts().confirmedSurrenders, 0);
    assert.equal(h.events.bootstrapReads.length, 2);
    if (timing === "after detach") await h.connect();
    assert.equal(h.currentMatch()?.status, "active");
    assert.equal(h.currentMatch()?.flatMovesString, "");
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.deepEqual(h.events.errors, []);
    h.instance.detachFromMatchSession();
  });
}

for (const same of [false, true]) {
  test(`a surrender acknowledged while unpaired is scoped to the original guest when ${same ? "that guest returns" : "a replacement joins"}`, async () => {
    const ack = deferred();
    const h = harness({
      readMatch: (attempt) => (attempt === 1 && !same ? confirmed : match),
      surrender: async () => {
        await ack.promise;
        return { ok: true };
      },
    });
    await h.connect();
    const initial = required(
      required(h.events.matches[0]).options.initialSnapshot,
    );
    assert.equal(h.matchClient.surrender(), true);
    await settle();
    h.instance.detachFromMatchSession();
    h.setResponse(response(snapshot({ guestId: null })));
    await h.connect();
    ack.resolve();
    await settle();
    const guestId = same ? "guest" : "another-guest";
    const paired = snapshot({ revision: 4, guestId });
    h.setResponse(response(paired));
    required(h.channel()).emit(paired);
    await settle();
    required(h.events.matches.at(-1)).options.onSnapshot({
      ...initial,
      revision: 4,
      guestPlayerId: guestId,
      hostMatch: match,
    });
    assert.equal(h.currentMatch()?.status, same ? "surrendered" : "active");
    assert.equal(h.currentMatch()?.flatMovesString, "");
    assert.equal(h.matchClient.canSendMove("invite"), !same);
    assert.equal(h.writes.counts().confirmedSurrenders, same ? 1 : 0);
    assert.deepEqual(h.events.errors, []);
    h.instance.detachFromMatchSession();
  });
}

for (const echo of [false, true]) {
  test(`bootstrap reconciliation retains an in-flight acknowledgment${echo ? " followed by a newer live update" : ""}`, async () => {
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
    const pending = deferred();
    /** @type {PromiseWithResolvers<Awaited<ReturnType<GameplayApi["submitMoveViaApi"]>>>} */
    const ack = deferred();
    const submissions = [];
    const h = harness({
      readMatch: (attempt) => (attempt === 1 ? match : pending.promise),
      submitMove: async (request) => {
        submissions.push(request);
        return ack.promise;
      },
    });
    await h.connect();
    h.matchClient.sendMove(firstMove, confirmed.fen, "invite");
    const delivery = required(h.events.deliveries[0]);
    assert.equal(delivery.hasPendingMoves, true);
    const revision = delivery.confirmationVersion;
    h.instance.connectToGame("login", "invite", false);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 2);
    ack.resolve({
      ok: true,
      inviteId: "invite",
      matchId: "invite",
      actorUid: "host",
      outcome: "applied",
    });
    await settle();
    assert.equal(delivery.confirmationVersion, revision + 1);
    if (echo) {
      const { options } = required(h.events.matches[0]);
      options.onSnapshot({
        ...required(options.initialSnapshot),
        hostMatch: confirmed,
        revision: 2,
      });
      assert.equal(h.matchClient.canSendMove("invite"), true);
    }
    pending.resolve(match);
    await settle();
    assert.deepEqual(h.events.errors, []);
    assert.equal(submissions.length, 1);
    assert.equal(delivery.hasPendingMoves, false);
    assert.equal(h.events.recoveredMatches.length, 2);
    assert.equal(required(h.currentMatch()).fen, confirmed.fen);
    assert.equal(required(h.currentMatch()).flatMovesString, firstMove);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    if (echo) assert.equal(h.board()?.progress?.revision, 2);
    h.instance.detachFromMatchSession();
  });
}

test("a stale reconnect keeps the second submission live when the first is acknowledged during the read", async (t) => {
  const reading = deferred();
  const first = deferred();
  const second = deferred();
  /** @type {AbortSignal[]} */
  const signals = [];
  const h = harness({
    async readMatch(attempt) {
      if (attempt === 2) await reading.promise;
      return match;
    },
    async submitMove({ inviteId, matchId, playerId }, _provider, options) {
      signals.push(required(options?.signal));
      await (signals.length === 1 ? first : second).promise;
      return {
        ok: true,
        inviteId,
        matchId,
        actorUid: playerId,
        outcome: "applied",
      };
    },
  });
  await h.connect();
  const delivery = required(h.events.deliveries[0]);
  t.after(() => {
    delivery.pause();
    h.instance.detachFromMatchSession();
  });
  h.matchClient.sendMove(firstMove, confirmed.fen, "invite");
  h.matchClient.sendMove(secondMove, advanced.fen, "invite");
  await h.connect();
  assert.equal(h.events.matchReads.length, 2);
  assert.equal(signals.length, 2);
  first.resolve();
  await settle();
  assert.equal(delivery.confirmedMoves, firstMove);
  reading.resolve();
  await settle();
  assert.equal(required(signals[1]).aborted, false);
  const { options } = required(h.events.matches.at(-1));
  options.onSnapshot({
    ...required(options.initialSnapshot),
    revision: 2,
    hostMatch: confirmed,
  });
  assert.equal(h.matchClient.canSendMove("invite"), true);
  assert.equal(required(h.currentMatch()).fen, advanced.fen);
  assert.equal(required(signals[1]).aborted, false);
  second.resolve();
  await settle();
  assert.equal(delivery.confirmedMoves, advanced.flatMovesString);
  assert.equal(delivery.hasPendingMoves, false);
  assert.equal(signals.length, 2);
  assert.deepEqual(h.events.errors, []);
});

test("a bootstrap cannot activate after replacing the auth object with the same login UID", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
  const pending = deferred();
  const h = harness({ readMatch: () => pending.promise });
  h.instance.connectToGame("login", "invite", false);
  await settle();
  h.sessionAuth.currentUser = { ...required(h.sessionAuth.currentUser) };
  required(pending.resolve)(match);
  await settle();
  assert.equal(h.context(), null);
  assert.deepEqual(h.events.recoveredMatches, []);
  assert.deepEqual(h.events.observed, []);
  assert.deepEqual(h.events.errors, []);
  h.instance.detachFromMatchSession();
});

test("a canceled bootstrap cannot resume a replacement attempt's suspended move delivery", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
  const first = deferred();
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
  const second = deferred();
  const h = harness({
    readMatch: (/** @type {number} */ attempt) =>
      attempt === 1 ? match : attempt === 2 ? first.promise : second.promise,
  });
  await h.connect();
  const delivery = required(h.events.deliveries[0]);
  const initialResumes = delivery.resumes;
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(delivery.suspensions, delivery.resumes + 1);
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(delivery.resumes - initialResumes, 1);
  required(first.resolve)(match);
  await settle();
  assert.equal(delivery.suspensions, delivery.resumes + 1);
  assert.equal(delivery.resumes - initialResumes, 1);
  required(second.resolve)(match);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(delivery.suspensions, delivery.resumes);
  assert.equal(delivery.resumes - initialResumes, 2);
  h.instance.detachFromMatchSession();
});

test("a reconnect triggered during hydration retains the replacement delivery suspension", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
  const pending = deferred();
  let reconnectOnHydration = false;
  const h = harness({
    readMatch: (/** @type {number} */ attempt) =>
      attempt < 3 ? match : pending.promise,
    onRecover: (connection) => {
      if (!reconnectOnHydration) return;
      reconnectOnHydration = false;
      connection.connectToGame("login", "invite", false);
    },
  });
  await h.connect();
  const delivery = required(h.events.deliveries[0]);
  const initialResumes = delivery.resumes;
  reconnectOnHydration = true;
  const previousUiCount = h.events.ui.length;
  const previousObserverCount = h.events.observed.length;
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.matchReads.length, 3);
  assert.equal(delivery.suspensions, delivery.resumes + 1);
  assert.equal(delivery.resumes - initialResumes, 1);
  assert.deepEqual(h.events.ui.slice(previousUiCount), ["recover"]);
  assert.equal(h.events.observed.length, previousObserverCount);
  required(pending.resolve)(match);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(delivery.suspensions, delivery.resumes);
  assert.equal(delivery.resumes - initialResumes, 2);
  assert.equal(h.events.observed.length, previousObserverCount + 1);
  h.instance.detachFromMatchSession();
});

test("newer accepted rematch metadata forces a fresh matching bootstrap before hydration", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-metadata").ReadInviteMetadataResponse>} */
  const pending = deferred();
  const next = response(
    snapshot({
      revision: 3,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    }),
  );
  const h = harness({
    read: (/** @type {number} */ attempt) =>
      attempt === 1 ? response() : attempt === 2 ? pending.promise : next,
  });
  await h.connect();
  h.instance.connectToGame("login", "invite", false);
  await settle();
  required(h.channel()).emit(next.snapshot);
  required(pending.resolve)(response());
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(required(h.context()).matchId, "invite1");
  assert.equal(h.events.recoveredMatches.length, 2);
  h.instance.detachFromMatchSession();
});

const transientBootstrapFailures = [
  new GameBootstrapApiError("http-503", 503),
  new GameBootstrapApiError("http-429", 429, 60_000),
  new SessionApiError("unavailable", "session refresh unavailable", 503),
  new SessionApiError(
    "unavailable",
    "session refresh rate limited",
    429,
    60_000,
  ),
  new SessionNetworkError(),
  new GameBootstrapApiError("timeout"),
  new TypeError("network unavailable"),
];
for (const failure of transientBootstrapFailures) {
  for (const afterEnsure of [false, true]) {
    const stage = afterEnsure
      ? "after participant creation"
      : "on the initial read";
    test(`rematch retries once for ${failure.message} ${stage} and keeps the pending load`, async () => {
      const approved = snapshot({
        revision: 2,
        hostRematches: { state: "open", indices: [1] },
        guestRematches: { state: "open", indices: [1] },
      });
      const retry = deferred();
      const failedRead = afterEnsure ? 3 : 2;
      const h = harness({
        readMatch: (attempt) => (afterEnsure && attempt === 2 ? null : match),
        read: async (attempt) => {
          if (attempt === 1) return response();
          if (attempt < failedRead) return response(approved);
          if (attempt === failedRead) throw failure;
          await retry.promise;
          return response(approved);
        },
      });
      await h.connect();
      const channel = required(h.channel());
      channel.emit(approved);
      await settle();
      assert.equal(loggedError(h.events.errors[0]), failure);
      assert.equal(h.context()?.matchId, "invite");
      assert.equal(channel.stops, 0);
      assert.deepEqual(channel.scheduledRefreshes, [
        "retryAfterMs" in failure ? (failure.retryAfterMs ?? 0) : 0,
      ]);
      assert.equal(h.events.ensuredMatches.length, afterEnsure ? 1 : 0);
      assert.equal(channel.dependencies.needsHttpRefresh?.(), true);

      if (channel.retryDelayMs) {
        channel.emit(approved, response(approved).viewer);
        await settle();
        assert.equal(h.events.bootstrapReads.length, failedRead);
        channel.retryDelayMs = 0;
      }
      channel.emit(approved, response(approved).viewer);
      await settle();
      channel.emit({ ...approved, revision: 3 });
      await settle();
      assert.equal(h.events.bootstrapReads.length, failedRead + 1);
      assert.equal(h.events.metadata.length, 1);
      retry.resolve();
      await settle();
      assert.equal(h.context()?.matchId, "invite1");
      assert.equal(channel.stops, 1);
      assert.equal(h.events.ensuredMatches.length, afterEnsure ? 1 : 0);
      assert.equal(h.events.errors.length, 1);
      h.instance.detachFromMatchSession();
    });
  }
}

for (const failure of [
  new SessionNetworkError(),
  new SessionApiError("unavailable", "session refresh failed", 503),
  new SessionApiError("unavailable", "session rate limited", 429, 60_000),
]) {
  test(`both rematch and metadata reads recover after ${failure.message}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { metadataChannel, emit, wake } = createMetadataFeed();
    const approved = snapshot({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    });
    const h = harness({
      metadataChannel,
      read(attempt) {
        if (attempt === 1) return response();
        if (attempt <= 3) throw failure;
        return response(approved);
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    emit(approved);
    await settle();
    for (const count of [2, 3]) {
      if (failure.retryAfterMs) wake();
      t.mock.timers.tick(
        (failure.retryAfterMs ?? INVITE_METADATA_REFRESH_MS) - 1,
      );
      await settle();
      assert.equal(h.events.reads.length, count);
      assert.equal(h.context()?.matchId, "invite");
      t.mock.timers.tick(1);
      await settle();
    }
    assert.equal(h.context()?.matchId, "invite1");
  });
}

test("ending a rematch during Retry-After updates the host and retires the retry", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { metadataChannel, emit, wake } = createMetadataFeed();
  const ended = snapshot({
    revision: 3,
    hostRematches: { state: "ended", indices: [1] },
  });
  const h = harness({
    metadataChannel,
    read(attempt) {
      if (attempt === 1) return response();
      if (attempt === 2)
        throw new GameBootstrapApiError("http-429", 429, 60_000);
      return response(ended);
    },
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  const original = h.context();
  emit(
    snapshot({ revision: 2, hostRematches: { state: "open", indices: [1] } }),
  );
  await settle();
  wake();
  await settle();
  assert.equal(h.events.reads.length, 2);
  emit(ended);
  await settle();
  assert.ok(h.events.ui.includes("ended"));
  t.mock.timers.tick(60_000);
  await settle();
  wake();
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.deepEqual(h.context(), original);
});

function createMetadataFeed() {
  /** @type {{ wake?: () => void; emit?: (value: Metadata) => void }} */
  const controls = {};
  return {
    emit: (/** @type {Metadata} */ value) => required(controls.emit)(value),
    wake: () => required(controls.wake)(),
    metadataChannel: class extends ActualInviteMetadataChannel {
      /** @param {MetadataChannelOptions} options */
      constructor(options) {
        super({
          ...options,
          now: Date.now,
          feed(listener) {
            listener.onAttach();
            controls.emit = (value) => listener.onMessage(value, () => true);
            return () => {};
          },
          addWakeListener(listener) {
            controls.wake = listener;
            return () => {};
          },
        });
      }
    },
  };
}

for (const outcome of ["joining", "watching", "ending a pending rematch"]) {
  test(`${outcome} recovers after Retry-After even when a new snapshot arrives`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const ending = outcome === "ending a pending rematch";
    const initial = ending
      ? response(snapshot({ hostRematches: { state: "open", indices: [1] } }))
      : response(snapshot({ guestId: null }), {
          role: "watch",
          actorUid: null,
        });
    const updated = ending
      ? response(
          snapshot({
            revision: 3,
            hostRematches: { state: "ended", indices: [1] },
          }),
        )
      : response(
          snapshot({ revision: 3 }),
          outcome === "joining"
            ? { role: "guest", actorUid: "guest" }
            : initial.viewer,
        );
    const join = deferred();
    const failedRead = ending ? 2 : 3;
    const failure = new GameBootstrapApiError("http-429", 429, 60_000);
    const { metadataChannel, emit, wake } = createMetadataFeed();
    const h = harness({
      initial,
      metadataChannel,
      read(attempt) {
        if (attempt === failedRead) throw failure;
        return attempt < failedRead ? initial : updated;
      },
      async join() {
        await join.promise;
        return {};
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    if (!ending) {
      h.instance.connectToGame("login", "invite", true);
      await settle();
      assert.ok(h.events.ui.includes("join-request"));
    }
    emit({ ...updated.snapshot, revision: 2 });
    await settle();
    join.resolve();
    await settle();
    assert.equal(loggedError(h.events.errors[0]), failure);
    assert.ok(h.events.ui.includes("retrying"));
    emit(updated.snapshot);
    if (outcome !== "watching") wake();
    t.mock.timers.tick(59_999);
    await settle();
    assert.equal(h.events.reads.length, failedRead);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(h.events.bootstrapReads.length, failedRead + 1);
    assert.equal(
      h.events.bootstrapReads.at(-1)?.selection,
      ending ? "approved" : "current",
    );
    assert.equal(h.context()?.matchId, "invite");
    assert.equal(h.context()?.role, updated.viewer.role);
    assert.equal(h.events.ui.includes("watch"), outcome === "watching");
    assert.equal(
      h.events.ui.filter((value) => value === "join-request").length,
      ending ? 0 : 1,
    );
    assert.equal(h.events.errors.length, 1);
  });
}

for (const failure of [
  "missing invite",
  "participant creation failed",
  "missing participant",
]) {
  test(`an automatic admission retry reports a terminal failure on ${failure}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const paired = response(snapshot({ revision: 2 }), {
      role: "guest",
      actorUid: "guest",
    });
    const { metadataChannel, emit, wake } = createMetadataFeed();
    const h = harness({
      initial,
      metadataChannel,
      read(attempt) {
        if (attempt === 1) return initial;
        if (attempt === 2)
          throw new GameBootstrapApiError("http-429", 429, 60_000);
        if (attempt === 4 && failure === "missing invite")
          throw new GameBootstrapApiError("http-404", 404);
        return paired;
      },
      readMatch: () => null,
      ensureMatch() {
        if (failure === "participant creation failed")
          throw new Error("unavailable");
        return { match };
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    emit(paired.snapshot);
    await settle();
    assert.equal(h.events.ui.at(-1), "retrying");
    t.mock.timers.tick(60_000);
    await settle();
    const missing = failure === "missing invite";
    assert.equal(h.events.ensuredMatches.length, missing ? 0 : 1);
    assert.equal(h.events.ui.at(-1), missing ? "not-found" : "load-failed");
    const reads = h.events.reads.length;
    wake();
    await settle();
    t.mock.timers.tick(30_000);
    await settle();
    assert.equal(h.events.reads.length, reads);
    assert.equal(h.events.ensuredMatches.length, missing ? 0 : 1);
    assert.equal(h.context(), null);
  });
}

for (const [stage, reads] of Object.entries({
  "initial read": 2,
  "join request": 2,
  "follow-up read": 3,
  "paired metadata refresh": 4,
})) {
  test(`session revocation during the first manual join settles the ${stage}`, async (t) => {
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const revoke = () => {
      h.sessionAuth.emit(null, "session-revoked");
      throw new SessionApiError("session-revoked", "session ended", 401);
    };
    const h = harness({
      initial,
      read(attempt) {
        if (attempt === 2 && stage === "initial read") revoke();
        if (attempt === 3 && stage === "follow-up read") revoke();
        if (attempt === 3 && stage === "paired metadata refresh")
          required(h.channel()).emit(snapshot({ revision: 2 }));
        if (attempt === 4) revoke();
        return initial;
      },
      join() {
        if (stage === "join request") revoke();
        return {};
      },
    });
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(h.events.ui.at(-1), "load-failed");
    assert.equal(h.context(), null);
    assert.equal(h.counters.get("connectionObservers") ?? 0, 0);
    assert.equal(h.events.bootstrapReads.length, reads);
    assert.equal(
      h.events.ui.filter((event) => event === "load-failed").length,
      1,
    );
  });
}

for (const [stage, { reads, outcome }] of Object.entries({
  "initial read": { reads: 2, outcome: "open" },
  "join request": { reads: 2, outcome: "guest" },
  "follow-up read": { reads: 3, outcome: "watch" },
})) {
  test(`a same-UID session replacement rechecks a manual join during the ${stage}`, async (t) => {
    const open = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const updated =
      outcome === "open"
        ? open
        : response(
            snapshot({ revision: 2 }),
            outcome === "guest"
              ? { role: "guest", actorUid: "guest" }
              : open.viewer,
          );
    const pending = deferred();
    const h = harness({
      initial: open,
      async read(attempt) {
        if (attempt > reads) return updated;
        if (attempt === reads && stage !== "join request")
          await pending.promise;
        return open;
      },
      async join() {
        if (stage === "join request") await pending.promise;
        return { joined: false, guestId: null, matchId: null };
      },
    });
    t.after(() => pending.resolve());
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    await h.connect(true);
    const stale = required(h.events.bootstrapReads[reads - 1]);
    h.sessionAuth.emit(h.sessionAuth.currentUser);
    await settle();
    assert.equal(stale.signal?.aborted, false);
    assert.equal(h.events.bootstrapReads.length, reads);

    h.authChange({ uid: "login", generation: "replacement" });
    await settle();
    assert.equal(stale.signal?.aborted, true);
    assert.equal(h.events.bootstrapReads.length, reads + 1);
    assert.equal(h.context()?.role, updated.viewer.role);
    assert.equal(
      h.events.ui.filter((event) => event === "join-button").length,
      outcome === "open" ? 2 : 1,
    );
    assert.equal(h.events.ui.includes("watch"), outcome === "watch");
    const current = h.context();
    pending.resolve();
    await settle();
    assert.deepEqual(h.context(), current);
    assert.equal(h.events.bootstrapReads.length, reads + 1);
    assert.equal(
      h.events.ui.filter((event) => event === "join-request").length,
      stage === "initial read" ? 0 : 1,
    );
    assert.deepEqual(h.events.ensuredMatches, []);
    assert.deepEqual(h.events.errors, []);
  });
}

test("a same-UID session replacement respects Retry-After during a manual join", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const open = response(snapshot({ guestId: null }), {
    role: "watch",
    actorUid: null,
  });
  const { metadataChannel, wake } = createMetadataFeed();
  const pending = deferred();
  const failure = new InviteMetadataApiError("http-429", 429, 60_000);
  const h = harness({
    initial: open,
    metadataChannel,
    async read(attempt) {
      if (attempt === 2) await pending.promise;
      if (attempt === 3) throw failure;
      return open;
    },
  });
  t.after(() => pending.resolve());
  t.after(h.instance.subscribeToAuthChanges(() => {}));
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  await h.connect(true);
  wake();
  await settle();
  assert.equal(loggedError(h.events.errors[0]), failure);
  h.authChange({ uid: "login", generation: "replacement" });
  pending.resolve();
  t.mock.timers.tick(59_999);
  await settle();
  assert.equal(h.events.reads.length, 3);
  assert.equal(h.events.bootstrapReads[1]?.signal?.aborted, true);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(
    h.events.ui.filter((event) => event === "join-button").length,
    2,
  );
  assert.ok(!h.events.ui.includes("join-request"));
});

for (const outcome of ["revocation", "paired snapshot"]) {
  test(`manual join recovery ignores a ${outcome} from the previous session's metadata read`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const open = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const { metadataChannel, wake } = createMetadataFeed();
    const admission = deferred();
    const refresh = deferred();
    const limit = new GameBootstrapApiError("http-429", 429, 60_000);
    const h = harness({
      initial: open,
      metadataChannel,
      async read(attempt) {
        if (attempt === 2) await admission.promise;
        if (attempt === 3) {
          await refresh.promise;
          if (outcome === "revocation")
            throw new SessionApiError("session-revoked", "session ended", 401);
          return response(snapshot({ revision: 2 }), {
            role: "guest",
            actorUid: "guest",
          });
        }
        if (attempt === 4) throw limit;
        return open;
      },
    });
    t.after(() => admission.resolve());
    t.after(() => refresh.resolve());
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    await h.connect(true);
    wake();
    await settle();
    assert.equal(h.events.reads.length, 3);
    h.authChange({ uid: "login", generation: "replacement" });
    await settle();
    assert.equal(loggedError(h.events.errors[0]), limit);
    assert.equal(h.events.ui.at(-1), "retrying");

    t.mock.timers.tick(59_999);
    admission.resolve();
    refresh.resolve();
    await settle();
    assert.equal(h.context()?.role, "watch");
    assert.equal(h.events.ui.at(-1), "retrying");
    assert.equal(h.events.reads.length, 4);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 4);
    assert.equal(
      h.events.ui.filter((event) => event === "join-button").length,
      2,
    );
    assert.ok(!h.events.ui.includes("join-request"));
    assert.equal(h.events.errors.length, 1);
  });
}

test("a replacement login reopens an interrupted invite without repeating the manual join", async (t) => {
  const initial = response(snapshot({ guestId: null }), {
    role: "watch",
    actorUid: null,
  });
  const route = {
    mode: /** @type {const} */ ("invite"),
    path: "invite",
    inviteId: "invite",
    eventId: null,
    snapshotId: null,
    autojoin: false,
  };
  const join = deferred();
  const h = harness({
    initial,
    join: async () => {
      await join.promise;
      return { joined: false, guestId: null, matchId: null };
    },
    navigation: {
      getCurrentRouteState: () => route,
      readInviteRoleViaApi: async () => assert.fail("unexpected role request"),
      transition: async (target, options) => {
        assert.deepEqual(target, route);
        assert.equal(options?.skipAutojoin, true);
        h.instance.detachFromMatchSession();
        h.instance.signInIfNeededAndConnectToGame(route.inviteId, false);
      },
    },
  });
  t.after(h.instance.subscribeToAuthChanges(() => {}));
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  h.instance.connectToGame("login", route.inviteId, true);
  await settle();
  assert.equal(h.events.ui.at(-1), "join-request");
  h.authChange(null);
  await settle();
  assert.equal(h.events.ui.at(-1), "load-failed");
  h.authChange({ uid: "replacement" });
  await settle();
  join.resolve();
  await settle();
  assert.equal(h.context()?.loginUid, "replacement");
  assert.equal(h.context()?.canWrite, false);
  assert.equal(
    h.events.ui.filter((value) => value === "join-request").length,
    1,
  );
});

const terminalSessionFailures = [
  new SessionApiError("session-revoked", "session ended", 401),
  new SessionApiError("unavailable", "invalid session response"),
  new SessionApiError("unavailable", "session not found", 404),
];
for (const { stage, failure } of [
  ...[
    new InviteMetadataApiError("http-409", 409),
    new InviteMetadataApiError("http-403", 403),
    new InviteMetadataApiError("invalid-response"),
    ...terminalSessionFailures,
  ].map((failure) => ({ stage: "metadata", failure })),
  ...[
    new GameBootstrapApiError("http-403", 403),
    ...terminalSessionFailures,
  ].map((failure) => ({ stage: "bootstrap", failure })),
]) {
  test(`a rate-limited join stops on ${failure.message} during ${stage}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const { metadataChannel, wake } = createMetadataFeed();
    const failedRead = stage === "metadata" ? 3 : 4;
    const h = harness({
      initial,
      metadataChannel,
      read(attempt) {
        if (attempt === 2)
          throw new GameBootstrapApiError("http-429", 429, 60_000);
        if (attempt === failedRead) {
          if (failure.code === "session-revoked") h.authChange(null);
          throw failure;
        }
        return initial;
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    await h.connect();
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(h.events.ui.at(-1), "retrying");
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(h.events.ui.at(-1), "load-failed");
    assert.equal(h.context(), null);
    assert.equal(h.counters.get("connectionObservers") ?? 0, 0);
    t.mock.timers.tick(30_000);
    await settle();
    wake();
    await settle();
    assert.equal(h.events.reads.length, failedRead);
    assert.equal(h.events.ui.at(-1), "load-failed");
    assert.equal(
      h.events.ui.filter((event) => event === "load-failed").length,
      1,
    );
    assert.ok(!h.events.ui.includes("join-request"));
  });
}

for (const transition of ["logout", "account switch", "navigation"]) {
  test(`${transition} cancels a pending join retry without showing a load error`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const h = harness({
      initial,
      metadataChannel: createMetadataFeed().metadataChannel,
      read(attempt) {
        if (attempt === 1) return initial;
        throw new GameBootstrapApiError("http-429", 429, 60_000);
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    await h.connect();
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(h.events.ui.at(-1), "retrying");
    if (transition === "navigation") h.instance.detachFromMatchSession();
    if (transition === "logout")
      Object.assign(h.sessionAuth, { isStoppedForLogout: true });
    h.authChange(transition === "account switch" ? { uid: "other" } : null);
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(h.events.reads.length, 2);
    assert.ok(!h.events.ui.includes("load-failed"));
  });
}

for (const transition of ["stay", "leave", "rematch"]) {
  test(`metadata respects a pending board recovery cooldown on ${transition}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
    const h = harness({
      surrender() {
        throw new Error("unavailable");
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    assert.equal(h.matchClient.surrender(), true);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.equal(h.currentMatch()?.status, "active");
    const context = h.context();
    const channel = required(h.channel());
    assert.equal(h.matchClient.surrender(), true);
    await settle();
    channel.emit(snapshot({ revision: 2 }));
    await settle();
    assert.deepEqual(h.context(), context);
    assert.equal(h.events.bootstrapReads.length, 2);
    if (transition === "leave") h.instance.detachFromMatchSession();
    if (transition === "rematch") {
      const series = { state: /** @type {const} */ ("open"), indices: [1] };
      const paired = snapshot({
        revision: 3,
        hostRematches: series,
        guestRematches: series,
      });
      h.setResponse(response(paired));
      channel.emit(paired);
      await settle();
      assert.equal(h.matchClient.getActiveMatchId(), "invite1");
    }
    t.mock.timers.tick(2999);
    await settle();
    assert.equal(
      h.events.bootstrapReads.length,
      transition === "rematch" ? 3 : 2,
    );
    t.mock.timers.tick(1);
    await settle();
    assert.equal(
      h.events.bootstrapReads.length,
      transition === "leave" ? 2 : 3,
    );
    if (transition === "stay") assert.equal(h.currentMatch()?.status, "active");
  });
}

test("a timer finish replaces a rejected move after login changes during the reconnect cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const finished = {
    ...advanced,
    timer: /** @type {const} */ ({ state: "finished" }),
  };
  let submissions = 0;
  const h = harness({
    submitMove: async ({ inviteId, matchId, playerId }) => {
      if (++submissions > 1) throw new Error("match-move-finished");
      return {
        ok: true,
        inviteId,
        matchId,
        actorUid: playerId,
        outcome: "superseded",
        fen: advanced.fen,
        flatMovesString: advanced.flatMovesString,
      };
    },
    readMatch: (attempt) =>
      [match, advanced, finished][attempt - 1] ?? finished,
  });
  t.after(h.instance.subscribeToAuthChanges(() => {}));
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  h.matchClient.sendMove(firstMove, confirmed.fen, "invite");
  await settle();
  assert.deepEqual(h.currentMatch(), advanced);
  const nextMove = "l8,5;l7,4";
  const optimistic = whiteOpening([firstMove, secondMove, nextMove]);
  h.matchClient.sendMove(nextMove, optimistic.fen, "invite");
  await settle();
  assert.equal(h.currentMatch()?.fen, optimistic.fen);
  h.authChange({ uid: "login", generation: "replacement" });
  h.instance.onVerifiedProfileApplied("login", canonicalProfile());
  t.mock.timers.tick(3_000);
  await settle();
  assert.deepEqual(h.currentMatch(), finished);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(submissions, 2);
});

for (const stage of [
  "cooldown",
  "profile refresh",
  "sign-in",
  "bootstrap",
  "bootstrap with a rejected resignation",
]) {
  test(`a superseded move recovers without input after a same-UID login change during ${stage}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const pending = deferred();
    const reading = stage.startsWith("bootstrap");
    const h = harness({
      submitMove: async ({ inviteId, matchId, playerId }) => ({
        ok: true,
        inviteId,
        matchId,
        actorUid: playerId,
        outcome: "superseded",
        fen: advanced.fen,
        flatMovesString: advanced.flatMovesString,
      }),
      surrender() {
        throw new Error("unavailable");
      },
      read: async (attempt) => {
        if (reading && attempt === 2) await pending.promise;
        return response();
      },
      readMatch: (attempt) => (attempt === 1 ? match : advanced),
    });
    t.after(() => pending.resolve());
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    if (stage === "sign-in")
      t.mock.method(h.authClient, "signIn", async () => {
        await pending.promise;
        return "login";
      });
    const delayed = stage === "cooldown" || stage === "profile refresh";
    if (delayed) required(h.live()).round().nextRecoveryAt = Date.now() + 3_000;
    h.matchClient.sendMove(firstMove, confirmed.fen, "invite");
    await settle();
    assert.equal(h.currentMatch()?.fen, confirmed.fen);
    assert.equal(h.events.bootstrapReads.length, reading ? 2 : 1);
    const rejected = stage === "bootstrap with a rejected resignation";
    if (rejected) {
      assert.equal(h.matchClient.surrender(), true);
      await settle();
      assert.equal(h.currentMatch()?.status, "surrendered");
    }
    h.authChange({ uid: "login", generation: "replacement" });
    if (stage === "profile refresh")
      h.instance.onVerifiedProfileApplied("login", canonicalProfile());
    if (reading)
      assert.equal(required(h.events.bootstrapReads[1]).signal?.aborted, true);
    if (delayed) {
      t.mock.timers.tick(2_999);
      await settle();
      assert.equal(h.events.bootstrapReads.length, 1);
      t.mock.timers.tick(1);
    }
    pending.resolve();
    await settle();
    assert.equal(h.events.surrenders.length, rejected ? 1 : 0);
    assert.deepEqual(h.currentMatch(), advanced);
    assert.deepEqual(h.events.recoveredMatches, [match, advanced]);
    assert.equal(h.events.bootstrapReads.length, reading ? 3 : 2);
    assert.equal(h.matchClient.canSendMove("invite"), true);
  });
}

for (const stage of ["submission", "cooldown", "sign-in", "bootstrap"]) {
  test(`a rejected resignation alone recovers after a same-UID login change during ${stage}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const pending = deferred();
    const h = harness({
      async surrender() {
        if (stage === "submission") await pending.promise;
        throw new Error("unavailable");
      },
      async read(attempt) {
        if (stage === "bootstrap" && attempt === 2) await pending.promise;
        return response();
      },
    });
    t.after(() => pending.resolve());
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    if (stage === "cooldown")
      required(h.live()).round().nextRecoveryAt = Date.now() + 3_000;
    if (stage === "sign-in")
      t.mock
        .method(h.authClient, "signIn")
        .mock.mockImplementationOnce(async () => {
          await pending.promise;
          return "login";
        });

    assert.equal(h.matchClient.surrender(), true);
    const failure = assert.rejects(
      h.matchClient.finishMatch(),
      stage === "submission" ? /authentication-changed/ : /unavailable/,
    );
    await settle();
    assert.equal(h.events.surrenders.length, 1);
    assert.equal(h.currentMatch()?.status, "surrendered");
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(h.events.bootstrapReads.length, stage === "bootstrap" ? 2 : 1);
    h.authChange({ uid: "login", generation: "replacement" });
    if (stage === "submission") pending.resolve();
    await failure;
    if (stage === "bootstrap")
      assert.equal(required(h.events.bootstrapReads[1]).signal?.aborted, true);
    if (stage === "cooldown") {
      t.mock.timers.tick(2_999);
      await settle();
      assert.equal(h.events.bootstrapReads.length, 1);
      t.mock.timers.tick(1);
    }
    await settle();
    assert.equal(h.currentMatch()?.status, "active");
    pending.resolve();
    await settle();
    required(h.channel()).emit(snapshot({ revision: 2 }));
    await settle();
    assert.equal(h.events.surrenders.length, 1);
    assert.equal(h.events.bootstrapReads.length, stage === "bootstrap" ? 3 : 2);
    assert.deepEqual(h.events.recoveredMatches, [match, match]);
    assert.equal(h.matchClient.canSendMove("invite"), true);
  });
}

for (const stage of ["cooldown", "sign-in"]) {
  test(`a rejected resignation recovers after session replacement during the previous recovery's ${stage}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const h = harness({
      readMatch: (attempt) => (attempt === 1 ? match : advanced),
      surrender() {
        throw new Error("unavailable");
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const previous = deferred();
    const current = deferred();
    const signIn = t.mock.method(h.authClient, "signIn", async () => {
      await current.promise;
      return "login";
    });
    if (stage === "sign-in")
      signIn.mock.mockImplementationOnce(async () => {
        await previous.promise;
        return "login";
      });
    const live = required(h.live());
    live.round().nextRecoveryAt = Date.now() + 3_000;
    required(h.events.deliveries[0]).reconcile(advanced);
    if (stage === "sign-in") t.mock.timers.tick(3_000);
    h.authChange({ uid: "login", generation: "replacement" });
    assert.equal(h.matchClient.surrender(), true);
    await settle();
    previous.resolve();
    t.mock.timers.tick(3_000);
    await settle();
    required(h.channel()).emit(snapshot({ revision: 2 }));
    await settle();
    assert.equal(h.events.bootstrapReads.length, 1);
    assert.equal(signIn.mock.callCount(), stage === "sign-in" ? 2 : 1);
    current.resolve();
    await settle();
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.deepEqual(h.currentMatch(), advanced);
    assert.equal(h.matchClient.canSendMove("invite"), true);
  });
}

test("a replacement login can recover a rejected resignation during the previous bootstrap read", async (t) => {
  const pending = deferred();
  const h = harness({
    read: async (attempt) => {
      if (attempt === 2) await pending.promise;
      return response();
    },
    readMatch: (attempt) => (attempt === 1 ? match : advanced),
    surrender() {
      throw new Error("unavailable");
    },
  });
  t.after(() => h.instance.detachFromMatchSession());
  t.after(h.instance.subscribeToAuthChanges(() => {}));
  t.after(() => pending.resolve());
  await h.connect();
  required(h.events.deliveries[0]).reconcile(advanced);
  await settle();
  const stale = required(h.events.bootstrapReads[1]);
  h.authChange({ uid: "login", generation: "replacement" });
  assert.equal(h.matchClient.surrender(), true);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(stale.signal?.aborted, true);
  assert.deepEqual(h.currentMatch(), advanced);
  const current = h.context();
  pending.resolve();
  await settle();
  assert.deepEqual(h.context(), current);
  assert.equal(h.matchClient.canSendMove("invite"), true);
});

test("a failed resignation during metadata backoff recovers without a socket update", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { metadataChannel, emit, wake } = createMetadataFeed();
  const h = harness({
    metadataChannel,
    read(attempt) {
      if (attempt === 2) throw new TypeError("offline");
      return response();
    },
    surrender() {
      throw new Error("unavailable");
    },
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  emit(snapshot());
  wake();
  await settle();
  assert.equal(h.matchClient.surrender(), true);
  await settle();
  assert.equal(h.currentMatch()?.status, "surrendered");
  t.mock.timers.tick(4_999);
  await settle();
  assert.equal(h.events.reads.length, 2);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.currentMatch()?.status, "active");
});

test("a confirmed missing invite stops polling and rejects flush until explicit readmission", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  /** @type {string[]} */
  const submitted = [];
  const h = harness({
    read(attempt) {
      if (attempt === 3) throw new GameBootstrapApiError("http-404", 404);
      return response();
    },
    readMatch: (attempt) =>
      attempt === 2 ? match : attempt === 3 ? null : confirmed,
    async submitMove(request, _provider, options) {
      submitted.push(moveBatchHistory(request));
      if (submitted.length === 1) {
        await new Promise((_, reject) =>
          required(options?.signal).addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          ),
        );
      }
      return {
        ok: true,
        inviteId: "invite",
        matchId: "invite",
        actorUid: "host",
        outcome: "applied",
      };
    },
  });
  await h.connect();
  const delivery = required(h.events.deliveries[0]);
  t.after(() => delivery.pause());
  const key = moveDeliveryStorageKey(delivery.scope);
  h.matchClient.sendMove(secondMove, advanced.fen, "invite");
  const stored = required(h.records.get(key));
  let outcome = "pending";
  void delivery.flush().then(
    () => {
      outcome = "delivered";
    },
    (error) => {
      outcome = error.message;
    },
  );
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(outcome, "pending");
  t.mock.timers.tick(15_000);
  await settle();
  assert.equal(h.context(), null);
  assert.equal(h.events.ui.at(-1), "not-found");
  assert.equal(outcome, "invite-not-found");
  await assert.rejects(delivery.flush(), /invite-not-found/);
  h.wake();
  await settle();
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(h.events.matchReads.length, 3);
  assert.deepEqual(submitted, [advanced.flatMovesString]);
  assert.equal(h.records.get(key), stored);
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.deepEqual(submitted, [
    advanced.flatMovesString,
    advanced.flatMovesString,
  ]);
  assert.equal(h.currentMatch()?.fen, advanced.fen);
  assert.equal(h.records.has(key), false);
  h.instance.detachFromMatchSession();
});

test("reconnect ensures a participant match only after a successful missing Worker snapshot", async () => {
  const h = harness({
    readMatch: (/** @type {number} */ attempt) =>
      attempt === 1 ? match : attempt === 2 ? null : confirmed,
    ensureMatch: async () => ({ ok: true, match: confirmed }),
  });
  await h.connect();
  const previousContext = h.context();
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(h.events.matchReads.length, 3);
  assert.equal(h.events.ensuredMatches.length, 1);
  assert.equal(required(h.events.ensuredMatches[0]).inviteId, "invite");
  assert.equal(required(h.events.ensuredMatches[0]).matchId, "invite");
  assert.notEqual(h.context()?.contextId, previousContext?.contextId);
  assert.equal(required(h.context()).actorUid, "host");
  assert.deepEqual(h.currentMatch(), confirmed);
  assert.equal(h.events.ui.filter((value) => value === "recover").length, 2);
  h.instance.detachFromMatchSession();
});

for (const conflict of ["snapshot-behind", "baseline-conflict"]) {
  const invalid =
    conflict === "snapshot-behind"
      ? match
      : { ...confirmed, fen: alternative.fen };

  test(`a rejected resignation recovers the active board after an overlapping ${conflict}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { metadataChannel, emit } = createMetadataFeed();
    const reconnect = deferred();
    const h = harness({
      metadataChannel,
      async read(attempt) {
        if (attempt === 2) await reconnect.promise;
        return response();
      },
      readMatch: (attempt) => (attempt === 2 ? invalid : confirmed),
      surrender() {
        throw new Error("unavailable");
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    emit(snapshot());
    h.instance.connectToGame("login", "invite", false);
    await settle();
    assert.equal(h.matchClient.surrender(), true);
    await settle();
    assert.equal(h.currentMatch()?.status, "surrendered");
    reconnect.resolve();
    await settle();
    assert.equal(
      loggedError(h.events.errors.at(-1)).message,
      `move-delivery-${conflict}`,
    );
    t.mock.timers.tick(4_999);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 2);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 3);
    assert.deepEqual(h.currentMatch(), confirmed);
    assert.equal(h.matchClient.canSendMove("invite"), true);
    assert.equal(h.events.surrenders.length, 1);
  });

  test(`a reconnect with a ${conflict} keeps the board and prevents writes until a matching read`, async (t) => {
    /** @type {string[]} */
    const submitted = [];
    const h = harness({
      readMatch: (attempt) => (attempt === 2 ? invalid : confirmed),
      submitMove: async (request) => {
        submitted.push(moveBatchHistory(request));
        return {
          ok: true,
          inviteId: "invite",
          matchId: "invite",
          actorUid: "host",
          outcome: "applied",
        };
      },
    });
    await h.connect();
    const delivery = required(h.events.deliveries[0]);
    t.after(() => delivery.pause());
    const previous = h.context();
    const channel = required(h.channel());
    h.instance.connectToGame("login", "invite", false);
    await settle();
    const reason = `move-delivery-${conflict}`;
    assert.deepEqual(
      h.events.errors.map((entry) => loggedError(entry).message),
      [reason, reason],
    );
    assert.deepEqual(h.context(), previous);
    assert.deepEqual(h.currentMatch(), confirmed);
    assert.equal(channel.stops, 0);
    assert.deepEqual(channel.scheduledRefreshes, []);
    assert.equal(h.events.recoveredMatches.length, 1);
    h.matchClient.sendMove(secondMove, advanced.fen, "invite");
    await settle();
    assert.deepEqual(submitted, []);
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.equal(h.events.errors.length, 2);
    assert.deepEqual(h.currentMatch(), confirmed);
    h.instance.connectToGame("login", "invite", false);
    await settle();
    assert.equal(h.events.recoveredMatches.length, 2);
    h.matchClient.sendMove(secondMove, advanced.fen, "invite");
    await settle();
    assert.deepEqual(submitted, [advanced.flatMovesString]);
    h.instance.detachFromMatchSession();
  });
}

/**
 * @param {import("node:test").TestContext} t
 * @param {Error} failure
 * @param {MetadataResponse | Promise<MetadataResponse>} [next]
 */
async function failedMoveRecovery(t, failure, next = response()) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const { metadataChannel, emit } = createMetadataFeed();
  const h = harness({
    metadataChannel,
    read(attempt) {
      if (attempt === 1) return response();
      if (attempt === 2) throw failure;
      return next;
    },
    readMatch: (attempt, { matchId }) =>
      attempt === 1 || matchId !== "invite" ? match : alternative,
    async submitMove() {
      throw new GameplayApiError("failed-precondition", "move-chain-conflict");
    },
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  h.matchClient.sendMove(firstMove, confirmed.fen, "invite");
  await settle();
  assert.equal(
    loggedError(h.events.errors[0]).message,
    "move-delivery-conflict",
  );
  assert.equal(loggedError(h.events.errors[1]), failure);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  return { ...h, emit };
}

test("a delayed move conflict retry leaves a newer rematch bootstrap in progress", async (t) => {
  /** @type {PromiseWithResolvers<MetadataResponse>} */
  const pending = deferred();
  const h = await failedMoveRecovery(
    t,
    new GameBootstrapApiError("http-503", 503),
    pending.promise,
  );
  const approved = snapshot({
    revision: 2,
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  });
  t.mock.timers.tick(2_999);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  h.emit(approved);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 3);
  const rematch = required(h.events.bootstrapReads[2]?.signal);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(rematch.aborted, false);
  assert.equal(h.events.bootstrapReads.length, 3);
  pending.resolve(response(approved));
  await settle();
  assert.equal(h.context()?.matchId, "invite1");
  assert.equal(h.matchClient.canSendMove("invite1"), true);
});

test("blocked input respects Retry-After for a move conflict bootstrap", async (t) => {
  const h = await failedMoveRecovery(
    t,
    new GameBootstrapApiError("http-429", 429, 60_000),
  );
  t.mock.timers.tick(3_000);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.matchClient.canSendMove("invite"), false);
  t.mock.timers.tick(56_999);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.currentMatch()?.fen, confirmed.fen);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(h.currentMatch()?.fen, alternative.fen);
  assert.equal(h.matchClient.canSendMove("invite"), true);
});

test("invite creation only sends for the original signed-in session", async (t) => {
  const inviteId = "abcdefghijk";
  /** @type {PromiseWithResolvers<string>} */
  const token = deferred();
  const getIdToken = t.mock.fn(() => token.promise);
  const sessionAuth = createTestSessionAuth(
    sessionUser({ uid: "login", getIdToken }),
  );
  const send = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ok: true, inviteId, hostId: "login", matchId: inviteId }),
  );
  const { inviteClient } = createTestConnection({
    sessionAuth,
    createInviteViaApi,
    getPlayersEmojiId: () => 1,
    storage: { getPlayerEmojiAura: () => "none" },
    console: { error() {}, log() {} },
  });
  const pending = inviteClient.createInvite("login", inviteId);
  await settle();
  assert.equal(getIdToken.mock.callCount(), 1);
  sessionAuth.emit(sessionUser({ uid: "login", generation: "replacement" }));
  token.resolve("original-token");
  assert.equal(await pending, false);
  assert.equal(await inviteClient.createInvite("other", inviteId), false);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(await inviteClient.createInvite("login", inviteId), true);
  assert.equal(send.mock.callCount(), 1);
});

test("detaching during invite creation cannot restart an old admission", async () => {
  const creation = deferred();
  const h = harness({ createInvite: creation.promise });
  await h.startInvite();
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(h.context(), null);
  h.instance.detachFromMatchSession();
  creation.resolve();
  await settle();
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(h.context(), null);
  assert.deepEqual(h.events.ui, []);
  assert.deepEqual(h.events.errors, []);
});

test("acceptance during participant creation opens the approved rematch without showing a pending proposal", async () => {
  const pending = snapshot({ hostRematches: { state: "open", indices: [1] } });
  const approved = snapshot({
    ...pending,
    revision: 2,
    guestRematches: { state: "open", indices: [1] },
  });
  let accepted = false;
  const h = harness({
    read: () => response(accepted ? approved : pending),
    readMatch: () => (accepted ? match : null),
    ensureMatch: async () => {
      accepted = true;
      return { match };
    },
  });
  await h.connect();
  assert.equal(h.events.ensuredMatches.length, 1);
  assert.equal(required(h.events.ensuredMatches[0]).matchId, "invite1");
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(required(h.context()).matchId, "invite1");
  assert.equal(h.events.ui.includes("pending-rematch"), false);
  assert.deepEqual(h.events.observed, [["guest", "invite1"]]);
  h.instance.detachFromMatchSession();
});

for (const outcome of ["succeeds", "fails"]) {
  test(`rematch approval loads the live opponent before the preview ${outcome}`, async (t) => {
    const pending = snapshot({
      hostRematches: { state: "open", indices: [1] },
    });
    const preview = deferred();
    let reads = 0;
    const h = harness({
      initial: response(pending),
      async getProfileByLoginIdViaApi(uid) {
        if (uid === "guest" && ++reads === 1) {
          await preview.promise;
          return canonicalProfile({ id: uid, username: "Preview" });
        }
        return canonicalProfile({ id: uid, username: "Live" });
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    const services = h.services;
    services.didGetPlayerProfile = (profile, uid) => {
      services.profilesForUids[uid] = profile;
    };

    await h.connect();
    assert.equal(reads, 1);
    required(h.channel()).emit({
      ...pending,
      revision: 2,
      guestRematches: pending.hostRematches,
    });
    await settle();
    assert.equal(services.profilesForUids.guest?.username, "Live");

    if (outcome === "fails") preview.reject(new Error("unavailable"));
    else preview.resolve();
    await settle();
    assert.equal(reads, 2);
    assert.equal(services.profilesForUids.guest?.username, "Live");
  });
}

test("a superseded participant creation cannot read or replace the new live session", async () => {
  /** @type {PromiseWithResolvers<{}>} */
  const ensure = deferred();
  const h = harness({
    readMatch: (attempt) => (attempt === 1 ? null : match),
    ensureMatch: () => ensure.promise,
  });
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.ensuredMatches.length, 1);
  await h.connect();
  const context = required(h.context());
  const channel = required(h.channel());
  ensure.resolve({});
  await settle();
  assert.deepEqual(h.context(), context);
  assert.equal(h.channel(), channel);
  assert.equal(channel.stops, 0);
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.events.recoveredMatches.length, 1);
  assert.deepEqual(h.events.errors, []);
  h.instance.detachFromMatchSession();
  assert.equal(channel.stops, 1);
  assert.equal(h.counters.get("connectionObservers") ?? 0, 0);
});

test("a failed Worker snapshot during reconnect preserves the session without ensuring or reading legacy storage", async () => {
  const h = harness({
    readMatch: (/** @type {number} */ attempt) => {
      if (attempt > 1) throw new Error("snapshot-unavailable");
      return match;
    },
  });
  await h.connect();
  const previousContext = h.context();
  const previousChannel = h.channel();
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.errors.length, 1);
  assert.equal(required(h.events.errors[0])[0], "Failed to connect to invite:");
  assert.equal(loggedError(h.events.errors[0]).message, "snapshot-unavailable");
  assert.equal(h.events.matchReads.length, 2);
  assert.deepEqual(h.events.ensuredMatches, []);
  assert.deepEqual(h.context(), previousContext);
  assert.equal(h.channel(), previousChannel);
  assert.deepEqual(h.currentMatch(), match);
  assert.equal(h.events.ui.filter((value) => value === "recover").length, 1);
  h.instance.detachFromMatchSession();
});

for (const invalidation of ["account replacement", "navigation"]) {
  test(`a missing reconnect snapshot after ${invalidation} cannot ensure or restore the old match`, async () => {
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
    const pending = deferred();
    const h = harness({
      readMatch: (/** @type {number} */ attempt) =>
        attempt === 1 ? match : pending.promise,
    });
    await h.connect();
    const unsubscribe = h.instance.subscribeToAuthChanges(() => {});
    h.instance.connectToGame("login", "invite", false);
    await settle();
    assert.equal(h.events.matchReads.length, 2);
    const { signal } = required(h.events.matchReads[1]);
    assert.equal(required(signal).aborted, false);
    if (invalidation === "account replacement") {
      h.authChange({ uid: "replacement" });
    } else {
      h.instance.detachFromMatchSession();
    }
    const contextAfterInvalidation = h.context();
    assert.equal(required(signal).aborted, true);
    required(pending.resolve)(null);
    await settle();
    if (invalidation === "account replacement") {
      assert.equal(h.events.errors.length, 1);
      const pause = required(h.events.errors[0]);
      assert.equal(pause[1], "paused");
      assert.equal(loggedError(pause).message, "move-authentication-changed");
    } else assert.deepEqual(h.events.errors, []);
    assert.deepEqual(h.events.ensuredMatches, []);
    assert.deepEqual(h.context(), contextAfterInvalidation);
    assert.equal(h.events.ui.filter((value) => value === "recover").length, 1);
    unsubscribe();
    h.instance.detachFromMatchSession();
  });
}

for (const failure of [
  ...transientBootstrapFailures,
  new GameBootstrapApiError("http-401", 401),
  new GameBootstrapApiError("http-409", 409),
  new GameBootstrapApiError("invalid-response"),
]) {
  test(`automatch does not join or repeat the bootstrap after ${failure.message}`, async () => {
    const h = harness({
      read: () => {
        throw failure;
      },
    });
    h.instance.connectToGame("login", "auto_invite", true);
    await settle();
    assert.deepEqual(h.events.ui, ["load-failed"]);
    assert.equal(h.events.bootstrapReads.length, 1);
    assert.equal(loggedError(h.events.errors[0]), failure);
    assert.equal(h.context(), null);
  });
}

test("only a confirmed missing automatch clears the matching pending search", async () => {
  for (const { status, resolvedInviteId, keep } of [
    { status: 404, resolvedInviteId: "auto_invite", keep: false },
    { status: 404, resolvedInviteId: "auto_newer", keep: true },
    { status: 429, resolvedInviteId: "auto_invite", keep: true },
  ]) {
    const h = harness({
      read() {
        throw new GameBootstrapApiError(`http-${status}`, status);
      },
    });
    h.operations.set("login", {
      operationId: "private-operation",
      resolvedInviteId,
      uid: "login",
      createdAtMs: 1,
      request: { emojiId: 1, aura: "none" },
    });
    h.instance.connectToGame("login", "auto_invite", true);
    await settle();
    assert.equal(h.operations.has("login"), keep);
  }
});

test("a forbidden bootstrap cannot join a manual invite or an automatch with autojoin disabled", async () => {
  for (const { inviteId, autojoin } of [
    { inviteId: "invite", autojoin: true },
    { inviteId: "auto_invite", autojoin: false },
  ]) {
    const failure = new GameBootstrapApiError("http-403", 403);
    const h = harness({
      read: () => {
        throw failure;
      },
    });
    h.instance.connectToGame("login", inviteId, autojoin);
    await settle();
    assert.deepEqual(h.events.ui, ["load-failed"]);
    assert.equal(h.events.bootstrapReads.length, 1);
    assert.equal(loggedError(h.events.errors[0]), failure);
  }
});

test("private automatch denial joins before metadata retry and never reads the old invite root", async () => {
  /** @type {string[]} */
  const requests = [];
  const paired = response(snapshot({ inviteId: "auto_invite" }), {
    actorUid: "guest",
    role: "guest",
  });
  const h = harness({
    initial: paired,
    read: (attempt) => {
      requests.push("read");
      if (attempt === 1) throw new GameBootstrapApiError("http-403", 403);
      return paired;
    },
    join: () => {
      requests.push("join");
      return {};
    },
  });
  await h.connect(true);
  assert.deepEqual(requests, ["read", "join", "read"]);
  assert.equal(required(h.context()).actorUid, "guest");
  h.instance.detachFromMatchSession();
});

for (const retry of ["selection change", "missing match"]) {
  test(`a canceled automatch on retry after ${retry} exits before activating the game`, async () => {
    const pending = snapshot({
      inviteId: "auto_invite",
      guestId: null,
      automatchStateHint: "pending",
    });
    const canceled = response(
      { ...pending, revision: 2, automatchStateHint: "canceled" },
      { automatchOperationId: "private-operation" },
    );
    const h = harness({
      initial: response(pending),
      read: (attempt) => (attempt === 1 ? response(pending) : canceled),
      readMatch: (attempt) =>
        retry === "missing match" && attempt === 1 ? null : match,
      bootstrapMatchId: (attempt, id) =>
        retry === "selection change" && attempt === 1 ? "auto_invite1" : id,
    });
    h.operations.set("login", {
      operationId: "private-operation",
      resolvedInviteId: null,
      uid: "login",
      createdAtMs: 1,
      request: { emojiId: 1, aura: "none" },
    });
    await h.connect();
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.deepEqual(h.events.home, [
      { forceMatchScopeReset: true, replace: true },
    ]);
    assert.equal(h.operations.has("login"), false);
    assert.equal(h.context(), null);
    assert.deepEqual(h.events.recoveredMatches, []);
    assert.deepEqual(h.events.channels, []);
  });
}

for (const autojoin of [false, true]) {
  test(`pending invite creation recovers as host after a 404 with autojoin ${autojoin ? "enabled" : "disabled"}`, async (t) => {
    const creation = deferred();
    const h = harness({
      createInvite: creation.promise,
      read: (attempt) => {
        if (attempt === 1) throw new GameBootstrapApiError("http-404", 404);
        return response();
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.startInvite();
    await h.connect(autojoin);
    assert.equal(h.events.reads.length, 1);
    assert.equal(h.context(), null);
    creation.resolve();
    await settle();
    assert.equal(h.events.reads.length, 2);
    assert.equal(h.context()?.role, "host");
    assert.ok(!h.events.ui.includes("join-request"));
    assert.ok(h.events.ui.includes("recover"));
    assert.ok(!h.events.ui.includes("load-failed"));
    assert.deepEqual(h.events.errors, []);
  });
}

test("pending invites and navigation listeners belong to one app and survive only match teardown", async (t) => {
  const first = deferred();
  const second = deferred();
  const a = harness({ createInvite: first.promise });
  const b = harness({ createInvite: second.promise });
  const refreshA = t.mock.fn();
  const refreshB = t.mock.fn();
  t.after(a.onNavigationRefresh(refreshA));
  t.after(b.onNavigationRefresh(refreshB));
  await Promise.all([a.startInvite(), b.startInvite()]);
  const guardA = a.instance.createSessionGuard();
  const guardB = b.instance.createSessionGuard();
  a.instance.detachFromMatchSession();
  assert.equal(guardA(), false);
  assert.equal(guardB(), true);
  assert.equal(a.inviteClient.hasPendingInviteCreationFor("invite"), true);
  assert.equal(await b.instance.signOut(), true);
  assert.equal(b.inviteClient.hasPendingInviteCreationFor("invite"), false);
  assert.equal(a.inviteClient.hasPendingInviteCreationFor("invite"), true);
  const ready = a.inviteClient.waitForPendingInviteCreation(
    "invite",
    a.instance.createSessionGuard(),
  );
  first.resolve();
  second.resolve();
  assert.equal(await ready, true);
  await settle();
  assert.equal(a.inviteClient.hasPendingInviteCreationFor("invite"), false);
  assert.equal(refreshA.mock.callCount(), 1);
  assert.equal(refreshB.mock.callCount(), 0);
});

test("a late bootstrap result after account replacement cannot activate a game", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-metadata").ReadInviteMetadataResponse>} */
  const pending = deferred();
  const h = harness({ read: () => pending.promise });
  h.instance.connectToGame("login", "invite", false);
  h.sessionAuth.currentUser = sessionUser({ uid: "replacement" });
  required(pending.resolve)(response());
  await settle();
  assert.equal(h.context(), null);
  assert.equal(h.events.matchReads.length, 0);
  assert.equal(h.events.channels.length, 0);
});

for (const action of ["join", "ensure"]) {
  test(`detaching while the ${action} token is pending prevents dispatch`, async (t) => {
    /** @type {PromiseWithResolvers<string>} */
    const token = deferred();
    let tokens = 0;
    let reads = 0;
    const fetch = t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(null, { status: 403 }),
    );
    const sessionAuth = createTestSessionAuth(
      sessionUser({
        uid: "login",
        getIdToken: () => {
          tokens++;
          return token.promise;
        },
      }),
    );
    const joining = action === "join";
    const metadata = snapshot({ guestId: joining ? null : "guest" });
    const { connection } = createTestConnection({
      sessionAuth,
      storage: {
        getPendingAutomatchOperation: () => null,
        getPlayerEmojiAura: () => "none",
      },
      getPlayersEmojiId: () => 1,
      takeInitialGameBootstrap: () => null,
      readGameBootstrapViaApi: async () => {
        reads++;
        return {
          ok: true,
          schemaVersion: 1,
          metadata,
          viewer: joining
            ? { role: "watch", actorUid: null, automatchOperationId: null }
            : response().viewer,
          hasPendingProposal: false,
          match: {
            inviteId: "invite",
            matchId: "invite",
            revision: 1,
            hostPlayerId: "host",
            guestPlayerId: metadata.guestId,
            hostMatch: joining ? match : null,
            guestMatch: joining ? null : { ...match, color: "black" },
          },
        };
      },
      joinInviteViaApi,
      ensureMatchViaApi,
    });
    connection.connectToGame("login", "invite", joining);
    await settle();
    assert.equal(tokens, 1);
    connection.beginMatchSessionTeardown();
    connection.detachFromMatchSession();
    token.resolve("token");
    await settle();
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(reads, 1);
    assert.equal(connection.getActiveContextSnapshot(), null);
  });
}

for (const failure of [
  "creation fails",
  "the record stays missing",
  "the follow-up read fails",
]) {
  test(`a manual join reports the missing guest match when ${failure}`, async (t) => {
    const h = harness({
      initial: response(snapshot({ guestId: null }), {
        role: "watch",
        actorUid: null,
      }),
      readMatch(attempt) {
        if (attempt === 2 && failure === "the follow-up read fails")
          throw new GameBootstrapApiError("http-503", 503);
        return null;
      },
      ensureMatch() {
        if (failure === "creation fails")
          throw new GameplayApiError(
            "failed-precondition",
            "opponent-match-not-found",
          );
        return { match };
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    h.setResponse(
      response(snapshot({ revision: 2 }), {
        role: "guest",
        actorUid: "guest",
      }),
    );
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(h.events.ensuredMatches.length, 1);
    assert.equal(h.events.ui.at(-1), "load-failed");
    assert.equal(h.context(), null);
    assert.ok(!h.events.ui.includes("join-request"));
  });
}

test("an unsuccessful join restores Join Game for a still-open slot and allows another attempt", async () => {
  const pending = response(snapshot({ guestId: null }), {
    actorUid: null,
    role: "watch",
  });
  const paired = response(snapshot({ revision: 2 }), {
    actorUid: "guest",
    role: "guest",
  });
  let joins = 0;
  const h = harness({
    initial: pending,
    read: () => (joins === 2 ? paired : pending),
    join: () => {
      if (++joins === 1) throw new Error("request-timeout");
      return {};
    },
  });
  await h.connect();
  await h.connect(true);
  assert.equal(joins, 1);
  assert.equal(
    h.events.ui.filter((event) => event === "join-button").length,
    2,
  );
  assert.ok(!h.events.ui.includes("watch"));
  assert.deepEqual(h.events.observed, []);
  await h.connect(true);
  assert.equal(joins, 2);
  assert.equal(h.context()?.role, "guest");
  assert.equal(h.context()?.canWrite, true);
  h.instance.detachFromMatchSession();
});

for (const stage of ["before", "after"]) {
  test(`a rate limit ${stage} a manual join defers clicks and recovers without submitting another join`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const paired = response(snapshot({ revision: 2 }), {
      role: "guest",
      actorUid: "guest",
    });
    const failure = new GameBootstrapApiError("http-429", 429, 60_000);
    const failedRead = stage === "before" ? 2 : 3;
    const { metadataChannel, emit } = createMetadataFeed();
    let joins = 0;
    const h = harness({
      initial,
      metadataChannel,
      read(attempt) {
        if (attempt === failedRead) throw failure;
        return joins ? paired : initial;
      },
      join() {
        joins++;
        return {};
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const click = () => h.instance.connectToGame("login", "invite", true);
    const joinButtons = () =>
      h.events.ui.filter((event) => event === "join-button").length;
    click();
    await settle();
    assert.equal(loggedError(h.events.errors[0]), failure);
    assert.equal(h.events.ui.at(-1), "retrying");
    click();
    if (joins) emit(paired.snapshot);
    t.mock.timers.tick(59_999);
    await settle();
    assert.equal(h.events.reads.length, failedRead);
    assert.equal(joinButtons(), 1);
    assert.equal(joins, stage === "before" ? 0 : 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(h.events.bootstrapReads.length, failedRead + 1);
    assert.equal(joinButtons(), stage === "before" ? 2 : 1);
    if (stage === "before") {
      assert.equal(joins, 0);
      click();
      await settle();
    }
    assert.equal(joins, 1);
    assert.equal(h.context()?.role, "guest");
    assert.equal(h.events.errors.length, 1);
  });

  test(`a failed read ${stage} joining leaves the original open invitation retryable`, async () => {
    const pending = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const failure = new GameBootstrapApiError("http-503", 503);
    const h = harness({
      initial: pending,
      read: (attempt) => {
        if (attempt === (stage === "before" ? 2 : 3)) throw failure;
        return pending;
      },
      join: () => {
        throw new Error("request-timeout");
      },
    });
    await h.connect();
    const channel = h.channel();
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(loggedError(h.events.errors[0]), failure);
    assert.equal(h.channel(), channel);
    assert.equal(h.events.ui.at(-1), "join-button");
    assert.equal(
      h.events.ui.filter((value) => value === "join-button").length,
      2,
    );
    assert.equal(
      h.events.ui.filter((value) => value === "join-request").length,
      stage === "before" ? 0 : 1,
    );
    h.instance.detachFromMatchSession();
  });
}

for (const role of ["guest", "watch"]) {
  test(`a filled guest slot stays closed while a failed read recovers as ${role}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const initial = response(snapshot({ guestId: null }), {
      role: "watch",
      actorUid: null,
    });
    const joined = role === "guest";
    const paired = response(
      snapshot({ revision: 2 }),
      joined ? { role: "guest", actorUid: "guest" } : initial.viewer,
    );
    const h = harness({
      initial,
      metadataChannel: createMetadataFeed().metadataChannel,
      join: () => ({
        joined,
        guestId: "guest",
        matchId: joined ? "invite" : null,
      }),
      read(attempt) {
        if (attempt === 3) throw new GameBootstrapApiError("http-503", 503);
        return attempt < 3 ? initial : paired;
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    h.events.ui.length = 0;
    h.instance.connectToGame("login", "invite", true);
    await settle();
    assert.equal(h.events.ui.at(-1), "retrying");
    t.mock.timers.tick(INVITE_METADATA_REFRESH_MS);
    await settle();
    assert.equal(h.context()?.role, role);
    assert.equal(h.events.bootstrapReads.length, 4);
    assert.ok(!h.events.ui.includes("join-button"));
    assert.equal(
      h.events.ui.filter((event) => event === "join-request").length,
      1,
    );
  });
}

test("a failed join becomes watch-only if someone else took the open slot", async () => {
  const pending = response(snapshot({ guestId: null }), {
    actorUid: null,
    role: "watch",
  });
  const h = harness({
    initial: pending,
    read: (attempt) =>
      attempt === 1
        ? pending
        : response(snapshot({ revision: 2 }), pending.viewer),
    join: () => {
      throw new Error("request-timeout");
    },
  });
  await h.connect(true);
  assert.ok(!h.events.ui.includes("join-button"));
  assert.ok(h.events.ui.includes("watch"));
  h.instance.detachFromMatchSession();
});

test("uncertain manual joining recovers the authoritative viewer and paired metadata", async () => {
  const pending = response(snapshot({ guestId: null }), {
    actorUid: null,
    role: "watch",
  });
  const paired = response(snapshot({ revision: 2 }), {
    actorUid: "guest",
    role: "guest",
  });
  const h = harness({
    initial: pending,
    read: (/** @type {number} */ attempt) => (attempt === 1 ? pending : paired),
    join: () => {
      throw new Error("request-timeout");
    },
  });
  await h.connect(true);
  assert.equal(required(h.context()).role, "guest");
  assert.equal(required(h.context()).actorUid, "guest");
  assert.equal(required(h.context()).loginUid, "login");
  assert.equal(required(h.context()).canWrite, true);
  assert.deepEqual(
    h.events.matchReads.map(({ playerId, matchId }) => ({ playerId, matchId })),
    [{ playerId: "guest", matchId: "invite" }],
  );
  h.instance.detachFromMatchSession();
});

test("pending hosts observe a guest arrival and retain their existing wager snapshot", async () => {
  const h = harness({ initial: response(snapshot({ guestId: null })) });
  await h.connect();
  const current = h.context();
  const originalWager = h.wager();
  required(h.channel()).emit(snapshot({ revision: 2 }));
  assert.deepEqual(h.context(), current);
  assert.deepEqual(h.events.observed, [["guest", "invite"]]);
  assert.ok(h.events.ui.includes("reactions-woke"));
  assert.ok(!h.events.ui.includes("join-hidden"));
  assert.equal(h.wager(), originalWager);
  h.instance.detachFromMatchSession();
});

test("a filled invitation hides Join Game before the new watch bootstrap resolves", async () => {
  const h = harness({
    initial: response(snapshot({ guestId: null }), {
      actorUid: null,
      role: "watch",
    }),
  });
  await h.connect();
  assert.ok(h.events.ui.includes("join-button"));
  h.events.ui.length = 0;
  h.setResponse(
    response(snapshot({ revision: 2 }), { actorUid: null, role: "watch" }),
  );
  required(h.channel()).emit(snapshot({ revision: 2 }));
  assert.deepEqual(h.events.ui, ["join-hidden"]);
  assert.equal(h.context()?.canWrite, false);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.events.bootstrapReads.at(-1)?.loginUid, "login");
  assert.equal(h.events.bootstrapReads.at(-1)?.inviteId, "invite");
  assert.equal(h.context()?.role, "watch");
  assert.ok(h.events.ui.includes("watch"));
  assert.ok(!h.events.ui.includes("join-button"));
  assert.ok(!h.events.ui.includes("join-request"));
  h.instance.detachFromMatchSession();
});

test("a same-UID session replacement resumes a filled invite's pending watch bootstrap", async (t) => {
  const initial = response(snapshot({ guestId: null }), {
    role: "watch",
    actorUid: null,
  });
  const paired = response(snapshot({ revision: 2 }), initial.viewer);
  const pending = deferred();
  const { metadataChannel, emit } = createMetadataFeed();
  const h = harness({
    initial,
    metadataChannel,
    async read(attempt) {
      if (attempt === 1) return initial;
      if (attempt === 2) await pending.promise;
      return paired;
    },
  });
  t.after(() => pending.resolve());
  t.after(h.instance.subscribeToAuthChanges(() => {}));
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  emit(paired.snapshot);
  await settle();
  assert.equal(h.events.ui.at(-1), "join-hidden");
  const stale = required(h.events.bootstrapReads[1]);
  h.sessionAuth.emit(h.sessionAuth.currentUser);
  await settle();
  assert.equal(stale.signal?.aborted, false);
  assert.equal(h.events.bootstrapReads.length, 2);

  h.authChange({ uid: "login", generation: "replacement" });
  await settle();
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(stale.signal?.aborted, true);
  assert.ok(h.events.ui.includes("watch"));
  assert.equal(h.context()?.canWrite, false);
  const current = h.context();
  pending.resolve();
  await settle();
  assert.deepEqual(h.context(), current);
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.ok(!h.events.ui.includes("join-request"));
  assert.deepEqual(h.events.ensuredMatches, []);
  assert.deepEqual(h.events.errors, []);
});

test("a same-revision guest viewer supersedes a delayed watch bootstrap only once", async () => {
  const initial = response(snapshot({ guestId: null }), {
    role: "watch",
    actorUid: null,
  });
  const paired = response(snapshot({ revision: 2 }), {
    role: "guest",
    actorUid: "guest",
  });
  const delayed = deferred();
  const h = harness({
    initial,
    async read(attempt) {
      if (attempt === 1) return initial;
      if (attempt === 2) {
        await delayed.promise;
        return response(paired.snapshot, initial.viewer);
      }
      return paired;
    },
  });
  await h.connect();
  const channel = required(h.channel());
  channel.emit(paired.snapshot);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.events.ui.at(-1), "join-hidden");
  assert.equal(h.context()?.canWrite, false);
  channel.emit(paired.snapshot, paired.viewer);
  channel.emit(paired.snapshot, { ...paired.viewer });
  await settle();
  delayed.resolve();
  await settle();
  assert.equal(h.context()?.role, "guest");
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(h.events.ui.includes("watch"), false);
  h.instance.detachFromMatchSession();
});

test("HTTP viewer updates reconcile private operation IDs even when metadata revision is unchanged", async () => {
  const h = harness();
  await h.connect();
  h.operations.set("login", {
    operationId: "private-operation",
    resolvedInviteId: null,
    uid: "login",
    createdAtMs: 1,
    request: { emojiId: 1, aura: "none" },
  });
  required(h.channel()).emit(snapshot(), {
    role: "host",
    actorUid: "host",
    automatchOperationId: "private-operation",
  });
  await settle();
  assert.equal(h.operations.has("login"), false);
  assert.equal(
    "automatchOperationId" in
      required(h.matchClient.getRematchSeriesDescriptor()),
    false,
  );
  h.instance.detachFromMatchSession();
});

test("a rematch approved during Retry-After preserves a spectator's pending guest access", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const initial = response(snapshot(), { role: "watch", actorUid: null });
  const guest = response(initial.snapshot, {
    role: "guest",
    actorUid: "guest",
  });
  const approved = snapshot({
    revision: 2,
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  });
  const failure = new GameBootstrapApiError("http-429", 429, 60_000);
  const { metadataChannel, emit, wake } = createMetadataFeed();
  const h = harness({
    initial,
    metadataChannel,
    read(attempt) {
      if (attempt === 1) return initial;
      if (attempt === 2) return guest;
      if (attempt === 3) throw failure;
      return response(approved, guest.viewer);
    },
    onMetadata: (instance) =>
      instance.matchClient.tryNavigateWatchOnlyToLatestApprovedMatch(),
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  assert.equal(h.context()?.role, "watch");
  wake();
  await settle();
  assert.equal(loggedError(h.events.errors[0]), failure);
  emit(approved);
  await settle();
  t.mock.timers.tick(59_999);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 2);
  assert.equal(h.context()?.canWrite, false);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(h.events.bootstrapReads.length, 3);
  assert.equal(h.context()?.role, "guest");
  assert.equal(h.context()?.actorUid, "guest");
  assert.equal(h.context()?.matchId, "invite1");
  assert.equal(h.context()?.canWrite, true);
});

test("both rematch sides update atomically and spectator navigation discards the old channel", async () => {
  const h = harness({
    initial: response(snapshot(), { actorUid: null, role: "watch" }),
    onMetadata: (instance) =>
      instance.matchClient.tryNavigateWatchOnlyToLatestApprovedMatch(),
  });
  await h.connect();
  const old = h.channel();
  const oldMatches = required(h.events.matches.at(-1));
  required(old).emit(
    snapshot({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    }),
  );
  assert.equal(h.events.metadata.length, 1);
  assert.deepEqual(
    h.events.metadata[0]?.matches.map(({ matchId }) => matchId),
    ["invite", "invite1"],
  );
  assert.equal(h.events.metadata[0]?.matches[1]?.isPendingResponse, false);
  assert.equal(required(h.context()).matchId, "invite1");
  assert.equal(required(old).stops, 1);
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(oldMatches.stops, 1);
  const previousUpdates = h.events.updates.length;
  oldMatches.options.onSnapshot(required(oldMatches.options.initialSnapshot));
  assert.equal(h.events.updates.length, previousUpdates);
  required(old).emit(
    snapshot({
      revision: 3,
      hostRematches: { state: "open", indices: [1, 2] },
      guestRematches: { state: "open", indices: [1, 2] },
    }),
  );
  assert.equal(required(h.context()).matchId, "invite1");
  assert.equal(h.events.metadata.length, 1);
  h.instance.detachFromMatchSession();
});

test("a spectator follows the last approved round when its approval arrives with the series end", async (t) => {
  const h = harness({
    initial: response(snapshot(), { actorUid: null, role: "watch" }),
    onMetadata: (instance) =>
      instance.matchClient.tryNavigateWatchOnlyToLatestApprovedMatch(),
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  const ended = snapshot({
    revision: 3,
    hostRematches: { state: "ended", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  });
  const previous = required(h.channel());
  previous.emit(ended);
  assert.equal(h.context()?.matchId, "invite1");
  assert.equal(h.context()?.role, "watch");
  assert.equal(previous.stops, 1);
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);

  const current = required(h.channel());
  current.emit(ended);
  current.emit(ended);
  assert.equal(h.events.metadata.length, 1);
  assert.equal(h.events.ui.filter((event) => event === "ended").length, 1);
  assert.equal(h.events.bootstrapReads.length, 1);
});

test("an unchanged first snapshot still reconciles rematch UI once for its new context", async () => {
  const value = snapshot({
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  });
  const h = harness({ initial: response(value) });
  await h.connect();
  required(h.channel()).emit(value);
  required(h.channel()).emit(value);
  assert.equal(h.events.metadata.length, 1);
  assert.deepEqual(
    h.events.metadata[0]?.matches.map(({ matchId }) => matchId),
    ["invite", "invite1"],
  );
  assert.equal(h.events.metadata[0]?.matches[1]?.isPendingResponse, false);
  h.instance.detachFromMatchSession();
});

for (const role of /** @type {const} */ (["host", "guest"])) {
  test(`the ${role} cannot propose when earlier rematch indices disagree`, async () => {
    const value = snapshot({
      hostRematches: { state: "open", indices: [1, 3] },
      guestRematches: { state: "open", indices: [2, 3] },
    });
    const h = harness({ initial: response(value, { role, actorUid: role }) });
    await h.connect();
    assert.equal(required(h.context()).matchId, "invite");
    assert.equal(
      h.matchClient.sendRematchProposal(() =>
        assert.fail("unexpected waiting UI"),
      ),
      false,
    );
    await settle();
    assert.deepEqual(h.events.errors, []);
    assert.ok(!h.events.ui.includes("proposal-request"));
    assert.equal(required(h.context()).matchId, "invite");
    h.instance.detachFromMatchSession();
  });
}

test("a player can accept the opponent's pending proposal", async () => {
  const h = harness({
    initial: response(
      snapshot({ guestRematches: { state: "open", indices: [1] } }),
    ),
  });
  await h.connect();
  assert.equal(h.matchClient.sendRematchProposal(), true);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.ok(h.events.ui.includes("proposal-request"));
  assert.equal(required(h.context()).matchId, "invite1");
  h.instance.detachFromMatchSession();
});

test("a player with a pending proposal cannot propose again", async () => {
  const h = harness({
    initial: response(
      snapshot({ hostRematches: { state: "open", indices: [1] } }),
    ),
  });
  await h.connect();
  h.matchClient.sendRematchProposal();
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.ok(!h.events.ui.includes("proposal-request"));
  h.instance.detachFromMatchSession();
});

test("Play Again adopts a rematch approved while the previous move is flushing", async () => {
  const move = deferred();
  const h = harness({
    submitMove: async () => {
      await move.promise;
      return {
        ok: true,
        inviteId: "invite",
        matchId: "invite",
        actorUid: "host",
        outcome: "applied",
      };
    },
  });
  await h.connect();
  h.matchClient.sendMove(firstMove, confirmed.fen, "invite");
  assert.equal(required(h.events.deliveries[0]).hasPendingMoves, true);
  assert.equal(h.matchClient.sendRematchProposal(), true);
  const approved = snapshot({
    revision: 2,
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  });
  h.setResponse(response(approved));
  required(h.channel()).emit(approved);
  assert.equal(h.context()?.matchId, "invite");
  assert.equal(
    h.matchClient.getRematchSeriesDescriptor()?.latestApprovedMatchId,
    "invite1",
  );
  move.resolve();
  await settle();
  assert.ok(!h.events.ui.includes("proposal-request"));
  assert.ok(!h.events.ui.includes("proposal-failed"));
  assert.equal(h.context()?.matchId, "invite1");
  assert.deepEqual(h.events.errors, []);
  h.instance.detachFromMatchSession();
});

for (const state of ["pending", "approved"]) {
  test(`Play Again replays a lost receipt when the socket shows the ${state} round`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness({ propose: proposeRematchViaApi });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const pending = state === "pending";
    const next = snapshot({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: pending ? [] : [1] },
    });
    h.setResponse(response(next));
    const send = t.mock.method(globalThis, "fetch", async () =>
      Response.json({
        ok: true,
        inviteId: "invite",
        actorUid: "host",
        matchId: "invite1",
        rematches: next.hostRematches,
        match,
      }),
    );
    send.mock.mockImplementationOnce(async () => {
      required(h.channel()).emit(next);
      if (pending)
        return Response.json({ error: "unavailable" }, { status: 503 });
      throw new TypeError("lost reply");
    });
    assert.equal(h.matchClient.sendRematchProposal(), true);
    await settle();
    assert.equal(h.context()?.matchId, "invite");
    t.mock.timers.tick(100);
    await settle();
    assert.equal(send.mock.callCount(), 2);
    const [first, replay] = send.mock.calls.map(({ arguments: [, init] }) =>
      JSON.parse(String(init?.body)),
    );
    assert.ok(first.operationId);
    assert.equal(first.matchId, "invite1");
    assert.deepEqual(replay, first);
    assert.equal(h.events.bootstrapReads.length, 1);
    const series = required(h.matchClient.getRematchSeriesDescriptor());
    assert.equal(series.activeMatchId, "invite1");
    assert.equal(series.latestApprovedMatchId, pending ? "invite" : "invite1");
    assert.equal(series.matches.at(-1)?.isPendingResponse, pending);
    assert.ok(h.events.ui.includes("proposal-created"));
    assert.deepEqual(h.events.errors, []);
  });

  test(`a late receipt skips a round superseded by a newer ${state} rematch`, async (t) => {
    const receipt = deferred();
    const bootstrap = deferred();
    const latest = snapshot({
      revision: 3,
      hostRematches: { state: "open", indices: [1, 2] },
      guestRematches: {
        state: "open",
        indices: state === "pending" ? [1] : [1, 2],
      },
    });
    const h = harness({
      async read(attempt) {
        if (attempt === 1) return response();
        await bootstrap.promise;
        return response(latest);
      },
      async propose() {
        await receipt.promise;
        return {
          ok: true,
          inviteId: "invite",
          actorUid: "host",
          matchId: "invite1",
          rematches: { state: "open", indices: [1] },
          match,
        };
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const original = h.context();
    assert.equal(h.matchClient.sendRematchProposal(), true);
    await settle();
    assert.ok(h.events.ui.includes("proposal-request"));
    required(h.channel()).emit(latest);
    receipt.resolve();
    await settle();
    assert.deepEqual(h.context(), original);
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.ok(!h.events.ui.includes("proposal-created"));
    assert.ok(!h.events.ui.includes("proposal-failed"));

    bootstrap.resolve();
    await settle();
    assert.equal(h.context()?.matchId, "invite2");
    assert.equal(h.events.ui.includes("pending-rematch"), state === "pending");
    assert.deepEqual(h.events.errors, []);
  });
}

for (const change of ["readmission", "series end", "a newer round"]) {
  test(`a lost rematch reply cannot trigger a replay after ${change}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness({ propose: proposeRematchViaApi });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const send = t.mock.method(globalThis, "fetch", async () => {
      throw new TypeError("lost reply");
    });
    assert.equal(h.matchClient.sendRematchProposal(), true);
    await settle();
    assert.equal(send.mock.callCount(), 1);
    if (change === "readmission") {
      await h.connect();
    } else {
      const ended = change === "series end";
      const indices = ended ? [1] : [1, 2];
      const next = snapshot({
        revision: 3,
        hostRematches: { state: ended ? "ended" : "open", indices },
        guestRematches: { state: "open", indices },
      });
      h.setResponse(response(next));
      required(h.channel()).emit(next);
    }
    t.mock.timers.tick(100);
    await settle();
    assert.equal(send.mock.callCount(), 1);
    if (change === "a newer round")
      assert.equal(h.context()?.matchId, "invite2");
    if (change === "series end")
      assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
    assert.ok(!h.events.ui.includes("proposal-created"));
    assert.ok(!h.events.ui.includes("proposal-failed"));
    assert.deepEqual(h.events.errors, []);
  });
}

for (const stage of ["initial token", "401 refresh", "invite-busy", "server"]) {
  test(`Play Again adopts the approved round when another tab advances during ${stage}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = harness({ propose: proposeRematchViaApi });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const token = deferred();
    const approved = snapshot({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    });
    const refresh = stage === "401 refresh";
    const getToken = t.mock.method(
      required(h.sessionAuth.currentUser),
      "getIdToken",
      async (forceRefresh = false) => {
        if (stage !== "invite-busy" && forceRefresh === refresh)
          await token.promise;
        return "token";
      },
    );
    const send = t.mock.method(globalThis, "fetch", async () =>
      Response.json(
        {
          ok: false,
          error: "failed-precondition",
          message: "rematch-target-changed",
        },
        { status: 409 },
      ),
    );
    if (refresh)
      send.mock.mockImplementationOnce(
        async () => new Response(null, { status: 401 }),
      );
    if (stage === "invite-busy")
      send.mock.mockImplementationOnce(async () =>
        Response.json(
          { error: "aborted", message: "invite-busy" },
          { status: 409 },
        ),
      );
    assert.equal(h.matchClient.sendRematchProposal(), true);
    await settle();
    assert.equal(getToken.mock.callCount(), refresh ? 2 : 1);
    h.setResponse(response(approved));
    if (stage !== "server") required(h.channel()).emit(approved);
    assert.equal(h.context()?.matchId, "invite");
    token.resolve();
    t.mock.timers.tick(100);
    await settle();
    assert.equal(send.mock.callCount(), stage === "initial token" ? 0 : 1);
    for (const {
      arguments: [, init],
    } of send.mock.calls)
      assert.equal(JSON.parse(String(init?.body)).matchId, "invite1");
    assert.equal(h.context()?.matchId, "invite1");
    assert.ok(!h.events.ui.includes("proposal-failed"));
    assert.ok(!h.events.ui.includes("proposal-created"));
    assert.deepEqual(h.events.errors, []);
  });
}

for (const stage of [
  "before sending",
  "while waiting for a reply",
  "after a lost reply without a commit",
  "after a lost reply with a commit",
]) {
  test(`a same-UID session change reconciles a rematch ${stage}`, async (t) => {
    const committed = stage === "after a lost reply with a commit";
    const pending = deferred();
    let first = true;
    const h = harness({
      metadataChannel: createMetadataFeed().metadataChannel,
      async propose() {
        if (first) {
          first = false;
          await pending.promise;
        }
        return {
          ok: true,
          inviteId: "invite",
          actorUid: "host",
          matchId: "invite1",
          rematches: { state: "open", indices: [1] },
          match,
        };
      },
    });
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const original = h.context();
    const read = t.mock.method(h.services, "readInviteMetadataViaApi");
    assert.equal(
      h.matchClient.sendRematchProposal(() => h.events.ui.push("waiting")),
      true,
    );
    if (stage !== "before sending") await settle();
    h.authChange({
      uid: "login",
      generation: "replacement",
      getIdToken: async () => "new-token",
    });
    if (committed) {
      h.setResponse(
        response(
          snapshot({
            revision: 2,
            hostRematches: { state: "open", indices: [1] },
          }),
        ),
      );
    }
    if (stage.startsWith("after a lost reply"))
      pending.reject(new Error("lost reply"));
    else pending.resolve();
    await settle();
    assert.equal(
      h.events.ui.includes("proposal-request"),
      stage !== "before sending",
    );
    assert.equal(h.events.ui.includes("proposal-created"), false);
    assert.equal(read.mock.callCount(), 1);
    const provider = required(read.mock.calls[0]?.arguments[1]);
    assert.equal(await provider(false), "new-token");
    if (committed) {
      assert.equal(h.context()?.matchId, "invite1");
      assert.ok(h.events.ui.includes("pending-rematch"));
      assert.equal(h.matchClient.sendRematchProposal(), false);
    } else {
      assert.deepEqual(h.context(), original);
      assert.equal(h.events.ui.at(-1), "proposal-failed");
      assert.equal(h.matchClient.sendRematchProposal(), true);
      await settle();
      assert.ok(h.events.ui.includes("proposal-created"));
    }
    assert.deepEqual(h.events.errors, []);
  });
}

test("Play Again keeps the old match live until confirmation and ignores stale metadata afterward", async (t) => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").ProposeRematchResponse>} */
  const pending = deferred();
  const h = harness({ propose: () => pending.promise });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  const previous = h.context();
  const previousChannels = [
    required(h.channel()),
    required(h.wagerChannel()),
    required(h.events.matches.at(-1)),
    required(h.events.reactions.at(-1)),
  ];
  assert.equal(h.matchClient.sendRematchProposal(), true);
  await settle();
  assert.equal(h.matchClient.sendRematchProposal(), false);
  assert.ok(h.events.ui.includes("proposal-request"));
  required(h.channel()).emit(
    snapshot({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    }),
  );
  assert.deepEqual(h.context(), previous);
  assert.ok(!h.events.ui.includes("proposal-created"));
  for (const channel of previousChannels) assert.equal(channel.stops, 0);
  required(pending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    matchId: "invite1",
    rematches: { state: "open", indices: [1] },
    match,
  });
  await settle();
  assert.equal(required(h.context()).matchId, "invite1");
  for (const channel of previousChannels) assert.equal(channel.stops, 1);
  required(h.channel()).emit(snapshot({ revision: 2 }));
  assert.deepEqual(h.matchClient.getRematchSeriesDescriptor()?.matches.at(-1), {
    index: 1,
    matchId: "invite1",
    isActiveMatch: true,
    isPendingResponse: false,
  });
  assert.ok(h.events.ui.includes("proposal-created"));
  assert.deepEqual(h.events.errors, []);
});

test("End Match waits for an ordinary reconnect but can cancel a pending proposal before the opponent connects", async () => {
  const reconnecting = harness();
  await reconnecting.connect();
  assert.equal(
    clickEndMatch(reconnecting, { reconnecting: true, waiting: false }),
    false,
  );
  assert.equal(reconnecting.records.size, 0);
  reconnecting.instance.detachFromMatchSession();

  for (const historical of [false, true]) {
    const h = harness({
      initial: response(
        snapshot({ hostRematches: { state: "open", indices: [1] } }),
      ),
    });
    await h.connect();
    assert.equal(
      clickEndMatch(h, { reconnecting: true, waiting: true, historical }),
      true,
    );
    assert.equal(h.pendingEnd()?.matchId, "invite1");
    assert.equal(h.records.size, 1);
    assert.equal(h.events.bootstrapReads.length, 1);
    assert.equal(h.events.ui.includes("optimistic-ended"), false);
    assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), false);
    await settle();
    assert.equal(h.pendingEnd(), null);
    assert.equal(h.records.size, 0);
    assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
    assert.equal(h.context()?.matchId, "invite");
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.equal(h.events.bootstrapReads.at(-1)?.selection, "approved");
    h.instance.detachFromMatchSession();
  }
});

for (const { beforeSend, failure } of [
  { beforeSend: true, failure: new InviteMetadataApiError("http-503", 503) },
  { beforeSend: false, failure: new InviteMetadataApiError("http-503", 503) },
  {
    beforeSend: false,
    failure: new InviteMetadataApiError("http-429", 429, 60_000),
  },
]) {
  test(`End Match recovers an approval detected ${beforeSend ? "before sending" : "by HTTP 409"} despite a ${failure.status} read and no socket update`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { metadataChannel, emit } = createMetadataFeed();
    const approved = snapshot({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    });
    const end = t.mock.fn(async () => {
      throw new GameplayApiError(
        "failed-precondition",
        "rematch-target-changed",
      );
    });
    const h = harness({
      metadataChannel,
      end,
      read(attempt) {
        if (attempt === 2 && beforeSend) return response(approved);
        if (attempt === 3) throw failure;
        return attempt < 3 ? response() : response(approved);
      },
      readMatch: (_, { matchId }) =>
        matchId === "invite" ? { ...match, status: "surrendered" } : match,
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    emit(snapshot());
    assert.equal(clickEndMatch(h), true);
    await settle();
    assert.equal(h.pendingEnd(), null);
    assert.equal(loggedError(h.events.errors[0]), failure);
    const reads = h.events.reads.length;
    t.mock.timers.tick(
      (failure.retryAfterMs ?? INVITE_METADATA_REFRESH_MS) - 1,
    );
    await settle();
    assert.equal(h.events.reads.length, reads);
    assert.equal(h.context()?.matchId, "invite");
    t.mock.timers.tick(1);
    await settle();
    assert.equal(h.context()?.matchId, "invite1");
    assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), false);
    assert.equal(end.mock.callCount(), beforeSend ? 0 : 1);
  });
}

for (const cancel of [false, true]) {
  test(`a rejected ${cancel ? "cancellation" : "series close"} keeps checking stale metadata across reconnects until approval`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { metadataChannel, emit } = createMetadataFeed();
    const proposal = { state: /** @type {const} */ ("open"), indices: [1] };
    const initial = snapshot(cancel ? { hostRematches: proposal } : {});
    const stale = snapshot({ revision: 2, hostRematches: proposal });
    const approved = snapshot({
      ...stale,
      revision: 3,
      guestRematches: proposal,
    });
    const end = t.mock.fn(async () => {
      throw new GameplayApiError(
        "failed-precondition",
        cancel ? "rematch-no-longer-pending" : "rematch-target-changed",
      );
    });
    const h = harness({
      metadataChannel,
      end,
      initial: response(initial),
      readMatch: (_, { matchId }) =>
        matchId === "invite" ? { ...match, status: "surrendered" } : match,
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    emit(initial);
    assert.equal(clickEndMatch(h, { waiting: cancel }), true);
    await settle();
    assert.equal(h.pendingEnd(), null);
    assert.equal(h.events.bootstrapReads.length, 1);
    if (!cancel) {
      await h.connect();
      emit(initial);
    }
    const reads = h.events.reads.length;
    h.setResponse(response(stale));
    t.mock.timers.tick(INVITE_METADATA_REFRESH_MS);
    await settle();
    assert.equal(h.events.reads.length, reads + 1);
    assert.equal(
      h.matchClient.getRematchSeriesDescriptor()?.latestApprovedMatchId,
      "invite",
    );
    assert.equal(h.events.bootstrapReads.length, cancel ? 1 : 2);
    h.setResponse(response(approved));
    t.mock.timers.tick(INVITE_METADATA_REFRESH_MS);
    await settle();
    assert.equal(h.context()?.matchId, "invite1");
    assert.equal(
      h.matchClient.getRematchSeriesDescriptor()?.latestApprovedMatchId,
      "invite1",
    );
    assert.equal(h.events.bootstrapReads.length, cancel ? 1 : 3);
    emit(approved);
    const settledReads = h.events.reads.length;
    t.mock.timers.tick(3 * INVITE_METADATA_REFRESH_MS);
    await settle();
    assert.equal(h.events.reads.length, settledReads);
    assert.equal(end.mock.callCount(), 1);
    assert.deepEqual(h.events.errors, []);
  });
}

test("a rejected cancellation stops refreshing when the same login changes seats", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { metadataChannel, emit } = createMetadataFeed();
  const pending = snapshot({ guestRematches: { state: "open", indices: [1] } });
  const end = t.mock.fn(async () => {
    h.setResponse(response(pending));
    throw new GameplayApiError(
      "failed-precondition",
      "rematch-no-longer-pending",
    );
  });
  const h = harness({
    metadataChannel,
    initial: response(pending, { role: "guest", actorUid: "guest" }),
    end,
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  emit(pending);
  assert.equal(clickEndMatch(h, { waiting: true }), true);
  await settle();
  assert.equal(h.pendingEnd(), null);
  assert.equal(h.context()?.role, "host");
  assert.equal(h.context()?.matchId, "invite");
  emit(pending);
  const reads = h.events.reads.length;
  t.mock.timers.tick(3 * INVITE_METADATA_REFRESH_MS);
  await settle();
  assert.equal(h.events.reads.length, reads);
  assert.equal(end.mock.callCount(), 1);
  assert.deepEqual(h.events.errors, []);
});

test("a queued cancellation cannot end a rematch approved before reload", async () => {
  const records = new Map();
  const initial = harness({
    records,
    initial: response(
      snapshot({ hostRematches: { state: "open", indices: [1] } }),
    ),
    end: (request) => {
      assert.equal(request.pendingMatchId, "invite1");
      throw new GameplayApiError("aborted", "invite-busy");
    },
  });
  await initial.connect();
  assert.equal(
    clickEndMatch(initial, { waiting: true, reconnecting: true }),
    true,
  );
  await settle();
  assert.equal(initial.pendingEnd()?.cancelPending, true);
  assert.equal(loggedError(initial.events.errors[0]).message, "invite-busy");
  initial.pauseEnds();
  initial.instance.detachFromMatchSession();

  let sends = 0;
  const reloaded = harness({
    records,
    initial: response(
      snapshot({
        revision: 2,
        hostRematches: { state: "open", indices: [1] },
        guestRematches: { state: "open", indices: [1] },
      }),
    ),
    end: () => {
      sends++;
      throw new Error("unexpected series end");
    },
  });
  await reloaded.connect();
  await settle();
  assert.equal(sends, 0);
  assert.equal(records.size, 0);
  assert.equal(reloaded.context()?.matchId, "invite1");
  assert.equal(reloaded.matchClient.rematchSeriesEndIsIndicated(), false);
  reloaded.instance.detachFromMatchSession();
});

test("approval retires a delayed cancellation before a later end of the completed game", async () => {
  const hostRematches = { state: /** @type {const} */ ("open"), indices: [1] };
  /** @type {Parameters<GameplayApi["endRematchViaApi"]>[0][]} */
  const sent = [];
  const h = harness({
    initial: response(snapshot({ hostRematches })),
    end: (request) => {
      sent.push(request);
      if (request.pendingMatchId)
        throw new GameplayApiError("aborted", "invite-busy");
      return {
        ok: true,
        inviteId: "invite",
        actorUid: "host",
        rematches: { state: "ended", indices: [1] },
      };
    },
  });
  await h.connect();
  assert.equal(clickEndMatch(h, { waiting: true, reconnecting: true }), true);
  await settle();
  assert.equal(h.records.size, 1);
  const approved = snapshot({
    revision: 2,
    hostRematches,
    guestRematches: hostRematches,
  });
  h.setResponse(response(approved));
  required(h.channel()).emit(approved);
  assert.equal(h.records.size, 0);
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(clickEndMatch(h), true);
  await settle();
  assert.deepEqual(
    sent.map((request) => request.pendingMatchId),
    ["invite1", undefined],
  );
  assert.equal(required(sent[1]).approvedMatchId, "invite1");
  assert.notEqual(required(sent[0]).operationId, required(sent[1]).operationId);
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
  h.instance.detachFromMatchSession();
});

test("end intent is durable before optimistic Finished and survives busy rejection and reload", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  const records = new Map();
  let originalRequest;
  const h = harness({
    records,
    end: (request) => {
      originalRequest = request;
      return pending.promise;
    },
  });
  await h.connect();
  assert.equal(clickEndMatch(h), true);
  assert.ok(h.events.ui.includes("optimistic-ended"));
  assert.ok(!h.events.ui.includes("ended"));
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
  assert.equal(records.size, 1);
  h.matchClient.sendRematchProposal();
  await settle();
  assert.ok(!h.events.ui.includes("proposal-request"));
  required(pending.reject)(
    Object.assign(new Error("invite-busy"), { code: "aborted" }),
  );
  await settle();
  assert.equal(records.size, 1);
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
  required(h.channel()).emit(snapshot({ revision: 2 }));
  assert.equal(records.size, 1);
  h.pauseEnds();
  h.instance.detachFromMatchSession();

  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const resumed = deferred();
  let resumedRequest;
  const reloaded = harness({
    records,
    end: (request) => {
      resumedRequest = request;
      return resumed.promise;
    },
  });
  await reloaded.connect();
  assert.ok(reloaded.events.ui.includes("ended"));
  assert.equal(reloaded.matchClient.rematchSeriesEndIsIndicated(), true);
  assert.equal(resumedRequest, undefined);
  reloaded.setResponse(response(snapshot({ revision: 2 })));
  t.mock.timers.tick(1_000);
  await settle();
  assert.deepEqual(resumedRequest, {
    inviteId: "invite",
    approvedMatchId: "invite",
    operationId: required(reloaded.pendingEnd()).operationId,
  });
  assert.deepEqual(resumedRequest, originalRequest);
  required(resumed.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [] },
  });
  await settle();
  assert.equal(records.size, 0);
  assert.equal(reloaded.matchClient.rematchSeriesEndIsIndicated(), true);
  assert.ok(reloaded.events.ui.includes("ended"));
  reloaded.instance.detachFromMatchSession();
});

test("an end still finishes optimistically and saves when browser storage is full", async () => {
  const records = new Map();
  records.set = () => {
    throw new Error("storage-full");
  };
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  /** @type {{ value?: Parameters<GameplayApi["endRematchViaApi"]>[0] }} */
  const request = {};
  const h = harness({
    records,
    end: (value) => {
      request.value = value;
      return pending.promise;
    },
  });
  await h.connect();
  assert.equal(clickEndMatch(h), true);
  assert.ok(h.events.ui.includes("optimistic-ended"));
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
  await settle();
  assert.equal(required(request.value).inviteId, "invite");
  required(pending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [] },
  });
  await settle();
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
  assert.ok(h.events.ui.includes("ended"));
  assert.equal(h.pendingEnd(), null);
  assert.equal(records.size, 0);
  h.instance.detachFromMatchSession();
});

test("a late failure cannot undo authoritative end confirmation or restore its journal", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  const h = harness({ end: () => pending.promise });
  await h.connect();
  assert.equal(clickEndMatch(h), true);
  await settle();
  required(h.channel()).emit(
    snapshot({ revision: 2, guestRematches: { state: "ended", indices: [] } }),
  );
  assert.equal(h.records.size, 0);
  required(pending.reject)(new Error("network-error"));
  await settle();
  assert.equal(h.records.size, 0);
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
  assert.ok(h.events.ui.includes("ended"));
  h.instance.detachFromMatchSession();
});

test("a successful end updates the current context after same-invite reconnect", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  const h = harness({ end: () => pending.promise });
  await h.connect();
  clickEndMatch(h);
  await settle();
  const originalChannel = h.channel();
  await h.connect();
  required(pending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [] },
  });
  await settle();
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
  assert.ok(h.events.ui.includes("ended"));
  assert.equal(h.records.size, 0);
  assert.equal(required(originalChannel).refreshes, 0);
  assert.ok(required(h.channel()).refreshes >= 1);
  h.instance.detachFromMatchSession();
});

test("accepted end survives navigation without finishing the replacement invite", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  const h = harness({ end: () => pending.promise });
  await h.connect();
  clickEndMatch(h);
  await settle();
  h.setResponse(response(snapshot({ inviteId: "other" })));
  h.instance.connectToGame("login", "other", false);
  await settle();
  required(pending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [] },
  });
  await settle();
  assert.ok(!h.events.ui.includes("ended"));
  assert.equal(h.records.size, 0);
  assert.equal(required(h.channel()).refreshes, 0);
  h.instance.detachFromMatchSession();
});

for (const first of ["detached", "live"]) {
  test(`two invites with the same match ID deliver surrender and End Match independently (${first} invite first)`, async (t) => {
    const rematches = { state: /** @type {const} */ ("open"), indices: [1] };
    const original = response(
      snapshot({ hostRematches: rematches, guestRematches: rematches }),
    );
    const move = deferred();
    const receipt = deferred();
    const h = harness({
      initial: original,
      read: (_, _signal, inviteId) =>
        inviteId === "invite" ? original : response(snapshot({ inviteId })),
      submitMove: async ({ inviteId, matchId, playerId }) => {
        await move.promise;
        return {
          ok: true,
          inviteId,
          matchId,
          actorUid: playerId,
          outcome: "applied",
        };
      },
      surrender: async ({ inviteId }) => {
        if (inviteId === "invite1") await receipt.promise;
        return {};
      },
      end: ({ inviteId }) => ({
        ok: true,
        inviteId,
        actorUid: "host",
        rematches: {
          state: "ended",
          indices: inviteId === "invite" ? [1] : [],
        },
      }),
    });
    t.after(() => {
      move.resolve();
      receipt.resolve();
      h.instance.detachFromMatchSession();
    });
    const ends = t.mock.method(h.services, "endRematchViaApi");
    await h.connect();
    assert.equal(h.context()?.matchId, "invite1");
    h.matchClient.sendMove(firstMove, confirmed.fen, "invite1");
    assert.equal(h.matchClient.surrender(), true);
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    const originalEnd = required(h.pendingEnd());
    h.instance.connectToGame("login", "invite1", false);
    await settle();
    assert.equal(h.context()?.inviteId, "invite1");
    assert.equal(h.context()?.matchId, "invite1");
    assert.equal(h.currentMatch()?.flatMovesString, "");
    assert.equal(h.matchClient.surrender(), true);
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    const replacementEnd = required(
      readPendingRematchEnd(
        { loginUid: "login", inviteId: "invite1" },
        h.storage,
      ),
    );
    await settle();
    assert.deepEqual(
      h.events.surrenders.map((s) => s.inviteId),
      ["invite1"],
    );
    assert.equal(ends.mock.callCount(), 0);
    const order =
      first === "detached"
        ? [originalEnd, replacementEnd]
        : [replacementEnd, originalEnd];
    for (const [index, record] of order.entries()) {
      const { inviteId, operationId } = record;
      if (inviteId === "invite") move.resolve();
      else receipt.resolve();
      await settle();
      assert.equal(ends.mock.callCount(), index + 1);
      assert.deepEqual(required(ends.mock.calls[index]).arguments[0], {
        inviteId,
        operationId,
        approvedMatchId: "invite1",
      });
      assert.equal(readPendingRematchEnd(record, h.storage), null);
      const next = order[index + 1];
      if (next) assert.deepEqual(readPendingRematchEnd(next, h.storage), next);
    }
    assert.deepEqual(
      h.events.surrenders.map((s) => s.inviteId),
      ["invite1", "invite"],
    );
    assert.equal(h.records.size, 0);
    assert.deepEqual(h.events.errors, []);
  });
}

for (const [gap, guestId] of /** @type {const} */ ([
  ["guest", "guest"],
  [null, "guest"],
  ["guest", "another-guest"],
])) {
  test(`detached End Match retries a ${gap ? "stale" : "missing"} guest without a wake (${guestId})`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
    const posts = /** @type {string[]} */ ([]);
    const h = harness({
      read: async (attempt) =>
        response(
          snapshot({
            revision: attempt === 1 ? 2 : attempt === 2 ? 1 : 3,
            guestId: attempt === 1 ? "guest" : attempt === 2 ? gap : guestId,
          }),
        ),
      end: async ({ operationId, inviteId }) => {
        posts.push(operationId);
        return {
          ok: true,
          inviteId,
          actorUid: "host",
          rematches: { state: "ended", indices: [] },
        };
      },
    });
    await h.connect();
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    const { operationId } = required(h.pendingEnd());
    h.instance.detachFromMatchSession();
    await settle();
    assert.equal(h.events.reads.length, 2);
    t.mock.timers.tick(1000);
    await settle();
    t.mock.timers.tick(60_000);
    await settle();
    assert.equal(h.events.reads.length, 3);
    assert.deepEqual(posts, guestId === "guest" ? [operationId] : []);
    assert.equal(h.pendingEnd(), null);
    assert.equal(h.writes.counts().ends, 0);
    assert.deepEqual(h.events.errors, []);
  });
}

for (const [gap, guestId] of /** @type {const} */ ([
  [null, "guest"],
  [null, "another-guest"],
  ["previous-guest", "guest"],
])) {
  test(`End Match rechecks a ${gap ? "stale" : "missing"} guest on wake with ${guestId}`, async () => {
    let requests = 0;
    const h = harness({
      read: async (attempt) => {
        if (attempt === 1) return response(snapshot({ revision: 2 }));
        return response(
          snapshot({
            revision: attempt === 2 ? 1 : attempt,
            guestId: attempt === 2 ? gap : guestId,
          }),
        );
      },
      end: async () => {
        requests++;
        return {
          ok: true,
          inviteId: "invite",
          actorUid: "host",
          rematches: { state: "ended", indices: [] },
        };
      },
    });
    await h.connect();
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    await settle();
    assert.equal(requests, 0);
    assert.equal(h.pendingEnd()?.opponentUid, "guest");
    h.instance.detachFromMatchSession();
    h.wake();
    await settle();
    assert.equal(requests, guestId === "guest" ? 1 : 0);
    assert.equal(h.pendingEnd(), null);
    assert.deepEqual(h.events.errors, []);
  });
}

for (const phase of ["metadata", "response", "reload"]) {
  test(`End Match cannot carry over to a replacement guest during ${phase}`, async () => {
    const wait = deferred();
    const initial = response(snapshot());
    const replacement = response(
      snapshot({ guestId: "new-guest", revision: 3 }),
    );
    let requests = 0;
    const end = async () => {
      requests++;
      if (phase === "response") await wait.promise;
      return {
        ok: /** @type {const} */ (true),
        inviteId: "invite",
        actorUid: "host",
        rematches: { state: /** @type {const} */ ("ended"), indices: [] },
      };
    };
    const h = harness({
      read: async (attempt) => {
        if (attempt === 2 && phase !== "response") await wait.promise;
        return attempt <= 2 ? initial : replacement;
      },
      end,
    });
    await h.connect();
    assert.equal(h.matchClient.sendEndMatchIndicator(), true);
    await settle();
    assert.equal(requests, phase === "response" ? 1 : 0);
    h.instance.detachFromMatchSession();
    const next =
      phase === "reload"
        ? harness({ initial: replacement, records: new Map(h.records), end })
        : h;
    await next.connect();
    if (phase !== "reload") wait.resolve();
    next.wake();
    await settle();
    assert.equal(requests, phase === "response" ? 1 : 0);
    assert.equal(next.pendingEnd(), null);
    assert.equal(next.matchClient.rematchSeriesEndIsIndicated(), false);
    assert.equal(next.matchClient.canSendMove("invite"), true);
    assert.deepEqual(next.events.errors, []);
    next.instance.detachFromMatchSession();
  });
}

test("auth replacement retains the original pending end without changing the new account's invite", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const pending = deferred();
  const h = harness({ end: () => pending.promise });
  await h.connect();
  clickEndMatch(h);
  await settle();
  h.sessionAuth.currentUser = sessionUser({ uid: "replacement" });
  required(pending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [] },
  });
  await settle();
  assert.ok(!h.events.ui.includes("ended"));
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), false);
  assert.equal(h.records.size, 1);
  h.pauseEnds();
  h.instance.detachFromMatchSession();
});

for (const rejected of [false, true]) {
  test(`a late ${rejected ? "failed" : "successful"} rematch proposal cannot reopen an optimistically ended series`, async () => {
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").ProposeRematchResponse>} */
    const proposal = deferred();
    /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
    const ending = deferred();
    const h = harness({
      propose: () => proposal.promise,
      end: () => ending.promise,
    });
    await h.connect();
    const context = h.context();
    h.matchClient.sendRematchProposal();
    await settle();
    assert.ok(h.events.ui.includes("proposal-request"));
    assert.equal(clickEndMatch(h), true);
    await settle();
    if (rejected) required(proposal.reject)(new Error("proposal-unavailable"));
    else
      required(proposal.resolve)({
        ok: true,
        inviteId: "invite",
        actorUid: "host",
        matchId: "invite1",
        rematches: { state: "open", indices: [1] },
        match,
      });
    await settle();
    assert.deepEqual(h.context(), context);
    assert.equal(h.events.ui.includes("proposal-created"), false);
    assert.equal(h.events.ui.includes("proposal-failed"), false);
    assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), true);
    required(ending.resolve)({
      ok: true,
      inviteId: "invite",
      actorUid: "host",
      rematches: rejected
        ? { state: "ended", indices: [] }
        : { state: "ended", indices: [1] },
    });
    await settle();
    assert.equal(h.records.size, 0);
    h.instance.detachFromMatchSession();
  });
}

test("reload keeps the pending rematch until cancellation is confirmed", async () => {
  const record = {
    loginUid: "login",
    inviteId: "invite",
    actorUid: "host",
    matchId: "invite1",
    operationId: "00000000-0000-4000-8000-000000000123",
  };
  const records = new Map([
    [
      rematchEndDeliveryStorageKey(record),
      JSON.stringify({ version: 1, record }),
    ],
  ]);
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").EndRematchResponse>} */
  const ending = deferred();
  const h = harness({
    records,
    initial: response(
      snapshot({ hostRematches: { state: "open", indices: [1] } }),
    ),
    end: () => ending.promise,
  });
  await h.connect();
  assert.equal(required(h.context()).matchId, "invite1");
  assert.equal(h.events.ui.includes("ended"), false);
  assert.ok(h.events.ui.includes("pending-rematch"));
  assert.ok(h.events.matchReads.some((value) => value.matchId === "invite1"));
  required(ending.resolve)({
    ok: true,
    inviteId: "invite",
    actorUid: "host",
    rematches: { state: "ended", indices: [1] },
  });
  await settle();
  assert.equal(records.size, 0);
  assert.equal(required(h.context()).matchId, "invite");
  assert.ok(h.events.ui.includes("ended"));
  h.instance.detachFromMatchSession();
});

for (const resume of ["retry", "reload"]) {
  test(`a legacy cancellation stays conditional on ${resume} after approval and immediate surrender`, async () => {
    const record = {
      loginUid: "login",
      inviteId: "invite",
      actorUid: "host",
      matchId: "invite1",
      operationId: crypto.randomUUID(),
    };
    const key = rematchEndDeliveryStorageKey(record);
    const records = new Map([[key, JSON.stringify({ version: 1, record })]]);
    /** @type {Parameters<GameplayApi["endRematchViaApi"]>[0][]} */
    const sends = [];
    let approved = false;
    const createClient = () =>
      harness({
        records,
        read: () =>
          response(
            snapshot({
              revision: approved ? 2 : 1,
              hostRematches: { state: "open", indices: [1] },
              guestRematches: { state: "open", indices: approved ? [1] : [] },
            }),
          ),
        readMatch: () =>
          approved ? { ...match, status: "surrendered" } : match,
        end: (request) => {
          sends.push(request);
          throw new GameplayApiError("aborted", "invite-busy");
        },
      });
    const initial = createClient();
    initial.wake();
    await settle();
    initial.pauseEnds();
    assert.deepEqual(sends, [
      {
        inviteId: record.inviteId,
        operationId: record.operationId,
        pendingMatchId: record.matchId,
      },
    ]);
    assert.equal(loggedError(initial.events.errors[0]).message, "invite-busy");
    const cancellation = { ...record, cancelPending: true };
    assert.deepEqual(initial.pendingEnd(), cancellation);
    assert.deepEqual(
      JSON.parse(required(records.get(key))).record,
      cancellation,
    );

    approved = true;
    const resumed = resume === "reload" ? createClient() : initial;
    resumed.wake();
    await settle();
    resumed.pauseEnds();
    assert.equal(sends.length, 1);
    assert.equal(records.size, 0);
    assert.equal(resumed.pendingEnd(), null);
  });
}

for (const outcome of ["playing", "completed", "superseded"]) {
  test(`a legacy end blocks proposals while verifying the previous rematch (${outcome})`, async () => {
    const record = {
      loginUid: "login",
      inviteId: "invite",
      actorUid: "host",
      matchId: "invite1",
      operationId: crypto.randomUUID(),
    };
    const records = new Map([
      [
        rematchEndDeliveryStorageKey(record),
        JSON.stringify({ version: 1, record }),
      ],
    ]);
    /** @type {Parameters<GameplayApi["endRematchViaApi"]>[0][]} */
    const sends = [];
    const verification = deferred();
    let reads = 0;
    const h = harness({
      records,
      initial: response(
        snapshot({
          hostRematches: { state: "open", indices: [1] },
          guestRematches: { state: "open", indices: [1] },
        }),
      ),
      readMatch: async (_, { matchId }) => {
        if (matchId !== record.matchId) return match;
        if (++reads === 2) await verification.promise;
        return outcome === "playing"
          ? match
          : { ...match, status: "surrendered" };
      },
      end: (request) => {
        sends.push(request);
        return {
          ok: true,
          inviteId: record.inviteId,
          actorUid: record.actorUid,
          rematches: { state: "ended", indices: [1] },
        };
      },
    });
    await h.connect();
    assert.equal(reads, 2);
    assert.equal(
      h.matchClient.sendRematchProposal(() =>
        assert.fail("unexpected waiting UI"),
      ),
      false,
    );
    assert.ok(!h.events.ui.includes("proposal-request"));
    if (outcome === "superseded") {
      const next = snapshot({
        revision: 2,
        hostRematches: { state: "open", indices: [1, 2] },
        guestRematches: { state: "open", indices: [1, 2] },
      });
      h.setResponse(response(next));
      required(h.channel()).emit(next);
      await settle();
      assert.equal(h.context()?.matchId, "invite2");
    }
    verification.resolve();
    await settle();
    assert.deepEqual(
      sends,
      outcome === "completed"
        ? [
            {
              inviteId: record.inviteId,
              operationId: record.operationId,
              approvedMatchId: record.matchId,
            },
          ]
        : [],
    );
    assert.equal(records.size, 0);
    assert.equal(
      h.matchClient.rematchSeriesEndIsIndicated(),
      outcome === "completed",
    );
    assert.deepEqual(h.events.errors, []);
    h.instance.detachFromMatchSession();
  });
}

for (const outcome of [
  "approval before sending",
  "HTTP 409",
  "confirmed close",
]) {
  test(`a restored End Match retains ${outcome} while the initial bootstrap is pending`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { metadataChannel, emit } = createMetadataFeed();
    const bootstrap = deferred();
    const beforeSend = outcome === "approval before sending";
    const closed = outcome === "confirmed close";
    const failure = new GameBootstrapApiError("http-503", 503);
    const record = {
      ...pendingEndRecord(),
      cancelPending: false,
      opponentUid: "guest",
      inviteRevision: 1,
    };
    const approved = snapshot({
      revision: 2,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [1] },
    });
    const end = t.mock.fn(async () => {
      if (closed)
        return {
          ok: /** @type {const} */ (true),
          inviteId: record.inviteId,
          actorUid: record.actorUid,
          rematches: { state: /** @type {const} */ ("ended"), indices: [] },
        };
      throw new GameplayApiError(
        "failed-precondition",
        "rematch-target-changed",
      );
    });
    const h = harness({
      records: new Map([
        [
          rematchEndDeliveryStorageKey(record),
          JSON.stringify({ version: 1, record }),
        ],
      ]),
      metadataChannel,
      end,
      async read(attempt) {
        if (attempt === 1) {
          await bootstrap.promise;
          return response();
        }
        if (attempt === 3 && beforeSend) throw failure;
        return closed || (attempt === 2 && !beforeSend)
          ? response()
          : response(approved);
      },
      readMatch: (_, { matchId }) =>
        matchId === "invite" ? { ...match, status: "surrendered" } : match,
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    assert.equal(h.context(), null);
    h.wake();
    await settle();
    assert.equal(h.pendingEnd(), null);
    bootstrap.resolve();
    await settle();
    emit(snapshot());
    t.mock.timers.tick(INVITE_METADATA_REFRESH_MS);
    await settle();
    assert.equal(h.context()?.matchId, closed ? "invite" : "invite1");
    assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), closed);
    assert.equal(end.mock.callCount(), beforeSend ? 0 : 1);
    if (beforeSend) assert.equal(loggedError(h.events.errors[0]), failure);
    assert.equal(h.events.errors.length, beforeSend ? 1 : 0);
  });
}

test("a deferred cancellation check preserves the host admitted at the same invite revision", async (t) => {
  const record = {
    ...pendingEndRecord("invite1"),
    actorUid: "guest",
    opponentUid: "host",
    inviteRevision: 1,
    cancelPending: true,
  };
  const approved = snapshot({
    revision: 2,
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  });
  const bootstrap = deferred();
  const end = t.mock.fn(() => assert.fail("unexpected End Match"));
  const h = harness({
    records: new Map([
      [
        rematchEndDeliveryStorageKey(record),
        JSON.stringify({ version: 1, record }),
      ],
    ]),
    metadataChannel: createMetadataFeed().metadataChannel,
    end,
    async read(attempt) {
      if (attempt === 1) await bootstrap.promise;
      if (attempt === 2)
        return response(approved, { role: "guest", actorUid: "guest" });
      return response(approved);
    },
  });
  t.after(() => h.instance.detachFromMatchSession());
  await h.connect();
  h.wake();
  await settle();
  assert.equal(h.pendingEnd(), null);
  assert.equal(h.context(), null);
  bootstrap.resolve();
  await settle();
  assert.equal(h.context()?.role, "host");
  assert.equal(h.context()?.actorUid, "host");
  assert.equal(h.context()?.matchId, record.matchId);
  assert.equal(h.events.bootstrapReads.length, 1);
  assert.equal(end.mock.callCount(), 0);
  assert.deepEqual(h.events.errors, []);
});

test("an authenticated wake resumes a stored end even without reopening that invite", async () => {
  const record = {
    loginUid: "login",
    inviteId: "invite",
    actorUid: "host",
    matchId: "invite",
    operationId: "00000000-0000-4000-8000-000000000124",
  };
  const records = new Map([
    [
      rematchEndDeliveryStorageKey(record),
      JSON.stringify({ version: 1, record }),
    ],
  ]);
  /** @type {{ value?: Parameters<GameplayApi["endRematchViaApi"]>[0] }} */
  const request = {};
  const h = harness({
    records,
    end: (value) => {
      request.value = value;
      return {
        ok: true,
        inviteId: "invite",
        actorUid: "host",
        rematches: { state: "ended", indices: [] },
      };
    },
  });
  h.wake();
  await settle();
  assert.equal(required(request.value).operationId, record.operationId);
  assert.equal(required(request.value).approvedMatchId, record.matchId);
  assert.equal(records.size, 0);
  assert.equal(h.events.ui.includes("ended"), false);
});

test("saved end metadata cannot discard the original move barrier after reload on another route", async () => {
  const record = pendingEndRecord("invite1");
  const records = journalWithPendingMove(record);
  const barrier = deferred();
  let endRequests = 0;
  const h = harness({
    records,
    initial: response(
      snapshot({
        hostRematches: { state: "ended", indices: [1] },
        guestRematches: { state: "open", indices: [1] },
      }),
    ),
    submitMove: async (request) => {
      assert.equal(request.matchId, "invite1");
      await barrier.promise;
      return {
        ok: true,
        inviteId: "invite",
        matchId: "invite1",
        actorUid: "host",
        outcome: "applied",
      };
    },
    end: () => {
      endRequests++;
      throw new Error("Unexpected second end request");
    },
  });
  h.wake();
  await settle();
  assert.equal(required(h.events.deliveries[0]).hasPendingMoves, true);
  await h.connect();
  assert.deepEqual(h.pendingEnd(), record);
  const delivery = required(h.events.deliveries[0]);
  const key = moveDeliveryStorageKey(delivery.scope);
  assert.ok(records.has(key));
  assert.ok(records.has(`${key}:result`));
  assert.equal(delivery.waitingForResult, false);
  barrier.resolve();
  await settle();
  assert.equal(records.size, 0);
  assert.equal(endRequests, 0);
  assert.deepEqual(h.events.errors, []);
  h.instance.detachFromMatchSession();
});

test("auth initialization and replacement preserve pending automatch operations", () => {
  const h = harness();
  h.sessionAuth.currentUser = null;
  h.operations.set("login", {
    operationId: "00000000-0000-4000-8000-000000000001",
    resolvedInviteId: "auto_pending",
    uid: "login",
    createdAtMs: 1,
    request: { emojiId: 1, aura: "none" },
  });
  const expected = structuredClone(h.operations);
  const unsubscribe = h.instance.subscribeToAuthChanges(() => {});
  for (const user of [null, { uid: "login" }, { uid: "replacement" }, null]) {
    h.authChange(user);
    assert.deepEqual(h.operations, expected);
  }
  unsubscribe();
});

for (const scenario of [
  "live",
  "loading",
  "detached",
  "navigation",
  "logout",
  "account change",
  "revocation",
  "late participant role",
]) {
  test(`invite recovery during a sign-in role lookup (${scenario})`, async (t) => {
    const lateParticipant = scenario === "late participant role";
    const switched = scenario === "account change" || lateParticipant;
    const revoked = scenario === "revocation";
    const canceled = scenario === "navigation" || scenario === "logout";
    const failure = new Error("role-unavailable");
    const role = deferred();
    const bootstrap = deferred();
    const route = {
      mode: /** @type {const} */ ("invite"),
      path: "auto_match",
      inviteId: "auto_match",
      eventId: "event",
      snapshotId: null,
      autojoin: true,
    };
    const spectator = response(snapshot({ inviteId: route.inviteId }), {
      role: "watch",
      actorUid: null,
    });
    let restarts = 0;
    const h = harness({
      initial: spectator,
      read: async () => {
        if (scenario === "loading") await bootstrap.promise;
        return spectator;
      },
      navigation: {
        getCurrentRouteState: () => route,
        readInviteRoleViaApi: async () => {
          await role.promise;
          if (lateParticipant)
            return {
              ok: true,
              inviteId: route.inviteId,
              hostId: "host",
              guestId: "guest",
              actorUid: "host",
              role: "host",
            };
          throw failure;
        },
        transition: async (target, options) => {
          assert.deepEqual(target, route);
          assert.deepEqual(options, {
            force: true,
            skipNavigation: true,
            skipAutojoin: true,
          });
          restarts++;
          h.instance.beginMatchSessionTeardown();
          h.instance.detachFromMatchSession();
          h.instance.signInIfNeededAndConnectToGame(route.inviteId, false);
        },
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    if (scenario === "loading") {
      h.instance.setupConnection(false, route);
      await settle();
    } else {
      await h.connect();
      if (scenario !== "live") h.authChange({ uid: "replacement" });
    }
    const pending = h.instance.seeIfFreshlySignedInProfileIsOneOfThePlayers();
    await settle();
    assert.equal(restarts, 0);
    if (scenario === "navigation") h.instance.beginMatchSessionTeardown();
    if (scenario === "logout") {
      Object.assign(h.sessionAuth, { isStoppedForLogout: true });
      h.authChange(null);
      Object.assign(h.sessionAuth, { isStoppedForLogout: false });
    }
    if (switched || canceled) h.authChange({ uid: "another" });
    if (revoked) {
      h.sessionAuth.signInAnonymously = async () =>
        h.authChange({ uid: "anonymous" });
      h.sessionAuth.emit(null, "session-revoked");
    }
    await settle();
    if (switched || revoked) assert.equal(restarts, 1);
    role.resolve();
    await pending;
    bootstrap.resolve();
    await settle();
    const restarted = scenario === "detached" || switched || revoked;
    assert.equal(restarts, restarted ? 1 : 0);
    if (canceled) {
      assert.equal(h.context(), null);
      assert.equal(h.counters.get("connectionObservers"), 0);
    } else {
      assert.equal(h.context()?.role, "watch");
      assert.equal(h.context()?.loginUid, h.sessionAuth.currentUser?.uid);
      assert.equal(h.events.bootstrapReads.length, restarted ? 2 : 1);
      assert.equal(h.events.ui.includes("join-request"), false);
    }
    if (canceled || switched || revoked) assert.deepEqual(h.events.errors, []);
    else assert.equal(loggedError(h.events.errors[0]), failure);
  });
}

for (const first of ["spectator", "player", "role lookup", "navigation"]) {
  test(`sign-in during invite admission when ${first} finishes first`, async (t) => {
    /** @type {PromiseWithResolvers<MetadataResponse>} */
    const bootstrap = deferred();
    /** @type {PromiseWithResolvers<Awaited<ReturnType<GameplayApi["readInviteRoleViaApi"]>>>} */
    const role = deferred();
    const route = {
      mode: /** @type {const} */ ("invite"),
      path: "invite",
      inviteId: "invite",
      eventId: "event",
      snapshotId: null,
      autojoin: false,
    };
    const spectator = response(snapshot(), { role: "watch", actorUid: null });
    let transitions = 0;
    const h = harness({
      read: (attempt) => (attempt === 1 ? bootstrap.promise : response()),
      navigation: {
        getCurrentRouteState: () => route,
        readInviteRoleViaApi: () => role.promise,
        transition: async (target, options) => {
          assert.deepEqual(target, route);
          assert.equal(options?.force, true);
          transitions++;
          h.instance.beginMatchSessionTeardown();
          h.instance.detachFromMatchSession();
          h.instance.setupConnection(false, target);
        },
      },
    });
    t.after(() => h.instance.detachFromMatchSession());
    h.instance.setupConnection(false, route);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 1);
    const signedIn = h.instance.seeIfFreshlySignedInProfileIsOneOfThePlayers();
    if (first === "navigation") {
      h.instance.beginMatchSessionTeardown();
      h.instance.detachFromMatchSession();
    }
    if (first !== "role lookup") {
      bootstrap.resolve(first === "player" ? response() : spectator);
      await settle();
      if (first === "spectator") assert.equal(h.context()?.role, "watch");
    }
    role.resolve({
      ok: true,
      inviteId: "invite",
      hostId: "host",
      guestId: "guest",
      actorUid: "host",
      role: "host",
    });
    await signedIn;
    if (first === "role lookup") bootstrap.resolve(spectator);
    await settle();
    assert.equal(
      transitions,
      first === "player" || first === "navigation" ? 0 : 1,
    );
    if (first === "navigation") assert.equal(h.context(), null);
    else {
      assert.equal(h.context()?.role, "host");
      assert.equal(h.matchClient.canSendMove("invite"), true);
    }
    assert.deepEqual(h.events.errors, []);
  });
}

for (const waiting of ["open invite", "automatch", "rematch"]) {
  test(`recovery without joining after session loss during a pending ${waiting}`, async (t) => {
    const automatch = waiting === "automatch";
    const inviteId = automatch ? "auto_match" : "invite";
    const route = {
      mode: /** @type {const} */ ("invite"),
      path: inviteId,
      inviteId,
      eventId: null,
      snapshotId: null,
      autojoin: automatch,
    };
    const initial = response(
      snapshot({
        inviteId,
        ...(waiting === "rematch"
          ? {
              hostRematches: {
                state: /** @type {const} */ ("open"),
                indices: [1],
              },
            }
          : { guestId: null }),
      }),
    );
    let transitions = 0;
    const h = harness({
      initial,
      navigation: {
        getCurrentRouteState: () => route,
        readInviteRoleViaApi: async () =>
          assert.fail("unexpected role request"),
        transition: async (target, options) => {
          assert.deepEqual(target, route);
          assert.deepEqual(options, {
            force: true,
            skipNavigation: true,
            skipAutojoin: true,
          });
          assert.equal(h.counters.get("connectionObservers"), 0);
          transitions++;
        },
      },
    });
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    assert.ok(
      h.events.ui.includes(
        waiting === "rematch" ? "pending-rematch" : "waiting",
      ),
    );
    h.sessionAuth.emit(null, "session-revoked");
    await settle();
    assert.equal(transitions, 1);
  });
}

for (const interruption of [
  "rematch switch",
  "rejected resignation",
  "guest arrival",
]) {
  test(`revocation during ${interruption} restores the paired game as a spectator`, async (t) => {
    const route = {
      mode: /** @type {const} */ ("invite"),
      path: "invite",
      inviteId: "invite",
      eventId: null,
      snapshotId: null,
      autojoin: false,
    };
    const switching = interruption === "rematch switch";
    const waiting = interruption === "guest arrival";
    const watcher = { role: /** @type {const} */ ("watch"), actorUid: null };
    const latest = switching
      ? snapshot({
          revision: 2,
          hostRematches: { state: "open", indices: [1] },
          guestRematches: { state: "open", indices: [1] },
        })
      : snapshot({ revision: 2 });
    const pending = deferred();
    const h = harness({
      async read(attempt) {
        if (attempt === 1)
          return waiting
            ? response(snapshot({ guestId: null }), watcher)
            : response();
        if (attempt === 2) {
          await pending.promise;
          return response(latest);
        }
        return response(latest, watcher);
      },
      surrender() {
        throw new Error("unavailable");
      },
      navigation: {
        getCurrentRouteState: () => route,
        readInviteRoleViaApi: async () =>
          assert.fail("unexpected role request"),
        transition: async (target, options) => {
          assert.deepEqual(target, route);
          assert.deepEqual(options, {
            force: true,
            skipNavigation: true,
            skipAutojoin: true,
          });
          h.instance.detachFromMatchSession();
          h.instance.signInIfNeededAndConnectToGame(route.inviteId, false);
        },
      },
    });
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    t.after(() => h.instance.detachFromMatchSession());
    h.sessionAuth.signInAnonymously = async () => h.authChange({ uid: "new" });
    await h.connect();
    if (switching || waiting) required(h.channel()).emit(latest);
    else assert.equal(h.matchClient.surrender(), true);
    await settle();
    assert.equal(h.events.bootstrapReads.length, 2);
    h.sessionAuth.emit(null, "session-revoked");
    pending.resolve();
    await settle();
    assert.equal(h.events.bootstrapReads[1]?.signal?.aborted, true);
    assert.equal(h.events.bootstrapReads.length, 3);
    assert.equal(h.context()?.loginUid, "new");
    assert.equal(h.context()?.matchId, switching ? "invite1" : "invite");
    assert.equal(h.context()?.role, "watch");
    assert.ok(!h.events.ui.includes("join-request"));
    assert.ok(!h.events.ui.includes("load-failed"));
  });
}

for (const change of [
  "another tab cleared the session",
  "revoked during bootstrap",
  "replacement already loading",
]) {
  test(`invite recovery avoids a second sign-in when ${change}`, async (t) => {
    const route = {
      mode: /** @type {const} */ ("invite"),
      path: "invite",
      inviteId: "invite",
      eventId: null,
      snapshotId: null,
      autojoin: false,
    };
    const read = deferred();
    let transitions = 0;
    const h = harness({
      read: async (attempt) => {
        if (change === "revoked during bootstrap" || attempt > 1)
          await read.promise;
        return response();
      },
      navigation: {
        getCurrentRouteState: () => route,
        readInviteRoleViaApi: async () =>
          assert.fail("unexpected role request"),
        transition: async () => {
          transitions++;
        },
      },
    });
    t.after(h.instance.subscribeToAuthChanges(() => {}));
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const replacing = change === "replacement already loading";
    if (replacing) {
      h.authChange({ uid: "replacement" });
      h.instance.connectToGame("replacement", route.inviteId, false);
    } else if (change === "revoked during bootstrap") {
      h.sessionAuth.emit(null, "session-revoked");
    } else h.authChange(null);
    await settle();
    read.resolve();
    await settle();
    assert.equal(transitions, 0);
    assert.equal(
      h.events.ui.filter((event) => event === "load-failed").length,
      replacing ? 0 : 1,
    );
    assert.equal(h.context()?.loginUid, replacing ? "replacement" : undefined);
  });
}

test("auth replacement tears down host and spectator metadata resources before callbacks", async () => {
  for (const viewer of /** @type {Partial<Viewer>[]} */ ([
    { role: "host", actorUid: "host" },
    { role: "watch", actorUid: null },
  ])) {
    const h = harness({ initial: response(snapshot(), viewer) });
    await h.connect();
    const channel = h.channel();
    const wagerChannel = h.wagerChannel();
    assert.equal(
      h.matchClient.getRematchSeriesDescriptor()?.inviteId,
      "invite",
    );
    const unsubscribe = h.instance.subscribeToAuthChanges(() => {
      assert.equal(h.context(), null);
      assert.equal(h.matchClient.getRematchSeriesDescriptor(), null);
      assert.equal(required(channel).signal.aborted, true);
      assert.equal(required(wagerChannel).signal.aborted, true);
    });
    h.authChange({ uid: "replacement" });
    assert.equal(required(channel).stops, 1);
    assert.equal(required(wagerChannel).stops, 1);
    assert.equal(h.counters.get("connectionObservers"), 0);
    required(channel).emit(
      snapshot({ revision: 2, hostRematches: { state: "open", indices: [1] } }),
    );
    assert.equal(h.context(), null);
    assert.equal(h.matchClient.getRematchSeriesDescriptor(), null);
    if (viewer.role === "host") assertPausedDelivery(h.events.errors);
    else assert.deepEqual(h.events.errors, []);
    unsubscribe();
    h.instance.detachFromMatchSession();
  }
});

const wagerSnapshot = (
  /** @type {number} */ revision,
  wagers = {},
  inviteId = "invite",
) => ({
  inviteId,
  revision,
  wagers,
});
const proposalState = (/** @type {number} */ count) =>
  wagerRecord({
    proposals: { host: { material: "dust", count, createdAt: 1 } },
    proposedBy: { host: true },
  });

test("empty Worker wager bootstrap clears the displayed match without any legacy wager read", async () => {
  const h = harness({ wagers: {} });
  await h.connect();
  assert.equal(h.wager(), null);
  assert.deepEqual(h.events.wagerStates.at(-1), {
    matchId: "invite",
    state: null,
  });
  assert.deepEqual(
    h.events.wagerReads.map((read) => read.inviteId),
    ["invite"],
  );
  h.instance.detachFromMatchSession();
  assert.equal(required(h.wagerChannel()).signal.aborted, true);
  assert.equal(h.counters.get("connectionObservers"), 0);
});

test("detaching during wager bootstrap aborts the read and drops its late response", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-wagers").ReadInviteWagersResponse>} */
  const pending = deferred();
  const h = harness({ readWagers: () => pending.promise });
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.wagerReads.length, 1);
  h.instance.detachFromMatchSession();
  assert.equal(required(required(h.events.wagerReads[0]).signal).aborted, true);
  required(pending.resolve)({ ok: true, snapshot: wagerSnapshot(2) });
  await settle();
  assert.equal(h.context(), null);
  assert.equal(h.events.wagerChannels.length, 1);
});

test("account replacement during wager bootstrap never publishes the old account snapshot", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-wagers").ReadInviteWagersResponse>} */
  const pending = deferred();
  const h = harness({ readWagers: () => pending.promise });
  const unsubscribe = h.instance.subscribeToAuthChanges(() => {});
  h.instance.connectToGame("login", "invite", false);
  await settle();
  h.authChange({ uid: "replacement" });
  assert.equal(required(required(h.events.wagerReads[0]).signal).aborted, true);
  required(pending.resolve)({ ok: true, snapshot: wagerSnapshot(2) });
  await settle();
  assert.equal(h.wager(), null);
  assert.equal(h.authClient.isCurrentAuthUser("login"), false);
  assert.equal(h.events.wagerChannels.length, 1);
  assert.ok(h.events.wagerStates.every(({ state }) => state === null));
  unsubscribe();
});

test("invite-wide wager snapshots update historical selection and empty snapshots clear it", async (t) => {
  const h = harness({
    wagers: { invite: proposalState(1), invite1: proposalState(2) },
  });
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  h.wagerClient.setWagerViewMatchId("invite1");
  assert.equal(
    required(
      required(required(required(h.events.wagerStates.at(-1)).state).proposals)
        .host,
    ).count,
    2,
  );
  required(h.wagerChannel()).emit(
    wagerSnapshot(2, { invite: proposalState(3), invite1: proposalState(4) }),
  );
  assert.equal(required(h.context()).matchId, "invite");
  assert.deepEqual(h.events.wagerStates.at(-1), {
    matchId: "invite1",
    state: proposalState(4),
  });
  assert.equal(h.events.frozenRefreshes, 2);
  required(h.wagerChannel()).emit(wagerSnapshot(3));
  assert.deepEqual(h.events.wagerStates.at(-1), {
    matchId: "invite1",
    state: null,
  });
  assert.equal(h.wager(), null);
  h.instance.detachFromMatchSession();
});

test("an archive wager survives same-invite reconnect but not a full detach", async (t) => {
  const rematches = { state: /** @type {const} */ ("open"), indices: [1] };
  const wagers = { invite: proposalState(7), invite1: proposalState(3) };
  const h = harness({
    initial: response(
      snapshot({ hostRematches: rematches, guestRematches: rematches }),
    ),
    wagers,
  });
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  assert.equal(h.context()?.matchId, "invite1");
  h.wagerClient.setWagerViewMatchId("invite");
  h.events.wagerStates.length = 0;
  await h.connect();
  assert.deepEqual(h.wager(), wagers.invite);
  assert.ok(h.events.wagerStates.every(({ matchId }) => matchId === "invite"));
  h.wagerClient.setWagerViewMatchId(null);
  assert.deepEqual(h.wager(), wagers.invite1);
  h.wagerClient.setWagerViewMatchId("invite");
  h.instance.detachFromMatchSession();
  assert.equal(h.wager(), null);
});

test("internal-only revisions refresh frozen balances while duplicate and older snapshots do not", async (t) => {
  const wagers = { invite: proposalState(1) };
  const h = harness({ wagers });
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  required(h.wagerChannel()).emit(wagerSnapshot(2, wagers));
  required(h.wagerChannel()).emit(wagerSnapshot(2, wagers));
  required(h.wagerChannel()).emit(wagerSnapshot(1), "http");
  assert.equal(h.events.frozenRefreshes, 2);
  assert.deepEqual(h.wager(), wagers.invite);
  assert.equal(
    h.events.ui.filter((event) => event === "wagers-known").length,
    2,
  );
  h.instance.detachFromMatchSession();
});

test("a stale HTTP response cannot replace a newer socket snapshot", async (t) => {
  const h = harness();
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  required(h.wagerChannel()).emit(
    wagerSnapshot(4, { invite: proposalState(4) }),
  );
  required(h.wagerChannel()).emit(
    wagerSnapshot(3, { invite: proposalState(3) }),
    "http",
  );
  assert.deepEqual(h.wager(), proposalState(4));
  assert.equal(h.events.frozenRefreshes, 2);
  h.instance.detachFromMatchSession();
});

/** @param {import("node:test").TestContext} t */
async function runWagerRetries(t) {
  for (let i = 0; i < 2; i++) {
    await settle();
    t.mock.timers.runAll();
  }
}

function delayedWager(wagers = {}) {
  /** @type {PromiseWithResolvers<import("@mons/shared/wagers").WagerProposalSendResponse>} */
  const pending = deferred();
  const h = harness({ wagers, sendWager: () => pending.promise });
  return {
    ...h,
    finish(fails = false) {
      if (fails) pending.reject(new Error("mutation-failed"));
      else pending.resolve({ ok: true, count: 9 });
    },
  };
}

test("a deferred result blocks all wager mutations including a submission awaiting authentication", async (t) => {
  const h = harness({ wagers: {} });
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  const requested = h.wagerClient.sendWagerProposal("dust", 1);
  required(h.board()).confirmTimerClaim();
  const results = await Promise.all([
    requested,
    h.wagerClient.sendWagerProposal("dust", 1),
    h.wagerClient.acceptWagerProposal(1),
    h.wagerClient.declineWagerProposal(),
    h.wagerClient.cancelWagerProposal(),
  ]);
  for (const result of results) assert.deepEqual(result, { ok: false });
  assert.equal(h.wager(), null);
  assert.equal(required(h.wagerChannel()).needsRefresh(), false);
});

test("mutation generations protect optimistic state and reconcile only a fresh authoritative HTTP snapshot", async (t) => {
  const wagers = { invite: proposalState(1) };
  const h = delayedWager(wagers);
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  const channel = required(h.wagerChannel());
  const beforeMutation = required(channel.dependencies.captureGeneration)();
  const mutation = h.wagerClient.sendWagerProposal("dust", 9);
  await settle();
  assert.deepEqual(wagers.invite, proposalState(1));
  channel.emit(wagerSnapshot(2, { invite: proposalState(2) }));
  assert.equal(h.wager()?.proposals?.host?.count, 9);
  h.finish();
  await mutation;
  assert.equal(channel.refreshes, 1);
  channel.emit(
    wagerSnapshot(2, { invite: proposalState(2) }),
    "http",
    beforeMutation,
  );
  channel.emit(wagerSnapshot(3, { invite: proposalState(3) }));
  channel.emit(wagerSnapshot(2, { invite: proposalState(2) }), "http");
  assert.equal(h.wager()?.proposals?.host?.count, 9);
  assert.equal(channel.needsRefresh(), true);
  channel.emit(wagerSnapshot(3, { invite: proposalState(3) }), "http");
  assert.deepEqual(h.wager(), proposalState(3));
  assert.equal(channel.needsRefresh(), false);
  h.instance.detachFromMatchSession();
});

test("successful and failed mutations both reconcile optimistic changes at the same canonical revision", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const fails of [false, true]) {
    const h = delayedWager();
    await h.connect();
    const channel = required(h.wagerChannel());
    const mutation = h.wagerClient.sendWagerProposal("dust", 9);
    const completion = fails
      ? assert.rejects(mutation, /mutation-failed/)
      : mutation;
    await settle();
    assert.equal(h.wager()?.proposals?.host?.count, 9);
    assert.equal(channel.refreshes, 0);
    assert.equal(channel.needsRefresh(), true);
    h.finish(fails);
    if (fails) await runWagerRetries(t);
    await completion;
    assert.equal(channel.refreshes, 1);
    channel.emit(wagerSnapshot(1), "http");
    assert.equal(channel.needsRefresh(), false);
    assert.equal(h.wager(), null);
    h.instance.detachFromMatchSession();
  }
});

const settledWager = wagerRecord({
  state: "settled",
  resolved: {
    material: "dust",
    count: 3,
    total: 6,
    winnerId: "guest",
    loserId: "host",
    resolvedAt: 200,
  },
});

test("a payout received during a proposal waits for reconciliation after the proposal finishes", async (t) => {
  const h = delayedWager();
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  const channel = required(h.wagerChannel());
  const proposal = h.wagerClient.sendWagerProposal("dust", 9);
  await settle();
  const payout = wagerSnapshot(2, { invite: settledWager });
  channel.emit(payout);
  assert.equal(h.wager()?.proposals?.host?.count, 9);
  h.finish();
  await proposal;
  assert.equal(channel.refreshes, 1);
  channel.emit(wagerSnapshot(1), "http");
  assert.equal(h.wager()?.proposals?.host?.count, 9);
  channel.emit(payout, "http");
  assert.deepEqual(h.wager(), settledWager);
  h.instance.detachFromMatchSession();
});

test("a rematch refreshes its channel when a prior proposal finishes and keeps the payout in history", async (t) => {
  const h = delayedWager({
    invite: proposalState(1),
    invite1: proposalState(2),
  });
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  const oldChannel = required(h.wagerChannel());
  const proposal = h.wagerClient.sendWagerProposal("dust", 9);
  await settle();
  assert.equal(oldChannel.needsRefresh(), true);
  h.matchClient.sendRematchProposal();
  await settle();
  assert.equal(oldChannel.stops, 1);
  assert.equal(required(h.context()).matchId, "invite1");
  assert.deepEqual(h.events.wagerStates.at(-1), {
    matchId: "invite1",
    state: proposalState(2),
  });
  oldChannel.emit(wagerSnapshot(8));
  assert.deepEqual(h.wager(), proposalState(2));
  h.finish();
  await proposal;
  assert.equal(oldChannel.refreshes, 0);
  assert.equal(required(h.wagerChannel()).refreshes, 1);
  required(h.wagerChannel()).emit(
    wagerSnapshot(2, { invite: settledWager, invite1: proposalState(2) }),
    "http",
  );
  assert.deepEqual(h.wager(), proposalState(2));
  h.wagerClient.setWagerViewMatchId("invite");
  assert.deepEqual(h.wager(), settledWager);
  h.instance.detachFromMatchSession();
  assert.equal(h.counters.get("connectionObservers"), 0);
});

test("a replaced connection ignores late callbacks from every channel after the same user returns", async (t) => {
  const h = harness({ wagers: { invite: proposalState(1) } });
  const unsubscribe = h.instance.subscribeToAuthChanges(() => {});
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  const old = {
    metadata: required(h.channel()),
    wagers: required(h.wagerChannel()),
    reactions: required(h.events.reactions.at(-1)),
    matches: required(h.events.matches.at(-1)),
  };
  h.authChange({ uid: "other" });
  h.authChange({ uid: "login" });
  assert.equal(h.context(), null);
  for (const channel of Object.values(old)) assert.equal(channel.stops, 1);
  const notify = () => {
    old.metadata.emit(
      snapshot({ revision: 8, hostRematches: { state: "ended", indices: [] } }),
    );
    old.matches.options.onSnapshot({
      ...required(old.matches.options.initialSnapshot),
      revision: 8,
    });
    old.wagers.emit(wagerSnapshot(8));
    old.reactions.options.onInitialSnapshot({});
    old.reactions.options.onError(new Error("stale-reaction-error"));
  };
  const effects = () => ({
    updates: h.events.updates.length,
    states: h.events.wagerStates.length,
    ui: h.events.ui.slice(),
    reads: h.events.bootstrapReads.length,
    errors: h.events.errors.length,
  });
  const detached = effects();
  notify();
  await settle();
  assert.deepEqual(effects(), detached);
  assert.equal(h.context(), null);
  assertPausedDelivery(h.events.errors);
  await h.connect();
  const connected = effects();
  notify();
  await settle();
  assert.deepEqual(effects(), connected);
  assert.equal(h.matchClient.rematchSeriesEndIsIndicated(), false);
  assert.deepEqual(h.wager(), proposalState(1));
  required(h.events.reactions.at(-1)).options.onInitialSnapshot({});
  assert.equal(h.events.ui.at(-1), "reaction-recovery");
  unsubscribe();
  h.instance.detachFromMatchSession();
  assert.equal(h.counters.get("connectionObservers"), 0);
});

test("a stale in-flight match snapshot cannot undo a confirmed surrender", async () => {
  /** @type {PromiseWithResolvers<import("@mons/shared/game-sessions").GameSessionMatch | null>} */
  const pendingRead = deferred();
  const h = harness({
    readMatch: (/** @type {number} */ attempt) =>
      attempt === 1 ? { ...match } : pendingRead.promise,
  });
  await h.connect();
  h.instance.connectToGame("login", "invite", false);
  await settle();
  assert.equal(h.events.matchReads.length, 2);
  assert.equal(h.matchClient.surrender(), true);
  await settle();
  assert.equal(h.events.surrenders.length, 1);
  pendingRead.resolve({ ...match, status: "active" });
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(required(h.currentMatch()).status, "surrendered");
  assert.equal(
    required(h.events.recoveredMatches.at(-1)).status,
    "surrendered",
  );
  h.instance.detachFromMatchSession();
});

for (const [kind, update] of Object.entries({
  "partial data": { guestMatch: null },
  "older data": { revision: 1 },
  "a disputed score": { ...canonicalScoreMatchPair(), revision: 1 },
})) {
  test(`a confirmed surrender survives a reconnect with ${kind} and a pre-surrender refresh`, async (t) => {
    const h = harness({
      initial: response(snapshot({ revision: 2 })),
      readMatch: () => ({ ...confirmed }),
    });
    t.after(() => h.instance.detachFromMatchSession());
    await h.connect();
    const before = required(
      required(h.events.matches[0]).options.initialSnapshot,
    );
    const pending = deferred();
    const services = h.services;
    const bootstrap = services.readGameBootstrapViaApi;
    services.readGameBootstrapViaApi = async (...args) => {
      const value = await bootstrap(...args);
      await pending.promise;
      assert.ok(!("schemaVersion" in value.match));
      return { ...value, match: { ...value.match, ...update } };
    };
    await h.connect();
    assert.equal(h.events.bootstrapReads.length, 2);
    assert.equal(h.matchClient.surrender(), true);
    await h.matchClient.finishMatch();
    pending.resolve();
    await settle();
    assert.equal(h.events.matches.length, 2);
    assert.equal(
      h.matchClient.isAwaitingMatchResult(),
      kind === "a disputed score",
    );
    required(h.events.matches[1]).options.onSnapshot(before);
    assert.equal(h.matchClient.isAwaitingMatchResult(), false);
    assert.equal(h.matchClient.canSendMove("invite"), false);
    assert.equal(h.currentMatch()?.status, "surrendered");
    assert.equal(before.hostMatch?.status, "active");
    assert.deepEqual(h.events.errors, []);
  });
}

test("confirmed surrender hydration is restricted to its original login and match", async () => {
  for (const changed of ["login", "invite", "match", "actor"]) {
    const h = harness();
    await h.connect();
    assert.equal(h.matchClient.surrender(), true);
    await settle();
    assert.equal(h.events.surrenders.length, 1);
    assert.equal(h.currentMatch()?.status, "surrendered");
    const uid = changed === "login" ? "other" : "login";
    const inviteId = changed === "invite" ? "other" : "invite";
    const rematches = {
      state: /** @type {const} */ ("open"),
      indices: changed === "match" ? [1] : [],
    };
    const role = changed === "actor" ? "guest" : "host";
    h.setResponse(
      response(
        snapshot({
          inviteId,
          revision: 2,
          hostRematches: rematches,
          guestRematches: rematches,
        }),
        { role, actorUid: role },
      ),
    );
    if (changed === "login") h.authChange({ uid });
    h.instance.connectToGame(uid, inviteId, false);
    await settle();
    assert.deepEqual(h.events.errors, []);
    assert.equal(h.events.recoveredMatches.length, 2);
    assert.equal(required(h.currentMatch()).status, "active");
    assert.equal(required(h.events.recoveredMatches.at(-1)).status, "active");
    h.instance.detachFromMatchSession();
  }
});

test("reconnect keeps the latest wager snapshot received while metadata bootstrap is pending", async (t) => {
  /** @type {PromiseWithResolvers<import("@mons/shared/invite-metadata").ReadInviteMetadataResponse>} */
  const pending = deferred();
  const h = harness({
    read: (/** @type {number} */ attempt) =>
      attempt === 1 ? response() : pending.promise,
  });
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  h.instance.connectToGame("login", "invite", false);
  required(h.wagerChannel()).emit(
    wagerSnapshot(3, { invite: proposalState(3) }),
  );
  required(pending.resolve)(response());
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.deepEqual(h.wager(), proposalState(3));
  assert.equal(h.events.wagerReads.length, 2);
  h.instance.detachFromMatchSession();
});

test("same-invite reconnect preserves pending wager mutations and reconciles after completion", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const fails of [false, true]) {
    const h = delayedWager();
    await h.connect();
    const mutation = h.wagerClient.sendWagerProposal("dust", 9);
    await settle();
    const oldContext = h.context();
    const oldChannel = required(h.wagerChannel());
    h.instance.connectToGame("login", "invite", false);
    await settle();
    assert.deepEqual(h.events.errors, []);
    assert.notEqual(h.context()?.contextId, oldContext?.contextId);
    assert.equal(oldChannel.stops, 1);
    const channel = required(h.wagerChannel());
    const beforeCompletion = required(channel.dependencies.captureGeneration)();
    channel.emit(wagerSnapshot(1), "http");
    assert.equal(h.wager()?.proposals?.host?.count, 9);
    h.finish(fails);
    if (fails) await runWagerRetries(t);
    await mutation;
    assert.equal(oldChannel.refreshes, 0);
    assert.equal(channel.refreshes, 1);
    assert.ok(
      required(channel.dependencies.captureGeneration)() > beforeCompletion,
    );
    channel.emit(wagerSnapshot(1), "http", beforeCompletion);
    assert.equal(h.wager()?.proposals?.host?.count, 9);
    assert.equal(channel.needsRefresh(), true);
    channel.emit(wagerSnapshot(1), "http");
    assert.equal(h.wager(), null);
    assert.equal(channel.needsRefresh(), false);
    h.instance.detachFromMatchSession();
    assert.equal(h.counters.get("connectionObservers"), 0);
  }
});

test("an account switch invalidates old wager tickets even if that account reconnects again", async () => {
  const h = delayedWager();
  await h.connect();
  const unsubscribe = h.instance.subscribeToAuthChanges(() => {});
  const mutation = h.wagerClient.sendWagerProposal("dust", 9);
  await settle();
  const oldChannel = required(h.wagerChannel());
  assert.equal(h.wager()?.proposals?.host?.count, 9);
  h.authChange({ uid: "replacement" });
  assert.equal(oldChannel.stops, 1);
  h.authChange({ uid: "login" });
  assertPausedDelivery(h.events.errors);
  await h.connect();
  const channel = required(h.wagerChannel());
  assert.equal(h.wager(), null);
  h.finish();
  await mutation;
  assert.equal(channel.refreshes, 0);
  assert.equal(h.wager(), null);
  unsubscribe();
  h.instance.detachFromMatchSession();
});

test("a failed proposal cannot restore a previous account's live or historical wagers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const wagers = { invite: proposalState(1), invite1: proposalState(3) };
  const h = delayedWager(wagers);
  t.after(() => h.instance.detachFromMatchSession());
  t.after(
    h.instance.subscribeToAuthChanges(() => assert.equal(h.wager(), null)),
  );
  await h.connect();
  const mutation = h.wagerClient.sendWagerProposal("dust", 9);
  await settle();
  const channel = required(h.wagerChannel());
  channel.emit(wagerSnapshot(5, wagers));
  assert.equal(h.wager()?.proposals?.host?.count, 9);
  h.authChange({ uid: "replacement" });
  h.wagerClient.setWagerViewMatchId("invite1");
  assert.equal(h.wager(), null);
  h.finish(true);
  await runWagerRetries(t);
  assert.deepEqual(await mutation, { ok: false });
  assert.equal(channel.refreshes, 0);
  assert.equal(h.wager(), null);
  h.authChange({ uid: "login" });
  await h.connect();
  assert.deepEqual(h.wager(), wagers.invite);
  assert.equal(required(h.wagerChannel()).needsRefresh(), false);
});

test("a stale payout cannot modify another invite even with a matching match ID", async (t) => {
  const rematches = { state: /** @type {const} */ ("open"), indices: [1] };
  const agreed = wagerRecord({
    state: "agreed",
    agreed: {
      material: "dust",
      count: 3,
      total: 6,
      proposerId: "host",
      accepterId: "guest",
      acceptedAt: 1,
    },
  });
  const h = harness({
    initial: response(
      snapshot({ hostRematches: rematches, guestRematches: rematches }),
    ),
    wagers: { invite1: agreed },
  });
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  assert.equal(h.context()?.matchId, "invite1");
  const oldChannel = required(h.wagerChannel());
  h.setResponse(response(snapshot({ inviteId: "invite1" })));
  h.instance.connectToGame("login", "invite1", false);
  await settle();
  assert.equal(h.context()?.inviteId, "invite1");
  assert.equal(h.context()?.matchId, "invite1");
  const oldPayout = wagerSnapshot(2, { invite1: settledWager });
  oldChannel.emit(oldPayout);
  required(h.wagerChannel()).emit(oldPayout);
  assert.deepEqual(h.wager(), agreed);
  required(h.wagerChannel()).emit(
    wagerSnapshot(2, { invite1: settledWager }, "invite1"),
  );
  assert.deepEqual(h.wager(), settledWager);
  h.instance.detachFromMatchSession();
});

for (const action of ["detach", "account switch", "session loss"]) {
  test(`a wager channel stop failure allows cleanup to finish on ${action}`, async (t) => {
    const h = harness();
    let notified = false;
    t.after(h.instance.subscribeToAuthChanges(() => (notified = true)));
    await h.connect();
    const channel = required(h.wagerChannel());
    const failure = new Error("wager-stop-failed");
    const stop = t.mock.method(channel, "stop", () => {
      throw failure;
    });
    if (action === "detach") {
      h.instance.detachFromMatchSession();
    } else {
      h.authChange(action === "account switch" ? { uid: "replacement" } : null);
      assert.equal(notified, true);
    }
    assert.equal(h.wager(), null);
    assert.equal(h.context(), null);
    assert.equal(h.counters.get("connectionObservers"), 0);
    const states = h.events.wagerStates.length;
    channel.emit(wagerSnapshot(9));
    assert.equal(h.events.wagerStates.length, states);
    h.instance.detachFromMatchSession();
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(h.counters.get("connectionObservers"), 0);
    assert.equal(loggedError(h.events.errors.at(-1)), failure);
  });
}

test("detaching invalidates pending mutation completion and stale channel callbacks without observer leaks", async (t) => {
  const h = delayedWager();
  t.after(() => h.instance.detachFromProfileSession());
  await h.connect();
  const mutation = h.wagerClient.sendWagerProposal("dust", 9);
  await settle();
  assert.equal(h.wager()?.proposals?.host?.count, 9);
  const channel = required(h.wagerChannel());
  h.instance.detachFromMatchSession();
  const states = h.events.wagerStates.length;
  h.finish();
  await mutation;
  channel.emit(wagerSnapshot(9));
  assert.equal(h.matchClient.getRematchSeriesDescriptor(), null);
  assert.equal(channel.refreshes, 0);
  assert.equal(channel.stops, 1);
  assert.equal(h.events.wagerStates.length, states);
  assert.equal(h.counters.get("connectionObservers"), 0);
});

test("a replacement account reconnecting to the same invite bootstraps its own canonical wager snapshot", async () => {
  const h = delayedWager();
  await h.connect();
  const mutation = h.wagerClient.sendWagerProposal("dust", 9);
  await settle();
  assert.equal(h.wager()?.proposals?.host?.count, 9);
  h.sessionAuth.currentUser = sessionUser({ uid: "replacement" });
  h.instance.connectToGame("replacement", "invite", false);
  await settle();
  assert.deepEqual(h.events.errors, []);
  assert.equal(required(h.context()).loginUid, "replacement");
  assert.equal(h.events.wagerReads.length, 2);
  assert.equal(h.wager(), null);
  h.finish();
  await mutation;
  assert.equal(required(h.wagerChannel()).refreshes, 0);
  assert.equal(h.wager(), null);
  h.instance.detachFromMatchSession();
});
