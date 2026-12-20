import assert from "node:assert/strict";
import test from "node:test";
import { withBenchmarkSeries } from "./benchmark-multiplayer.ts";

const users = {
  host: "H".repeat(28),
  guest: "G".repeat(28),
  spectator: "S".repeat(28),
};
const logouts = ["logout-host", "logout-guest", "logout-spectator"];
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function rateLimited(seconds = 60) {
  return new Response(null, {
    status: 429,
    headers: { "Retry-After": String(seconds) },
  });
}

function leaseConflict(message: "invite-busy" | "invite-lease-lost") {
  return Response.json(
    { ok: false, error: "aborted", message },
    { status: 409 },
  );
}

function interruptedBody() {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":'));
      },
      pull(controller) {
        controller.error(new TypeError("Connection reset"));
      },
    }),
  );
}

function benchmarkApi({ denied = 0, wrongIdentity = false } = {}) {
  const events: string[] = [];
  const operations: string[] = [];
  const sessions = new Map<string, keyof typeof users>();
  const token = (sessionId: string, uid: string, accessToken: string) =>
    Response.json({
      ok: true,
      uid,
      sessionId,
      accessToken,
      accessExpiresAtMs: Date.now() + 300_000,
    });
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const auth = new Headers(init?.headers).get("Authorization");
    const body = JSON.parse(String(init?.body ?? "{}"));
    const { inviteId } = body;
    switch (path) {
      case "/auth/session/anonymous": {
        const role = (["host", "guest", "spectator"] as const)[sessions.size]!;
        sessions.set(body.sessionId, role);
        return token(body.sessionId, users[role], `first.${role}.token`);
      }
      case "/invites/create":
        return Response.json({
          ok: true,
          inviteId,
          hostId: users.host,
          matchId: inviteId,
        });
      case "/invites/join":
        return Response.json({
          ok: true,
          inviteId,
          guestId: users.guest,
          joined: true,
          matchId: inviteId,
        });
      case "/auth/session/refresh": {
        const id = auth!.split(".")[1]!;
        const role = sessions.get(id)!;
        events.push("refresh-" + role);
        return token(
          id,
          wrongIdentity ? users.guest : users[role],
          `fresh.${role}.token`,
        );
      }
      case "/rematches/end":
        events.push("end-" + auth);
        operations.push(String(init?.body));
        if (operations.length <= denied)
          return new Response(null, { status: 401 });
        return Response.json({
          ok: true,
          inviteId,
          actorUid: users.host,
          rematches: { state: "ended", indices: [] },
        });
      case "/auth/session/logout":
        events.push("logout-" + sessions.get(auth!.split(".")[1]!));
        return new Response(null, { status: 204 });
      default:
        throw Error("Unexpected benchmark request");
    }
  };
  return { fetcher, events, operations };
}

test("an expired host session is refreshed and the series ended even if measurement fails", async (t) => {
  const { fetcher, events } = benchmarkApi();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await assert.rejects(
    withBenchmarkSeries(fetcher, async () => {
      t.mock.timers.tick(301_000);
      throw Error("Measurement failed");
    }),
    /Measurement failed/,
  );
  assert.deepEqual(events, [
    "refresh-host",
    "end-Bearer fresh.host.token",
    ...logouts,
  ]);
});

test("a 401 retries the same end operation once with a new token", async () => {
  const { fetcher, events, operations } = benchmarkApi({ denied: 1 });
  assert.equal(await withBenchmarkSeries(fetcher, async () => 105), 105);
  assert.deepEqual(events, [
    "end-Bearer first.host.token",
    "refresh-host",
    "end-Bearer fresh.host.token",
    ...logouts,
  ]);
  assert.equal(operations[1], operations[0]);
});

test("a lost join followed by a busy lease recovers the receipt and ends the series", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { fetcher, events } = benchmarkApi();
  const joins: string[] = [];
  const flaky: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/invites/join")) {
      joins.push(String(init?.body));
      if (joins.length === 1) throw Error("Lost join reply");
      if (joins.length === 2) return leaseConflict("invite-busy");
    }
    return fetcher(input, init);
  };
  const failed = assert.rejects(
    withBenchmarkSeries(flaky, async () => assert.fail("Unexpected play")),
    /Lost join reply/,
  );
  await flush();
  t.mock.timers.tick(199);
  await flush();
  assert.equal(joins.length, 2);
  assert.deepEqual(events, []);
  t.mock.timers.tick(1);
  await failed;
  assert.equal(joins.length, 3);
  assert.equal(new Set(joins).size, 1);
  assert.deepEqual(events, ["end-Bearer first.host.token", ...logouts]);
});

test("lease conflicts back off within each mutation's three sends", async (t) => {
  for (const path of ["/invites/create", "/invites/join", "/rematches/end"]) {
    await t.test(path, async (t) => {
      const start = Date.now();
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
      const { fetcher, events } = benchmarkApi();
      const sends: number[] = [];
      const bodies = new Set<string>();
      const busy: typeof fetch = async (input, init) => {
        if (String(input).endsWith(path)) {
          sends.push(Date.now() - start);
          bodies.add(String(init?.body));
          return leaseConflict(
            sends.length === 1 ? "invite-lease-lost" : "invite-busy",
          );
        }
        return fetcher(input, init);
      };
      const failed = assert.rejects(withBenchmarkSeries(busy, async () => {}));
      await flush();
      t.mock.timers.tick(100);
      await flush();
      t.mock.timers.tick(200);
      await failed;
      assert.deepEqual(sends, [0, 100, 300]);
      assert.equal(bodies.size, 1);
      assert.deepEqual(events, logouts);
    });
  }
});

test("other conflicts and unreadable conflict responses stop immediately", async () => {
  for (const response of [
    Response.json(
      { ok: false, error: "failed-precondition", message: "invite-busy" },
      { status: 409 },
    ),
    Response.json(
      { ok: false, error: "aborted", message: "operation-conflict" },
      { status: 409 },
    ),
    new Response("{", { status: 409 }),
    new Response(interruptedBody().body, { status: 409 }),
  ]) {
    const { fetcher, events } = benchmarkApi();
    let creates = 0;
    const permanent: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/invites/create")) {
        creates++;
        return response;
      }
      return fetcher(input, init);
    };
    await assert.rejects(
      withBenchmarkSeries(permanent, async () => {}),
      /Gameplay API returned 409/,
    );
    assert.equal(creates, 1);
    assert.deepEqual(events, logouts);
  }
});

test("definitive setup errors stop mutations and still revoke every session", async (t) => {
  for (const step of ["create", "join"]) {
    for (const failure of [
      "403",
      "409",
      "429",
      "invalid JSON",
      "wrong receipt",
      "identity",
      "second 401",
    ]) {
      await t.test(`${step} / ${failure}`, async () => {
        const { fetcher, events } = benchmarkApi();
        const mutations: string[] = [];
        let refreshes = 0;
        let plays = 0;
        const failing: typeof fetch = async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path.startsWith("/invites/") || path === "/rematches/end")
            mutations.push(path);
          if (path === "/auth/session/refresh") {
            refreshes++;
            if (failure === "identity") {
              const payload = await (await fetcher(input, init)).json();
              return Response.json({ ...payload, uid: users.spectator });
            }
          }
          if (path === "/invites/" + step) {
            if (failure === "identity" || failure === "second 401")
              return new Response(null, { status: 401 });
            if (failure === "invalid JSON") return new Response("{");
            if (failure === "wrong receipt") {
              const payload = await (await fetcher(input, init)).json();
              return Response.json(
                step === "create"
                  ? { ...payload, hostId: users.spectator }
                  : { ...payload, joined: false, matchId: null },
              );
            }
            return new Response(null, { status: Number(failure) });
          }
          return fetcher(input, init);
        };
        await assert.rejects(
          withBenchmarkSeries(failing, async () => {
            plays++;
          }),
        );
        const expected = ["/invites/create"];
        if (step === "join") expected.push("/invites/join");
        if (failure === "second 401") expected.push("/invites/" + step);
        assert.deepEqual(mutations, expected);
        assert.equal(plays, 0);
        assert.equal(
          refreshes,
          Number(failure === "identity" || failure === "second 401"),
        );
        assert.deepEqual(events.slice(-3), logouts);
      });
    }
  }
});

test("a failed preflight refresh never initiates invite creation", async () => {
  const { fetcher, events } = benchmarkApi();
  let mutations = 0;
  let refreshes = 0;
  const failing: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (!path.startsWith("/auth/")) mutations++;
    const response = await fetcher(input, init);
    if (path === "/auth/session/anonymous") {
      const data = await response.json();
      return Response.json({ ...data, accessExpiresAtMs: Date.now() + 1000 });
    }
    if (path === "/auth/session/refresh" && ++refreshes === 1)
      return Response.json({
        ...(await response.json()),
        uid: users.spectator,
      });
    return response;
  };
  await assert.rejects(
    withBenchmarkSeries(failing, async () => {}),
    /refresh identity did not match/,
  );
  assert.equal(refreshes, 1);
  assert.equal(mutations, 0);
  assert.deepEqual(events.slice(-3), logouts);
});

test("an interrupted create recovers only its original operation and skips measurement", async () => {
  const { fetcher, events, operations } = benchmarkApi();
  const creates: string[] = [];
  let plays = 0;
  const flaky: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/invites/create")) {
      creates.push(String(init?.body));
      if (creates.length === 1) throw new Error("Lost create reply");
      if (creates.length === 2) return interruptedBody();
    }
    return fetcher(input, init);
  };
  await assert.rejects(
    withBenchmarkSeries(flaky, async () => {
      plays++;
    }),
    /Lost create reply/,
  );
  assert.equal(plays, 0);
  assert.equal(creates.length, 3);
  assert.equal(new Set(creates).size, 1);
  assert.equal(operations.length, 1);
  assert.deepEqual(events.slice(-3), logouts);
});

test("every mix of responses respects operation identity, the three-send cap and the first terminal result", async (t) => {
  const paths = ["/invites/create", "/invites/join", "/rematches/end"];
  const outcomes = ["ok", "network", "body", "invalid", "503", "401", "403"];
  const sequences = outcomes.flatMap((first) =>
    outcomes.flatMap((second) =>
      outcomes.map((third) => [first, second, third]),
    ),
  );
  for (const target of paths) {
    await t.test(target, async () => {
      for (const sequence of sequences) {
        const label = sequence.join(" → ");
        const { fetcher, events } = benchmarkApi();
        const mutations: string[] = [];
        const bodies: string[] = [];
        let plays = 0;
        const script: typeof fetch = async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (paths.includes(path)) mutations.push(path);
          if (path === target) {
            bodies.push(String(init?.body));
            const next = sequence[bodies.length - 1];
            if (next === "network") throw new TypeError("Disconnected");
            if (next === "body") return interruptedBody();
            if (next === "invalid") return Response.json({ ok: true });
            if (next && next !== "ok")
              return new Response(null, { status: Number(next) });
          }
          return fetcher(input, init);
        };
        const success = await withBenchmarkSeries(script, async () => {
          plays++;
        }).then(
          () => true,
          () => false,
        );
        const stop = sequence.findIndex(
          (outcome, index) =>
            ["ok", "403", "invalid"].includes(outcome) ||
            (outcome === "401" && sequence.indexOf("401") < index),
        );
        const sent = sequence.slice(0, stop === -1 ? 3 : stop + 1);
        const confirmed = sent.at(-1) === "ok";
        const interrupted = sent.some((s) =>
          ["network", "body", "503"].includes(s),
        );
        const shouldPlay =
          target === "/rematches/end" || (confirmed && !interrupted);
        assert.equal(success, confirmed && shouldPlay, label);
        assert.equal(plays, Number(shouldPlay), label);
        assert.equal(new Set(bodies).size, 1, label);
        const expected = paths.slice(0, paths.indexOf(target));
        expected.push(...sent.map(() => target));
        if (confirmed) expected.push(...paths.slice(paths.indexOf(target) + 1));
        assert.deepEqual(mutations, expected, label);
        assert.equal(
          events.filter((e) => e.startsWith("refresh-")).length,
          Number(sent.slice(0, 2).includes("401")),
          label,
        );
        assert.deepEqual(events.slice(-3), logouts, label);
      }
    });
  }
});

test("a broken 503 body does not suppress refresh or logout retries", async () => {
  const { fetcher, events } = benchmarkApi({ denied: 1 });
  const failed = new Set<string>();
  const flaky: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (
      (path === "/auth/session/refresh" || path === "/auth/session/logout") &&
      !failed.has(path)
    ) {
      failed.add(path);
      return new Response(
        new ReadableStream({
          start(c) {
            c.error(new TypeError("reset"));
          },
        }),
        { status: 503 },
      );
    }
    return fetcher(input, init);
  };
  await withBenchmarkSeries(flaky, async () => {});
  assert.equal(failed.size, 2);
  assert.equal(events.filter((e) => e === "refresh-host").length, 1);
  assert.deepEqual(
    events.filter((e) => e.startsWith("logout-")).sort(),
    [...logouts].sort(),
  );
});

test("an interrupted join retries only that step after both players expire", async (t) => {
  const { fetcher, events } = benchmarkApi();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const creates: string[] = [];
  const joins: string[] = [];
  const interrupt: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/invites/create")) {
      creates.push(String(init?.body));
    }
    if (String(input).endsWith("/invites/join")) {
      joins.push(String(init?.body));
      if (joins.length === 1) {
        t.mock.timers.tick(301_000);
        throw Error("Join interrupted");
      }
      if (joins.length === 2) return new Response(null, { status: 503 });
    }
    return fetcher(input, init);
  };
  await assert.rejects(
    withBenchmarkSeries(interrupt, async () => {}),
    /Join interrupted/,
  );
  assert.equal(creates.length, 1);
  assert.equal(joins.length, 3);
  assert.equal(new Set(joins).size, 1);
  assert.deepEqual(events, [
    "refresh-guest",
    "refresh-host",
    "end-Bearer fresh.host.token",
    ...logouts,
  ]);
});

test("cleanup replays the same end operation after a lost response and a 503", async () => {
  const { fetcher, events, operations } = benchmarkApi();
  const signals = new Set<AbortSignal>();
  const flaky: typeof fetch = async (input, init) => {
    const response = await fetcher(input, init);
    if (String(input).endsWith("/rematches/end")) {
      signals.add(init!.signal!);
      if (operations.length === 1) throw new TypeError("Lost end response");
      if (operations.length === 2) return new Response(null, { status: 503 });
    }
    return response;
  };
  assert.equal(await withBenchmarkSeries(flaky, async () => 105), 105);
  assert.equal(signals.size, 3);
  assert.equal(operations.length, 3);
  assert.equal(new Set(operations).size, 1);
  assert.deepEqual(events.slice(-3), logouts);
});

test("cleanup finishes an interrupted join even when the replay response stream breaks", async () => {
  const { fetcher, events, operations } = benchmarkApi();
  const joins: string[] = [];
  const flaky: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/invites/join")) {
      joins.push(String(init?.body));
      if (joins.length === 1) throw new TypeError("Join interrupted");
      if (joins.length === 2) return interruptedBody();
    }
    return fetcher(input, init);
  };
  await assert.rejects(
    withBenchmarkSeries(flaky, async () => {}),
    /Join interrupted/,
  );
  assert.equal(joins.length, 3);
  assert.equal(new Set(joins).size, 1);
  assert.equal(operations.length, 1);
  assert.deepEqual(events.slice(-3), logouts);
});

test("cleanup retries interrupted refresh and end bodies before revoking sessions", async (t) => {
  const { fetcher, events, operations } = benchmarkApi();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let refreshes = 0;
  const flaky: typeof fetch = async (input, init) => {
    const response = await fetcher(input, init);
    if (String(input).endsWith("/auth/session/refresh") && ++refreshes === 1)
      return interruptedBody();
    if (String(input).endsWith("/rematches/end") && operations.length === 1)
      return interruptedBody();
    return response;
  };
  await withBenchmarkSeries(flaky, async () => t.mock.timers.tick(301_000));
  assert.equal(refreshes, 2);
  assert.equal(operations.length, 2);
  assert.equal(operations[0], operations[1]);
  assert.deepEqual(events.slice(-3), logouts);
});

test("complete but invalid cleanup responses are not retried", async (t) => {
  for (const [path, reason, body] of [
    ["/rematches/end", "invalid JSON", "{"],
    ["/auth/session/refresh", "invalid JSON", "{"],
    ["/auth/session/refresh", "invalid UTF-8", new Uint8Array([255])],
    ["/auth/session/refresh", "oversized input", "x".repeat(16_385)],
  ] as const) {
    await t.test(`${path} rejects ${reason}`, async () => {
      const { fetcher, events } = benchmarkApi({ denied: 1 });
      let attempts = 0;
      const invalid: typeof fetch = async (input, init) => {
        if (String(input).endsWith(path)) {
          attempts++;
          return new Response(body);
        }
        return fetcher(input, init);
      };
      await assert.rejects(withBenchmarkSeries(invalid, async () => {}));
      assert.equal(attempts, 1);
      assert.deepEqual(events.slice(-3), logouts);
    });
  }
});

test("refresh and each logout retry independently with the original capability", async () => {
  const { fetcher, operations } = benchmarkApi({ denied: 1 });
  const attempts = new Map<string, number>();
  const flaky: typeof fetch = async (input, init) => {
    if (/\/auth\/session\/(refresh|logout)$/.test(String(input))) {
      const auth = new Headers(init?.headers).get("Authorization")!;
      const attempt = (attempts.get(auth) ?? 0) + 1;
      attempts.set(auth, attempt);
      if (attempt === 1) return new Response(null, { status: 503 });
      if (attempt === 2) throw new TypeError("Network failure");
    }
    return fetcher(input, init);
  };
  assert.equal(await withBenchmarkSeries(flaky, async () => 105), 105);
  assert.deepEqual([...attempts.values()], [3, 3, 3, 3]);
  assert.equal(operations.length, 2);
  assert.equal(operations[1], operations[0]);
});

test("four back-to-back benchmarks share the session limit and revoke every issued session", async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const active = new Set<string>();
  const requests: number[] = [];
  let plays = 0;
  const run = () => {
    const { fetcher } = benchmarkApi();
    const limited: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (
        path === "/auth/session/anonymous" ||
        path === "/auth/session/logout"
      ) {
        const minute = Math.floor((Date.now() - start) / 60_000);
        requests[minute] = (requests[minute] ?? 0) + 1;
        if (requests[minute] > 20) return rateLimited();
        if (path === "/auth/session/anonymous")
          active.add(JSON.parse(String(init?.body)).sessionId);
        else
          active.delete(
            new Headers(init?.headers).get("Authorization")!.split(".")[1]!,
          );
      }
      return fetcher(input, init);
    };
    return withBenchmarkSeries(limited, async () => ++plays);
  };
  for (let i = 0; i < 3; i++) await run();
  assert.deepEqual(requests, [18]);
  assert.equal(active.size, 0);
  const failed = assert.rejects(
    run(),
    /Cloudflare session anonymous returned 429/,
  );
  await flush();
  assert.equal(active.size, 2);
  assert.deepEqual(requests, [24]);
  t.mock.timers.tick(59_999);
  await flush();
  assert.deepEqual(requests, [24]);
  t.mock.timers.tick(1);
  await failed;
  assert.deepEqual(requests, [24, 3]);
  assert.equal(active.size, 0);
  assert.equal(plays, 3);
});

test("each logout counts rate limits and transient errors toward the same three sends", async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const { fetcher } = benchmarkApi();
  const sends = new Map<string, number[]>();
  const limited: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/auth/session/logout")) {
      const auth = new Headers(init?.headers).get("Authorization")!;
      if (!sends.has(auth)) sends.set(auth, []);
      const attempts = sends.get(auth)!;
      attempts.push(Date.now() - start);
      const [first, second] = sends.values();
      if (attempts === first) return rateLimited(2);
      if (attempts === second) {
        if (attempts.length === 1) return new Response(null, { status: 503 });
        if (attempts.length === 2) return rateLimited(1);
      }
    }
    return fetcher(input, init);
  };
  const failed = assert.rejects(
    withBenchmarkSeries(limited, async () => {}),
    /Session cleanup failed/,
  );
  await flush();
  assert.deepEqual([...sends.values()], [[0], [0, 0], [0]]);
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual([...sends.values()], [[0], [0, 0, 1000], [0]]);
  t.mock.timers.tick(1000);
  await flush();
  t.mock.timers.tick(2000);
  await failed;
  assert.deepEqual([...sends.values()], [[0, 2000, 4000], [0, 0, 1000], [0]]);
});

test("cleanup bounds transient failures, stops on permanent errors and attempts every logout", async (t) => {
  for (const path of [
    "/rematches/end",
    "/auth/session/refresh",
    "/auth/session/logout",
  ]) {
    for (const status of [503, 403]) {
      await t.test(`${path} returns ${status}`, async () => {
        const { fetcher, events } = benchmarkApi({ denied: 1 });
        let attempts = 0;
        let target: string | undefined;
        const failing: typeof fetch = async (input, init) => {
          if (String(input).endsWith(path)) {
            const auth = new Headers(init?.headers).get("Authorization")!;
            target ??= auth;
            if (auth === target) {
              attempts++;
              return new Response(null, { status });
            }
          }
          return fetcher(input, init);
        };
        const logout = path.endsWith("/logout");
        await assert.rejects(
          withBenchmarkSeries(failing, async () => {}),
          logout ? /Session cleanup failed/ : new RegExp(`returned ${status}`),
        );
        assert.equal(attempts, status === 503 ? 3 : 1);
        assert.deepEqual(
          events.filter((event) => event.startsWith("logout-")),
          logout ? logouts.slice(1) : logouts,
        );
      });
    }
  }
});

test("a second 401 fails cleanup and still revokes all sessions", async () => {
  const { fetcher, events, operations } = benchmarkApi({ denied: 2 });
  await assert.rejects(
    withBenchmarkSeries(fetcher, async () => {}),
    /Gameplay API returned 401/,
  );
  assert.equal(operations.length, 2);
  assert.deepEqual(events.slice(-3), logouts);
});

test("cleanup refuses a refreshed identity mismatch and revokes the original sessions", async (t) => {
  const { fetcher, events } = benchmarkApi({ wrongIdentity: true });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await assert.rejects(
    withBenchmarkSeries(fetcher, async () => t.mock.timers.tick(280_000)),
    /refresh identity did not match/,
  );
  assert.deepEqual(events, ["refresh-host", ...logouts]);
});
