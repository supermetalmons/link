import { canonicalAppearance } from "./fixtures/canonicalData.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import {
  resolvePlayerProfile,
  resolvePlayerProfileWithRetry,
} from "../src/connection/playerProfileLookup.ts";

/**
 * @param {string} id
 * @param {string} username
 * @returns {import("../src/connection/connectionModels.ts").PlayerProfile}
 */
const profile = (id, username) => ({
  ...canonicalAppearance(),
  id,
  username,
  nonce: 0,
  rating: 1500,
  totalManaPoints: 0,
  win: false,
  eth: null,
  sol: null,
  mining: {
    lastRockDate: null,
    materials: { dust: 0, slime: 0, gum: 0, metal: 0, ice: 0 },
  },
});

test("resolves a player's profile directly through the login lookup", async () => {
  /** @type {string[]} */
  const calls = [];
  const expected = profile("profile-1", "named-player");

  const result = await resolvePlayerProfile("login-1", {
    getProfileByLoginId: async (loginId) => {
      calls.push(loginId);
      return expected;
    },
  });

  assert.equal(result, expected);
  assert.deepEqual(calls, ["login-1"]);
});

test("propagates a login profile lookup failure", async () => {
  await assert.rejects(
    resolvePlayerProfile("login-2", {
      getProfileByLoginId: async () => {
        throw new Error("profile-service-unavailable");
      },
    }),
    /profile-service-unavailable/,
  );
});

test("retries one current lookup and returns exactly once", async () => {
  const expected = profile("profile-3", "retried-player");
  let waits = 0;
  let attempts = 0;

  const result = await resolvePlayerProfileWithRetry(
    "login-3",
    {
      getProfileByLoginId: async (loginId) => {
        assert.equal(loginId, "login-3");
        attempts += 1;
        if (attempts === 1) {
          throw new Error("temporary-failure");
        }
        return expected;
      },
    },
    () => true,
    async () => {
      waits += 1;
    },
  );

  assert.equal(result, expected);
  assert.equal(attempts, 2);
  assert.equal(waits, 1);
});

test("does not retry after lookup cleanup", async () => {
  let isCurrent = true;
  let attempts = 0;

  const result = await resolvePlayerProfileWithRetry(
    "login-4",
    {
      getProfileByLoginId: async () => {
        attempts += 1;
        throw new Error("temporary-failure");
      },
    },
    () => isCurrent,
    async () => {
      isCurrent = false;
    },
  );

  assert.equal(result, null);
  assert.equal(attempts, 1);
});
