import { confirmBalance } from "./fixtures/inventory.ts";
import { required } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  createWagerClientHarness,
  deferred,
  emptyMaterials,
  flush,
} from "./wagerClientHarness.mjs";

/** @typedef {import("@mons/shared/invite-wagers").PublicMatchWagerState} PublicState */
/** @param {number} [count] @param {import("@mons/shared/mining").MiningMaterialName} [material] @returns {import("@mons/shared/invite-wagers").PublicWagerProposal} */
const proposal = (count = 3, material = "dust") => ({
  material,
  count,
  createdAt: 10,
});
const ownProposal = {
  proposals: { actor: proposal() },
  proposedBy: { actor: true },
};
const opponentProposal = {
  proposals: { opponent: proposal() },
  proposedBy: { opponent: true },
};

/**
 * @param {test.TestContext} t
 * @param {Partial<PublicState> | null} [state]
 * @param {Partial<typeof emptyMaterials>} [frozen]
 */
function harness(t, state = null, frozen = {}) {
  const h = createWagerClientHarness();
  h.dependencies.api.readWagerFrozenViaApi = async ({ playerUid }) => ({
    ok: true,
    playerUid,
    revision: 1,
    frozen: { ...emptyMaterials, ...frozen },
  });
  h.observe(
    state
      ? {
          finished: {
            schemaVersion: 1,
            state: "proposed",
            proposals: {},
            proposedBy: Object.fromEntries(
              Object.keys(state.proposals ?? {}).map((actor) => [actor, true]),
            ),
            agreed: null,
            resolved: null,
            blocked: null,
            ...state,
          },
        }
      : {},
  );
  if (state) {
    /** @type {import("../src/connection/wagerClient.ts").WagerClient["setLocalWagerState"]} */
    const seedLocalState = Reflect.get(h.client, "setLocalWagerState").bind(
      h.client,
    );
    seedLocalState(state);
  }
  h.client.observeMiningFrozen("actor");
  t.after(h.stop);
  return h;
}

for (const [action, state, refresh] of /** @type {const} */ ([
  ["send", null, false],
  ["accept", opponentProposal, true],
  ["cancel", ownProposal, true],
  ["decline", opponentProposal, false],
])) {
  test(`a result during ${refresh ? "token refresh" : "authentication"} stops wager ${action} and rolls back its preview`, async (t) => {
    const dust = action === "cancel" ? 3 : 0;
    const h = harness(t, state, { dust });
    confirmBalance(h.dependencies.inventory, { ...emptyMaterials, dust });
    const api = await import("../src/services/gameplayApi.ts");
    const endpoint = /** @type {const} */ (`${action}WagerProposalViaApi`);
    Object.assign(h.dependencies.api, { [endpoint]: api[endpoint] });
    const request = t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(null, { status: 401 }),
    );
    const token = deferred();
    let waiting = false;
    t.mock.method(
      required(h.session.auth.currentUser),
      "getIdToken",
      async (force = false) => {
        if (force === refresh) {
          waiting = true;
          await token.promise;
        }
        return "token";
      },
    );
    const result =
      action === "send"
        ? h.client.sendWagerProposal("dust", 3)
        : action === "accept"
          ? h.client.acceptWagerProposal(3)
          : h.client[`${action}WagerProposal`]();
    await flush();
    assert.equal(waiting, true);
    assert.notDeepEqual(h.dependencies.wagerStore.getWagerState(), state);
    h.dependencies.requireWritableContext = () => null;
    token.resolve();
    assert.deepEqual(await result, { ok: false });
    assert.equal(request.mock.callCount(), refresh ? 1 : 0);
    assert.deepEqual(h.dependencies.wagerStore.getWagerState(), state);
    assert.equal(h.dependencies.inventory.read().frozen.dust, dust);
    assert.equal(required(h.events.channels[0]).refreshes, 1);
  });
}

test("an already sent wager still applies the accepted count after a result", async (t) => {
  const h = harness(t);
  h.dependencies.api.sendWagerProposalViaApi = (
    await import("../src/services/gameplayApi.ts")
  ).sendWagerProposalViaApi;
  const request = t.mock.method(globalThis, "fetch", async () => {
    h.dependencies.requireWritableContext = () => null;
    return Response.json({ ok: true, count: 2 });
  });
  assert.deepEqual(await h.client.sendWagerProposal("dust", 3), {
    ok: true,
    count: 2,
  });
  assert.equal(request.mock.callCount(), 1);
  assert.equal(h.dependencies.inventory.read().frozen.dust, 2);
});

test("sending clamps the optimistic amount and applies the confirmed count", async (t) => {
  const h = harness(t);
  /** @type {PromiseWithResolvers<import("@mons/shared/wagers").WagerProposalSendResponse>} */
  const pending = deferred();
  /** @type {(import("@mons/shared/wagers").WagerProposalSendRequest)[]} */
  const requests = [];
  h.dependencies.api.sendWagerProposalViaApi = async (request) => {
    requests.push(request);
    return pending.promise;
  };
  const result = h.client.sendWagerProposal("dust", 20);
  await flush();
  assert.equal(
    required(
      required(required(h.dependencies.wagerStore.getWagerState()).proposals)
        .actor,
    ).count,
    8,
  );
  assert.equal(h.dependencies.inventory.read().frozen.dust, 8);
  assert.equal(h.client.hasConfirmedSnapshot(), false);
  assert.deepEqual(requests, [
    { inviteId: "invite", matchId: "finished", material: "dust", count: 20 },
  ]);
  pending.resolve({ ok: true, count: 5 });
  assert.deepEqual(await result, { ok: true, count: 5 });
  assert.equal(
    required(
      required(required(h.dependencies.wagerStore.getWagerState()).proposals)
        .actor,
    ).count,
    5,
  );
  assert.equal(h.dependencies.inventory.read().frozen.dust, 5);
  assert.equal(required(h.events.channels[0]).refreshes, 1);
});

test("a send that agrees with the opponent publishes the agreement and corrected reservation", async (t) => {
  const h = harness(t, opponentProposal);
  /** @type {import("@mons/shared/wagers").WagerAgreement} */
  const agreement = {
    material: "dust",
    count: 2,
    total: 4,
    proposerId: "opponent",
    accepterId: "actor",
    acceptedAt: 200,
  };
  h.dependencies.api.sendWagerProposalViaApi = async () => ({
    ok: true,
    count: 2,
    agreed: agreement,
  });
  await h.client.sendWagerProposal("dust", 4);
  assert.deepEqual(
    required(h.dependencies.wagerStore.getWagerState()).agreed,
    agreement,
  );
  assert.equal(
    required(h.dependencies.wagerStore.getWagerState()).proposals,
    undefined,
  );
  assert.equal(h.dependencies.inventory.read().frozen.dust, 2);
});

for (const rejected of [false, true]) {
  test(`a ${rejected ? "rejected" : "refused"} proposal restores state and reservation`, async (t) => {
    const h = harness(t);
    /** @type {PromiseWithResolvers<import("@mons/shared/wagers").WagerProposalSendResponse>} */
    const pending = deferred();
    h.dependencies.api.sendWagerProposalViaApi = () => pending.promise;
    const result = h.client.sendWagerProposal("dust", 3);
    const failure = rejected ? assert.rejects(result, /reload-required/) : null;
    await flush();
    assert.equal(h.dependencies.inventory.read().frozen.dust, 3);
    if (rejected)
      pending.reject(
        Object.assign(new Error("reload-required"), {
          code: "client-update-required",
        }),
      );
    else pending.resolve({ ok: false, reason: "invite-not-found" });
    if (failure) await failure;
    else
      assert.deepEqual(await result, { ok: false, reason: "invite-not-found" });
    assert.equal(h.dependencies.wagerStore.getWagerState(), null);
    assert.equal(h.dependencies.inventory.read().frozen.dust, 0);
    assert.equal(h.events.banners.length, rejected ? 1 : 0);
    assert.equal(required(h.events.channels[0]).refreshes, 1);
  });
}

for (const action of ["cancel", "decline"]) {
  const cancel = action === "cancel";
  const apiMethod = cancel
    ? "cancelWagerProposalViaApi"
    : "declineWagerProposalViaApi";
  const method = cancel ? "cancelWagerProposal" : "declineWagerProposal";
  for (const failure of ["refusal", "exception"]) {
    test(`${action} restores the proposal and reservation after an API ${failure}`, async (t) => {
      const state = cancel ? ownProposal : opponentProposal;
      const h = harness(t, state, { dust: 3 });
      const { inventory, wagerStore, api } = h.dependencies;
      confirmBalance(inventory, { ...emptyMaterials, dust: 3 });
      /** @type {PromiseWithResolvers<import("@mons/shared/wagers").WagerProposalRemovalResponse>} */
      const pending = deferred();
      api[apiMethod] = () => pending.promise;
      const result = h.client[method]();
      await flush();
      assert.equal(required(wagerStore.getWagerState()).proposals, undefined);
      assert.equal(inventory.read().frozen.dust, cancel ? 0 : 3);
      const beforeRollback = h.events.frozen.length;
      if (failure === "exception") {
        pending.reject(new Error("offline"));
        await assert.rejects(result, /offline/);
      } else {
        pending.resolve({ ok: false, reason: "invite-not-found" });
        assert.deepEqual(await result, {
          ok: false,
          reason: "invite-not-found",
        });
      }
      assert.deepEqual(wagerStore.getWagerState(), state);
      assert.equal(inventory.read().frozen.dust, 3);
      assert.equal(h.events.frozen.length - beforeRollback, cancel ? 1 : 0);
    });
  }

  test(`failed ${action} preserves a replacement proposal`, async (t) => {
    const h = harness(t, cancel ? ownProposal : opponentProposal);
    const { api, wagerStore } = h.dependencies;
    const replacement = {
      proposals: { [cancel ? "actor" : "opponent"]: proposal(6) },
    };
    api[apiMethod] = async () => {
      wagerStore.setWagerState("finished", replacement);
      return { ok: false, reason: "invite-not-found" };
    };
    await h.client[method]();
    assert.equal(wagerStore.getWagerState(), replacement);
  });
}

test("declining only removes the opponent proposal and never changes the owner's reservations", async (t) => {
  const state = { proposals: { actor: proposal(2), opponent: proposal(3) } };
  const h = harness(t, state, { dust: 2 });
  confirmBalance(h.dependencies.inventory, { ...emptyMaterials, dust: 2 });
  await h.client.declineWagerProposal();
  assert.deepEqual(
    required(h.dependencies.wagerStore.getWagerState()).proposals,
    {
      actor: proposal(2),
    },
  );
  assert.equal(h.dependencies.inventory.read().frozen.dust, 2);
});

test("acceptance keeps the displayed maximum when a hold clears during authentication", async (t) => {
  const h = harness(t, { proposals: { opponent: proposal(8) } });
  const { inventory, api } = h.dependencies;
  confirmBalance(inventory, { ...emptyMaterials, dust: 3 });
  const displayed = inventory.read().availableMaterials.dust;
  assert.equal(displayed, 5);
  h.dependencies.ensureAuthenticated = async () => {
    confirmBalance(inventory, emptyMaterials);
  };
  const gate = deferred();
  api.acceptWagerProposalViaApi = async ({ maxCount }) => {
    assert.equal(maxCount, 5);
    await gate.promise;
    return { ok: true, count: maxCount };
  };
  const accepted = h.client.acceptWagerProposal(displayed);
  await flush();
  assert.equal(h.dependencies.wagerStore.getWagerState()?.agreed?.count, 5);
  gate.resolve();
  assert.deepEqual(await accepted, { ok: true, count: 5 });
});

test("accepting replaces a prior reservation and applies a smaller confirmed amount", async (t) => {
  const state = {
    proposals: { actor: proposal(2, "slime"), opponent: proposal(5) },
  };
  const h = harness(t, state, { slime: 2 });
  /** @type {PromiseWithResolvers<import("@mons/shared/wagers").WagerProposalAcceptResponse>} */
  const pending = deferred();
  h.dependencies.api.acceptWagerProposalViaApi = () => pending.promise;
  const result = h.client.acceptWagerProposal(5);
  await flush();
  assert.equal(
    required(required(h.dependencies.wagerStore.getWagerState()).agreed).count,
    5,
  );
  assert.equal(h.dependencies.inventory.read().frozen.slime, 0);
  assert.equal(h.dependencies.inventory.read().frozen.dust, 5);
  pending.resolve({ ok: true, count: 3 });
  await result;
  assert.equal(
    required(required(h.dependencies.wagerStore.getWagerState()).agreed).count,
    3,
  );
  assert.equal(
    required(required(h.dependencies.wagerStore.getWagerState()).agreed).total,
    6,
  );
  assert.equal(h.dependencies.inventory.read().frozen.dust, 3);
});

for (const failure of ["refusal", "exception"]) {
  test(`acceptance restores both proposals and their frozen balance after an API ${failure}`, async (t) => {
    const state = { proposals: { actor: proposal(2), opponent: proposal(5) } };
    const h = harness(t, state, { dust: 2 });
    h.dependencies.api.acceptWagerProposalViaApi = async () => {
      if (failure === "exception") throw new Error("offline");
      return { ok: false, reason: "invite-not-found" };
    };
    const result = h.client.acceptWagerProposal(5);
    if (failure === "exception") await assert.rejects(result, /offline/);
    else
      assert.deepEqual(await result, { ok: false, reason: "invite-not-found" });
    assert.deepEqual(h.dependencies.wagerStore.getWagerState(), state);
    assert.equal(h.dependencies.inventory.read().frozen.dust, 2);
  });
}

test("failed commands cannot roll back a settlement published while they were pending", async (t) => {
  const h = harness(t, opponentProposal);
  /** @type {PromiseWithResolvers<import("@mons/shared/wagers").WagerProposalAcceptResponse>} */
  const pending = deferred();
  h.dependencies.api.acceptWagerProposalViaApi = () => pending.promise;
  const acceptance = h.client.acceptWagerProposal(3);
  await flush();
  const settled = {
    state: /** @type {const} */ ("settled"),
    resolved: {
      material: /** @type {const} */ ("dust"),
      count: 3,
      total: 6,
      winnerId: "opponent",
      loserId: "actor",
      resolvedAt: 200,
    },
  };
  h.dependencies.wagerStore.setWagerState("finished", settled);
  pending.resolve({ ok: false, reason: "invite-not-found" });
  await acceptance;
  assert.equal(h.dependencies.wagerStore.getWagerState(), settled);
});

test("a queued proposal cannot execute after the match context changes", async (t) => {
  const h = harness(t, opponentProposal);
  /** @type {PromiseWithResolvers<import("@mons/shared/wagers").WagerProposalSendResponse>} */
  const pending = deferred();
  let accepts = 0;
  h.dependencies.api.sendWagerProposalViaApi = () => pending.promise;
  h.dependencies.api.acceptWagerProposalViaApi = async () => {
    accepts++;
    return { ok: true, count: 3 };
  };
  const first = h.client.sendWagerProposal("dust", 3);
  await flush();
  const second = h.client.acceptWagerProposal(3);
  h.session.activeContext = {
    ...required(h.session.activeContext),
    contextId: 2,
    matchId: "rematch",
  };
  h.client.bindContext(required(h.session.activeContext));
  h.client.updateWagerStateForCurrentMatch();
  pending.resolve({ ok: true, count: 3 });
  assert.deepEqual(await first, { ok: false });
  assert.deepEqual(await second, { ok: false });
  assert.equal(accepts, 0);
  assert.equal(h.dependencies.wagerStore.getWagerState(), null);
});

test("unknown wager snapshots prevent public commands even with an actor and balance poller", async (t) => {
  const h = createWagerClientHarness();
  t.after(h.stop);
  h.client.observeMiningFrozen("actor");
  h.dependencies.api.sendWagerProposalViaApi = () =>
    assert.fail("sent without a snapshot");
  assert.deepEqual(await h.client.sendWagerProposal("dust", 3), { ok: false });
});

test("actor cleanup aborts a pending balance read and releases poller listeners exactly once", async (t) => {
  let listeners = 0;
  const listen = () => {
    listeners++;
    return () => {
      listeners--;
    };
  };
  const h = createWagerClientHarness({
    addVisibilityListener: listen,
    addOnlineListener: listen,
  });
  t.after(h.stop);
  /** @type {PromiseWithResolvers<import("@mons/shared/wagers").WagerFrozenReadResponse>} */
  const pending = deferred();
  /** @type {{ value?: (AbortSignal | undefined) }} */
  const signal = {};
  h.dependencies.api.readWagerFrozenViaApi = (_request, _provider, options) => {
    signal.value = required(options).signal;
    return pending.promise;
  };
  h.dependencies.api.sendWagerProposalViaApi = () =>
    assert.fail("sent after actor cleanup");
  h.observe();
  h.client.observeMiningFrozen("actor");
  const result = h.client.sendWagerProposal("dust", 3);
  await flush();
  assert.equal(listeners, 2);
  h.session.actorUid = null;
  h.client.resetProfile();
  h.client.resetProfile();
  assert.equal(required(signal.value).aborted, true);
  assert.equal(listeners, 0);
  pending.resolve({
    ok: true,
    playerUid: "actor",
    revision: 1,
    frozen: emptyMaterials,
  });
  assert.deepEqual(await result, { ok: false });
  assert.equal(h.dependencies.inventory.read().frozenMaterialsStatus, "idle");
  assert.equal(h.events.observers, 1);
});

test("manual-review wagers keep their holds and never start optimistic mutations or settlement", async (t) => {
  /** @type {PublicState} */
  const blocked = {
    schemaVersion: 1,
    state: "blocked",
    proposals: {},
    proposedBy: {},
    agreed: null,
    resolved: null,
    blocked: {
      reason: "legacy-agreement-unsettled",
      requiresManualReview: true,
    },
  };
  const h = harness(t, blocked, { dust: 3 });
  await flush();
  const beforeState = structuredClone(
    h.dependencies.wagerStore.getWagerState(),
  );
  const beforeFrozen = h.dependencies.inventory.read().frozen;
  for (const method of /** @type {const} */ ([
    "sendWagerProposalViaApi",
    "acceptWagerProposalViaApi",
    "cancelWagerProposalViaApi",
    "declineWagerProposalViaApi",
  ])) {
    h.dependencies.api[method] = async () =>
      assert.fail(`unexpected ${method}`);
  }
  for (const action of [
    () => h.client.sendWagerProposal("dust", 1),
    () => h.client.acceptWagerProposal(1),
    () => h.client.cancelWagerProposal(),
    () => h.client.declineWagerProposal(),
  ]) {
    assert.equal((await action()).ok, false);
  }
  assert.equal(
    h.client.trackMatchEnd(
      required(h.dependencies.requireWritableContext()),
      Promise.resolve(),
    ),
    undefined,
  );
  assert.deepEqual(h.dependencies.wagerStore.getWagerState(), beforeState);
  assert.deepEqual(h.dependencies.inventory.read().frozen, beforeFrozen);
  assert.equal(h.events.inventory.length, 0);
});
