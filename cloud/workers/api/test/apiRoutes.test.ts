import assert from "node:assert/strict";
import test from "node:test";
import { apiEndpoints, type ApiEndpoint } from "@mons/shared/api-contracts";
import {
  indexPostRoutes,
  isApiRequest,
  matchApiPath,
} from "../src/apiRoutes.ts";

const keys = Object.keys(apiEndpoints) as ApiEndpoint[];

test("every registered method reaches its route with the declared admission and raw parameters", () => {
  for (const key of keys) {
    const endpoint = apiEndpoints[key];
    const [method, template] = key.split(" ");
    assert.ok(method && template);
    const params: Record<string, string> = {};
    const path = template.replace(/:(\w+)/g, (_, name: string) => {
      const raw = `encoded%20${name}`;
      params[name] = raw;
      return raw;
    });
    const match = matchApiPath(path);
    assert.ok(match, key);
    assert.equal(match.group, endpoint.group, key);
    assert.equal(match.methods.get(method), endpoint.admission, key);
    assert.equal(match.methods.has("OPTIONS"), false, key);
    assert.equal(match.socket, endpoint.validate === "socket", key);
    assert.deepEqual({ ...match.params }, params, key);
    assert.equal(matchApiPath(path + "/"), undefined, key);
    if (typeof endpoint.validate === "function")
      assert.equal(endpoint.validate(null), false, key);
  }
});

test("only the established read routes can skip application write admission", () => {
  const reads: ApiEndpoint[] = [
    "GET /auth/identity",
    "GET /auth/methods",
    "GET /events/prizes",
    "GET /events/snapshot",
    "GET /matches/history",
    "GET /matches/scores",
    "POST /invites/role/read",
    "POST /leaderboards/read",
    "POST /navigation/games/read",
    "POST /profiles/canonical-id",
    "POST /profiles/lookup",
    "POST /ratings/read",
    "POST /wagers/frozen/read",
  ];
  assert.deepEqual(
    keys.filter((key) => apiEndpoints[key].admission === "read").sort(),
    reads,
  );
  assert.deepEqual(
    keys.filter((key) => apiEndpoints[key].admission === "move"),
    ["POST /matches/move"],
  );
  assert.deepEqual(
    keys.filter((key) => apiEndpoints[key].admission === "release"),
    ["GET /release"],
  );
  assert.equal(
    matchApiPath("/invites/example/matches/example/presentation")?.methods.size,
    2,
  );
  assert.equal(matchApiPath("/invites//matches/example/socket"), undefined);
  assert.equal(matchApiPath("/events/example/socket", "matchSync"), undefined);
});

test("each command requires one implementation in the matching route group", () => {
  const command = { path: "/invites/create" };
  assert.throws(() => indexPostRoutes(["gameplay"], []), /missing-route/);
  assert.throws(
    () => indexPostRoutes(["gameplay"], [command, command]),
    /duplicate-route/,
  );
  assert.throws(
    () => indexPostRoutes(["eventControl"], [command]),
    /unexpected-route/,
  );
  assert.throws(
    () => indexPostRoutes(["eventRead"], [{ path: "/events/prizes" }]),
    /unexpected-route/,
  );
});

test("the request guard follows the endpoint even for commands with similar bodies", () => {
  assert.equal(isApiRequest("POST /automatch/cancel", {}), true);
  assert.equal(isApiRequest("POST /automatch/cancel", []), false);
  assert.equal(
    isApiRequest("POST /automatch/cancel", { inviteId: "invite" }),
    false,
  );
  assert.equal(
    isApiRequest("POST /invites/role/read", { inviteId: "invite" }),
    true,
  );
  assert.equal(
    isApiRequest("POST /matches/ensure", { inviteId: "invite" }),
    false,
  );
});
