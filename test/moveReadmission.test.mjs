import assert from "node:assert/strict";
import test from "node:test";
import { required } from "./fixtures/canonicalData.mjs";
import {
  harness,
  response,
  settle,
  snapshot,
} from "./fixtures/inviteSession.ts";
import { whiteOpening } from "./support/matchScenarios.ts";

const { GameBootstrapApiError } =
  await import("../src/services/gameBootstrapApi.ts");
const { MatchSyncApiError } = await import("../src/services/matchSyncApi.ts");
const input = "l10,5;l9,4";
const opening = whiteOpening([input]);

async function savedOpening() {
  const h = harness();
  Object.assign(h.instance["services"].navigator, { onLine: false });
  await h.connect();
  h.instance.sendMove(input, opening.fen, "invite");
  const records = new Map(h.records);
  h.authChange(null);
  h.instance.detachFromMatchSession();
  return records;
}

for (const source of ["bootstrap 404", "detached 404", "detached 409"]) {
  const missingInvite = source === "bootstrap 404";
  const status = source === "detached 409" ? 409 : 404;
  const reason =
    status === 404 ? "invite-not-found" : "move-snapshot-unavailable";
  for (const order of [
    "restore wake flush",
    "restore flush wake",
    "wake restore flush",
    "wake flush restore",
    "flush restore wake",
    "flush wake restore",
  ]) {
    test(`${source} blocks delivery until readmission (${order})`, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
      const records = await savedOpening();
      const readmission = Promise.withResolvers();
      const h = harness({
        records,
        async read(attempt) {
          if (missingInvite && attempt === 2)
            throw new GameBootstrapApiError("http-404", 404);
          if (attempt > 1) await readmission.promise;
          return response();
        },
        async submitMove({ inviteId, matchId, playerId }) {
          return {
            ok: true,
            inviteId,
            matchId,
            actorUid: playerId,
            outcome: "applied",
          };
        },
      });
      const api = h.instance["services"];
      const storage = api.window.sessionStorage;
      let available = false;
      Object.defineProperty(api.window, "sessionStorage", {
        get: () => (available ? storage : undefined),
      });
      Object.assign(api.navigator, { onLine: false });
      const submit = t.mock.method(api, "submitMoveViaApi");
      const pair = t.mock.method(api, "readMatchSyncViaApi");
      h.instance.connectToGame("login", "invite", false);
      await settle();
      const delivery = required(h.events.deliveries[0]);
      const metadata = required(h.channel());
      t.after(() => {
        delivery.pause();
        h.instance.detachFromMatchSession();
      });
      h.instance.sendMove(input, opening.fen, "invite");
      assert.equal(delivery.hasPendingMoves, true);
      if (missingInvite) {
        Object.assign(api.navigator, { onLine: true });
        h.instance.connectToGame("login", "invite", false);
        await settle();
        assert.equal(h.events.ui.at(-1), "not-found");
      } else {
        pair.mock.mockImplementationOnce(async () => {
          throw new MatchSyncApiError(`http-${status}`, status);
        });
        h.instance.detachFromMatchSession();
        await settle();
        Object.assign(api.navigator, { onLine: true });
        h.wake();
        await settle();
        assert.equal(pair.mock.callCount(), 1);
      }
      assert.equal(h.context(), null);
      const reads = () => [
        h.events.bootstrapReads.length,
        h.events.matchReads.length,
        pair.mock.callCount(),
      ];
      const before = reads();
      for (const action of order.split(" ")) {
        if (action === "restore") {
          available = true;
          delivery.attach();
          assert.equal(delivery.canEnqueue, false);
        }
        if (action === "wake") h.wake();
        if (action === "flush")
          await assert.rejects(delivery.flush(), { code: reason });
        await settle();
      }
      metadata.emit(snapshot({ revision: 2 }));
      h.wake();
      t.mock.timers.tick(60_000);
      await settle();
      assert.deepEqual(reads(), before);
      assert.equal(submit.mock.callCount(), 0);
      await assert.rejects(delivery.flush(), { code: reason });
      h.instance.connectToGame("login", "invite", false);
      await settle();
      h.wake();
      await settle();
      assert.equal(submit.mock.callCount(), 0);
      assert.equal(h.events.matchReads.length, 1);
      assert.equal(pair.mock.callCount(), missingInvite ? 0 : 1);
      readmission.resolve(undefined);
      await settle();
      assert.equal(submit.mock.callCount(), 1);
      assert.equal(submit.mock.calls[0]?.arguments[0].flatMovesString, input);
      assert.equal(delivery.hasPendingMoves, false);
      assert.equal(h.currentMatch()?.flatMovesString, input);
      assert.equal(records.size, 0);
    });
  }
}
