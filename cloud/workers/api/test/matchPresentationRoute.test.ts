import { matchApiPath } from "../src/apiRoutes.ts";
import { applicationRequest } from "./testEnv.ts";
import {
  retainedInviteSourceFixture,
  inviteDocumentFixture,
} from "./inviteDocumentFixture.ts";
import type { MatchPresentation } from "@mons/shared/match-presentation";
import assert from "node:assert/strict";
import test from "node:test";
import { AuthApiFailure } from "../src/authErrors.ts";
import { createGameplayRepository } from "../src/gameplayRepository.ts";
import {
  readPresentationInvite,
  requireCurrentPresentationMatch,
} from "../src/matchPresentationAccess.ts";
import {
  handleMatchPresentationRoute,
  type MatchPresentationRouteDependencies,
} from "../src/matchPresentationRoute.ts";
import type { ProfileOwnershipSnapshot } from "../src/profileOwnership.ts";
import { handleRequest } from "../src/router.ts";
import { socketTestIdentity } from "./socketTestSession.ts";
import { TELEGRAM_TEST_ENV } from "./testEnv.ts";

const ctx = { waitUntil: (_promise: Promise<unknown>) => undefined };
const payload = {
  operationId: "00000000-0000-4000-8000-000000000001",
  expectedRevision: 0,
  emojiId: 1000,
  aura: "rainbow",
};
const paired = { hostId: "host-login", guestId: "guest-login" };

function request(
  method = "POST",
  options: {
    path?: string;
    body?: unknown;
    anonymous?: boolean;
    headers?: Record<string, string>;
  } = {},
) {
  return applicationRequest(
    `https://api.mons.link${options.path || "/invites/invite-one/matches/invite-one/presentation"}`,
    {
      method,
      headers: {
        Origin: "https://mons.link",
        "CF-Connecting-IP": "192.0.2.1",
        ...(options.anonymous ? {} : { Authorization: "Bearer test-token" }),
        ...options.headers,
      },
      ...(method === "POST"
        ? { body: JSON.stringify(options.body ?? payload) }
        : {}),
    },
  );
}

function setup(invite: unknown = paired, uid = "host-login") {
  const calls = {
    auth: 0,
    reads: [] as string[],
    rates: [] as string[],
    updated: [] as unknown[],
  };
  const env = {
    ...TELEGRAM_TEST_ENV,
    REACTION_RATE_LIMITER: {
      limit: async ({ key }: { key: string }) => {
        calls.rates.push(key);
        return { success: true };
      },
    },
  } as Env;
  const records = new Map<string, unknown>([["invites/invite-one", invite]]);
  const presentations = new Map<string, MatchPresentation>();
  for (const matchId of ["invite-one", "invite-one1", "invite-one2"])
    for (const actorUid of ["host-login", "guest-login"])
      presentations.set(`${actorUid}/${matchId}`, {
        matchId,
        actorUid,
        emojiId: actorUid === "host-login" ? 10 : 1001,
        aura: "none" as const,
        revision: 0,
      });
  const repository = createGameplayRepository(env, {
    stateClient: {
      readMatchRecord: async () => {
        throw new Error("unexpected-source-read");
      },
      readMatchRecords: async () => {
        throw new Error("unexpected-source-read");
      },
      readMatchPair: async () => {
        throw new Error("unexpected-source-read");
      },
      readMatchPairs: async () => {
        throw new Error("unexpected-source-read");
      },
      prepareExistingRematch: async () => {
        throw new Error("unexpected-write");
      },
      createMatchRecords: async () => {
        throw new Error("unexpected-write");
      },
      applyMatchEventEffects: async () => {
        throw new Error("unexpected-write");
      },
    },
  });
  repository.readMatchRecord = async () => {
    throw new Error("unexpected-full-state-read");
  };
  repository.readInviteMetadata = async (inviteId) => {
    calls.reads.push(`invites/${inviteId}`);
    return retainedInviteSourceFixture(
      (records.get(`invites/${inviteId}`) ?? null) as Record<
        string,
        unknown
      > | null,
    );
  };
  repository.readProfileOwnershipSnapshot = async (query) => ({
    canonicalProfileIdByProfileId: new Map(),
    loginOwnerByUid: new Map(
      query.loginUids.map((actorUid) => [actorUid, null]),
    ),
    loginUidsByProfileId: new Map(),
    profileById: new Map(),
  });
  const current: MatchPresentation = {
    matchId: "invite-one",
    actorUid: "host-login",
    emojiId: 1000,
    aura: "rainbow",
    revision: 1,
  };
  const dependencies: MatchPresentationRouteDependencies = {
    repository,
    readPresentationControl: async () => ({ phase: "durable" }),
    readRegisteredPresentations: async (_env, _inviteId, matchId) => ({
      matchId,
      players: Object.fromEntries(
        [...presentations.values()]
          .filter((presentation) => presentation.matchId === matchId)
          .map((presentation) => [presentation.actorUid, presentation]),
      ),
    }),
    verifyIdentity: async () => {
      calls.auth++;
      return socketTestIdentity(uid);
    },
    room: {
      updatePresentation: async (actorUid, matchId, update) => {
        calls.updated.push({ actorUid, matchId, update });
        return {
          status: "updated",
          presentation: { ...current, actorUid, matchId },
        };
      },
    },
    logFailure: () => undefined,
  };
  return {
    env,
    dependencies,
    calls,
    records,
    presentations,
    repository,
    current,
  };
}

test("presentation invite validation keeps missing and malformed failures distinct", async () => {
  for (const [source, status, message] of [
    [null, 404, "invite-not-found"],
    ["invalid", 409, "invite-invalid"],
    [[], 409, "invite-invalid"],
    [{ ...paired, hostId: " host-login " }, 409, "invite-invalid"],
    [{ ...paired, guestId: paired.hostId }, 409, "invite-invalid"],
    [{ ...paired, guestId: ["guest-login"] }, 409, "invite-invalid"],
  ] as const) {
    const state = setup(source);
    await assert.rejects(
      readPresentationInvite(state.repository, "invite-one"),
      source === null ? { status, message } : TypeError,
    );
    assert.deepEqual(state.calls.reads, ["invites/invite-one"]);
    assert.deepEqual(state.calls.updated, []);
  }
});

test("presentation invites preserve complete canonical metadata", async () => {
  const source = inviteDocumentFixture({
    ...paired,
    hostRematches: { state: "ended", indices: [1, 2] },
    guestRematches: { state: "open", indices: [1, 2] },
  });
  const before = structuredClone(source);
  const state = setup(source);
  const invite = await readPresentationInvite(state.repository, "invite-one");
  assert.deepEqual(invite, source);
  assert.deepEqual(source, before);
  assert.deepEqual(state.calls.reads, ["invites/invite-one"]);
});

test("presentation routes preflight before authentication or reads", async () => {
  assert.equal(
    !!matchApiPath("/invites/a/matches/a/presentation", "presentation"),
    true,
  );
  assert.equal(
    !!matchApiPath("/invites/a/matches/a/presentation/other", "presentation"),
    false,
  );
  const state = setup();
  const response = await handleRequest(
    request("OPTIONS"),
    state.env,
    { presentation: state.dependencies },
    ctx,
  );
  assert.equal(response.status, 204);
  assert.equal(
    response.headers.get("Access-Control-Allow-Origin"),
    "https://mons.link",
  );
  assert.deepEqual(state.calls, {
    auth: 0,
    reads: [],
    rates: [],
    updated: [],
  });
});

test("presentation updates resolve the actor server-side with registered cosmetics", async () => {
  const state = setup({ ...paired, eventId: "event-one" });
  const response = await handleMatchPresentationRoute(
    request(),
    state.env,
    ctx,
    state.dependencies,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    presentation: state.current,
  });
  assert.deepEqual(state.calls.updated, [
    { actorUid: "host-login", matchId: "invite-one", update: payload },
  ]);
  assert.deepEqual(state.calls.reads, ["invites/invite-one"]);
  assert.deepEqual(state.calls.rates, [
    "presentation:post:ip:192.0.2.1",
    "presentation:post:actor:host-login",
  ]);
});

test("waiting hosts may read and update privately, while public reads require pairing", async () => {
  for (const method of ["GET", "POST"]) {
    const state = setup({ hostId: "host-login", password: "secret" });
    assert.equal(
      (
        await handleMatchPresentationRoute(
          request(method),
          state.env,
          ctx,
          state.dependencies,
        )
      ).status,
      200,
    );
    const anonymous = await handleMatchPresentationRoute(
      request("GET", { anonymous: true }),
      state.env,
      ctx,
      state.dependencies,
    );
    assert.equal(anonymous.status, 409);
  }
  const state = setup();
  const publicRead = await handleMatchPresentationRoute(
    request("GET", { anonymous: true }),
    state.env,
    ctx,
    state.dependencies,
  );
  assert.equal(publicRead.status, 200);
  assert.equal(state.calls.auth, 0);
  const spectator = setup(undefined, "spectator");
  assert.equal(
    (
      await handleMatchPresentationRoute(
        request("GET"),
        spectator.env,
        ctx,
        spectator.dependencies,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await handleMatchPresentationRoute(
        request(),
        spectator.env,
        ctx,
        spectator.dependencies,
      )
    ).status,
    403,
  );
  assert.deepEqual(spectator.calls.updated, []);
});

test("linked accounts write the original player's presentation", async () => {
  const state = setup(undefined, "linked-login");
  const profile = {
    profileId: "profile-one",
    aura: "none" as const,
    emoji: 1,
    eth: "",
    sol: "",
    rating: 0,
    username: "mons",
  };
  state.repository.readProfileOwnershipSnapshot = async (
    query,
  ): Promise<ProfileOwnershipSnapshot> => ({
    canonicalProfileIdByProfileId: new Map(),
    loginOwnerByUid: new Map(
      query.loginUids.map((uid) => [
        uid,
        uid === "guest-login"
          ? null
          : { profileId: "profile-one", revision: 1 },
      ]),
    ),
    loginUidsByProfileId: new Map([
      ["profile-one", ["host-login", "linked-login"]],
    ]),
    profileById: new Map([["profile-one", { profile, revision: 1 }]]),
  });
  assert.equal(
    (
      await handleMatchPresentationRoute(
        request(),
        state.env,
        ctx,
        state.dependencies,
      )
    ).status,
    200,
  );
  assert.deepEqual(state.calls.updated, [
    { actorUid: "host-login", matchId: "invite-one", update: payload },
  ]);
});

test("updates target each actor's latest match, including only their own pending rematch", async () => {
  for (const proposer of ["host-login", "guest-login"]) {
    for (const uid of ["host-login", "guest-login"]) {
      const state = setup(
        {
          ...paired,
          hostRematches: proposer === "host-login" ? "1;2" : "1",
          guestRematches: proposer === "guest-login" ? "1;2" : "1",
        },
        uid,
      );
      const expected = uid === proposer ? 2 : 1;
      for (const index of [0, 1, 2]) {
        const path = `/invites/invite-one/matches/invite-one${index || ""}/presentation`;
        assert.equal(
          (
            await handleMatchPresentationRoute(
              request("POST", { path }),
              state.env,
              ctx,
              state.dependencies,
            )
          ).status,
          index === expected ? 200 : 409,
        );
      }
      assert.deepEqual(state.calls.updated, [
        {
          actorUid: uid,
          matchId: `invite-one${expected}`,
          update: payload,
        },
      ]);
    }
  }
  const finished = setup({
    ...paired,
    hostRematches: { state: "ended", indices: [1] },
    guestRematches: { state: "ended", indices: [1] },
  });
  assert.equal(
    (
      await handleMatchPresentationRoute(
        request("POST", {
          path: "/invites/invite-one/matches/invite-one1/presentation",
        }),
        finished.env,
        ctx,
        finished.dependencies,
      )
    ).status,
    200,
  );
});

test("current presentation checks reject unrelated actors before match eligibility", async () => {
  const state = setup({
    ...paired,
    hostRematches: { state: "open", indices: [1, 2] },
    guestRematches: { state: "open", indices: [1] },
  });
  const invite = await readPresentationInvite(state.repository, "invite-one");
  for (const matchId of ["invite-one1", "invite-one2", "invite-one9"]) {
    assert.throws(
      () =>
        requireCurrentPresentationMatch(
          "invite-one",
          matchId,
          invite,
          "unrelated-login",
        ),
      {
        status: 403,
        code: "permission-denied",
        message: "permission-denied",
      },
    );
  }
});

test("an ended series keeps the latest approved match current when a proposal was unanswered", async () => {
  for (const uid of ["host-login", "guest-login"]) {
    const state = setup(
      {
        ...paired,
        hostRematches: { state: "open", indices: [1] },
        guestRematches: { state: "ended", indices: [] },
      },
      uid,
    );
    assert.equal(
      (
        await handleMatchPresentationRoute(
          request(),
          state.env,
          ctx,
          state.dependencies,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await handleMatchPresentationRoute(
          request("POST", {
            path: "/invites/invite-one/matches/invite-one1/presentation",
          }),
          state.env,
          ctx,
          state.dependencies,
        )
      ).status,
      409,
    );
    assert.equal(
      (
        await handleMatchPresentationRoute(
          request("GET", {
            path: "/invites/invite-one/matches/invite-one1/presentation",
          }),
          state.env,
          ctx,
          state.dependencies,
        )
      ).status,
      200,
    );
  }
});

test("rejects invalid paths, match membership, payloads and missing actor records", async () => {
  const state = setup();
  for (const path of [
    "/invites/a%2Fb/matches/a%2Fb/presentation",
    "/invites/%20invite-one/matches/invite-one/presentation",
    "/invites/%ZZ/matches/invite-one/presentation",
    "/invites/invite-one/matches/another/presentation",
    "/invites/invite-one/matches/invite-one/presentation?token=secret",
    "/invites/invite-one/matches/invite-one01/presentation",
  ])
    assert.equal(
      (
        await handleMatchPresentationRoute(
          request("GET", { path }),
          state.env,
          ctx,
          state.dependencies,
        )
      ).status,
      400,
    );
  assert.equal(
    (
      await handleMatchPresentationRoute(
        request("GET", {
          path: "/invites/invite-one/matches/invite-one2/presentation",
        }),
        state.env,
        ctx,
        state.dependencies,
      )
    ).status,
    404,
  );
  for (const body of [
    { ...payload, actorUid: "guest-login" },
    { ...payload, emojiId: 155 },
    { ...payload, expectedRevision: -1 },
    { ...payload, aura: "x".repeat(5000) },
  ])
    assert.equal(
      (
        await handleMatchPresentationRoute(
          request("POST", { body }),
          state.env,
          ctx,
          state.dependencies,
        )
      ).status,
      400,
    );
  state.presentations.delete("host-login/invite-one");
  assert.equal(
    (
      await handleMatchPresentationRoute(
        request(),
        state.env,
        ctx,
        state.dependencies,
      )
    ).status,
    409,
  );
  assert.deepEqual(state.calls.updated, []);
});

test("returns canonical state on conflicts and fails closed for authentication or backend failure", async () => {
  const state = setup();
  state.dependencies.room!.updatePresentation = async () => ({
    status: "conflict",
    presentation: state.current,
  });
  const conflict = await handleMatchPresentationRoute(
    request(),
    state.env,
    ctx,
    state.dependencies,
  );
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), {
    ok: false,
    error: "presentation-conflict",
    presentation: state.current,
  });
  state.dependencies.room!.updatePresentation = async () => ({
    status: "duplicate",
    presentation: state.current,
  });
  assert.equal(
    (
      await handleMatchPresentationRoute(
        request(),
        state.env,
        ctx,
        state.dependencies,
      )
    ).status,
    200,
  );
  state.dependencies.verifyIdentity = async () => {
    throw new AuthApiFailure(401, "unauthenticated", "authentication-required");
  };
  assert.equal(
    (
      await handleMatchPresentationRoute(
        request("GET"),
        state.env,
        ctx,
        state.dependencies,
      )
    ).status,
    401,
  );
  state.env.REACTION_RATE_LIMITER = {
    limit: async () => {
      throw new Error("offline");
    },
  };
  assert.equal(
    (
      await handleMatchPresentationRoute(
        request(),
        state.env,
        ctx,
        state.dependencies,
      )
    ).status,
    503,
  );
});

test("rate limits before storage and returns retry headers", async () => {
  const state = setup();
  state.env.REACTION_RATE_LIMITER = { limit: async () => ({ success: false }) };
  const response = await handleMatchPresentationRoute(
    request(),
    state.env,
    ctx,
    state.dependencies,
  );
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "60");
  assert.equal(state.calls.auth, 0);
  assert.deepEqual(state.calls.reads, []);
});

test("durable presentation reads and updates use registered cosmetics without Firebase match reads", async () => {
  const state = setup();
  state.dependencies.readPresentationControl = async () => ({
    phase: "durable",
  });
  state.dependencies.readRegisteredPresentations = async (
    _env,
    inviteId,
    matchId,
  ) => {
    assert.equal(inviteId, "invite-one");
    return {
      matchId,
      players: { "host-login": { ...state.current, matchId } },
    };
  };
  for (const method of ["GET", "POST"]) {
    const response = await handleMatchPresentationRoute(
      request(method),
      state.env,
      ctx,
      state.dependencies,
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { presentation: unknown };
    assert.deepEqual(
      body.presentation,
      method === "GET"
        ? { matchId: "invite-one", players: { "host-login": state.current } }
        : state.current,
    );
  }
  assert.equal(
    state.calls.reads.some((path) => path.startsWith("players/")),
    false,
  );
});

test("durable pending rematches expose only registered actors", async () => {
  const state = setup({
    ...paired,
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [] },
  });
  state.dependencies.readPresentationControl = async () => ({
    phase: "durable",
  });
  state.dependencies.readRegisteredPresentations = async (
    _env,
    _inviteId,
    matchId,
  ) => ({
    matchId,
    players: Object.fromEntries(
      ["host-login"].map((actorUid) => [
        actorUid,
        { ...state.current, matchId, actorUid },
      ]),
    ),
  });
  const response = await handleMatchPresentationRoute(
    request("GET", {
      path: "/invites/invite-one/matches/invite-one1/presentation",
      anonymous: true,
    }),
    state.env,
    ctx,
    state.dependencies,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    presentation: { players: Record<string, unknown> };
  };
  assert.deepEqual(Object.keys(body.presentation.players), ["host-login"]);
  assert.equal(
    state.calls.reads.some((path) => path.startsWith("players/")),
    false,
  );
});

test("durable ensured guest matches remain readable before a guest rematch proposal", async () => {
  const state = setup(
    {
      ...paired,
      hostRematches: { state: "open", indices: [1] },
      guestRematches: { state: "open", indices: [] },
    },
    "guest-login",
  );
  state.dependencies.readPresentationControl = async () => ({
    phase: "durable",
  });
  state.dependencies.readRegisteredPresentations = async (
    _env,
    _inviteId,
    matchId,
  ) => ({
    matchId,
    players: Object.fromEntries(
      ["host-login", "guest-login"].map((actorUid) => [
        actorUid,
        { ...state.current, matchId, actorUid },
      ]),
    ),
  });
  const path = "/invites/invite-one/matches/invite-one1/presentation";
  const response = await handleMatchPresentationRoute(
    request("GET", { path, anonymous: true }),
    state.env,
    ctx,
    state.dependencies,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    presentation: { players: Record<string, unknown> };
  };
  assert.deepEqual(Object.keys(body.presentation.players).sort(), [
    "guest-login",
    "host-login",
  ]);
  const updateResponse = await handleMatchPresentationRoute(
    request("POST", { path }),
    state.env,
    ctx,
    state.dependencies,
  );
  assert.equal(updateResponse.status, 409);
  assert.equal(
    ((await updateResponse.json()) as { message: string }).message,
    "match-not-current",
  );
  assert.deepEqual(state.calls.updated, []);
  assert.equal(
    state.calls.reads.some((selected) => selected.startsWith("players/")),
    false,
  );
});

test("durable missing actors and unavailable registered storage never bootstrap Firebase appearance", async () => {
  const state = setup();
  state.dependencies.readPresentationControl = async () => ({
    phase: "durable",
  });
  state.dependencies.readRegisteredPresentations = async (
    _env,
    _inviteId,
    matchId,
  ) => ({
    matchId,
    players: {
      "guest-login": { ...state.current, matchId, actorUid: "guest-login" },
    },
  });
  const missingActor = await handleMatchPresentationRoute(
    request(),
    state.env,
    ctx,
    state.dependencies,
  );
  assert.equal(missingActor.status, 409);
  assert.equal(
    ((await missingActor.json()) as { message: string }).message,
    "actor-match-not-found",
  );
  state.dependencies.readRegisteredPresentations = async (
    _env,
    _inviteId,
    matchId,
  ) => ({ matchId, players: {} });
  assert.equal(
    (
      await handleMatchPresentationRoute(
        request("GET"),
        state.env,
        ctx,
        state.dependencies,
      )
    ).status,
    404,
  );
  state.dependencies.readRegisteredPresentations = async () => {
    throw new Error("registered-presentation-missing");
  };
  assert.equal(
    (
      await handleMatchPresentationRoute(
        request("GET"),
        state.env,
        ctx,
        state.dependencies,
      )
    ).status,
    503,
  );
  assert.deepEqual(state.calls.updated, []);
  assert.equal(
    state.calls.reads.some((path) => path.startsWith("players/")),
    false,
  );
});

test("retired appearance authorities fail without reading or initializing Firebase seeds", async () => {
  for (const phase of ["legacy", "capture"] as const) {
    const state = setup();
    state.dependencies.readPresentationControl = async () => ({ phase });
    state.dependencies.readRegisteredPresentations = async () => {
      throw new Error("unexpected-registered-read");
    };
    for (const method of ["GET", "POST"]) {
      const response = await handleMatchPresentationRoute(
        request(method),
        state.env,
        ctx,
        state.dependencies,
      );
      assert.equal(response.status, 503);
    }
    assert.deepEqual(state.calls.updated, []);
    assert.equal(
      state.calls.reads.some((path) => path.startsWith("players/")),
      false,
    );
  }
});
