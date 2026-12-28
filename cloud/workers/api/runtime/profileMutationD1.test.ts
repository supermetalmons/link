import { materializeProfileFixture as materializeCanonicalProfile } from "../test/profileDataBoundaryFixture.ts";
import { env } from "cloudflare:workers";
import type { D1Migration } from "cloudflare:test";
import { getDefaultMonsSelection } from "@mons/shared/appearance";
import type {
  CompletePlayerProfile,
  ProfileCustomizationUpdateRequest,
  ProfileSelection,
} from "@mons/shared/profiles";
import { beforeAll, describe, expect, it } from "vitest";
import {
  CanonicalProfileConflict,
  CanonicalProfileCorruption,
  commitCanonicalPlan,
  readCanonicalProfile,
  type CanonicalAuthMethodValue,
} from "../src/profileCanonicalD1.ts";
import {
  readCanonicalProfileMutationByLogin,
  type CanonicalProfileMutationSnapshot,
} from "../src/profileMutationD1.ts";
import { readMutableRatingProfiles } from "../src/profileMutableD1.ts";
import { createProfileCustomizationRepository } from "../src/profileCustomizationRepository.ts";
import { createMiningRepository } from "../src/miningRepository.ts";
import {
  createUsernameRepository,
  UsernameRepositoryFailure,
} from "../src/usernameRepository.ts";
import { ProfileWritesDisabledFailure } from "../src/authErrors.ts";
import { applyRetiredProfileMigrations } from "./profileTestMigrations.ts";

const testEnv = env as Env & { TEST_PROFILE_D1_MIGRATIONS: D1Migration[] };
const db = testEnv.PROFILE_DB;

async function createProfile(
  fields: Partial<CompletePlayerProfile> = {},
  options: Partial<
    Omit<Parameters<typeof materializeCanonicalProfile>[0], "profile">
  > = {},
): Promise<CanonicalProfileMutationSnapshot> {
  const profileId = `mutation-profile-${crypto.randomUUID()}`;
  const loginUid = `mutation-login-${crypto.randomUUID()}`;
  const value = materializeCanonicalProfile({
    profile: {
      id: profileId,
      nonce: 1,
      rating: 1500,
      totalManaPoints: 5,
      win: true,
      emoji: 2,
      username: null,
      eth: null,
      sol: null,
      completedProblemIds: ["one"],
      isTutorialCompleted: true,
      mining: {
        lastRockDate: "2026-08-28",
        materials: { dust: 1, slime: 2, gum: 3, metal: 4, ice: 5 },
      },
      ...fields,
    },
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    ...options,
  });
  await commitCanonicalPlan(db, {
    expectations: [
      { kind: "profile-absent", profileId },
      { kind: "login-owner-absent", loginUid },
    ],
    mutations: [
      { kind: "insert-active-profile", value },
      {
        kind: "insert-login-owner",
        value: {
          loginUid,
          profileId,
          createdAtMs: 1_000,
          updatedAtMs: 2_000,
        },
      },
    ],
  });
  return {
    owner: {
      loginUid,
      profileId,
      revision: 1,
      createdAtMs: 1_000,
      updatedAtMs: 2_000,
    },
    profile: { ...value, profileId, revision: 1 },
  };
}

function mutableSnapshot(snapshot: CanonicalProfileMutationSnapshot) {
  const profile = snapshot.profile;
  return {
    owner: snapshot.owner,
    profile,
  };
}

function observeDatabase(
  options: {
    beforeFirstBatch?: () => Promise<void>;
    afterFirstBatch?: () => Promise<void>;
    batchFailure?: Error;
    forbidStandaloneReads?: boolean;
    mapBatchResults?: (
      results: D1Result<Record<string, unknown>>[],
    ) => D1Result<Record<string, unknown>>[];
    mapMutationRow?: (row: Record<string, unknown>) => Record<string, unknown>;
  } = {},
) {
  const firstQueries: string[] = [];
  const allQueries: string[] = [];
  const batchQueries: string[][] = [];
  const batchBindings: unknown[][][] = [];
  const nativeStatements = new WeakMap<object, D1PreparedStatement>();
  const statementQueries = new WeakMap<object, string>();
  const statementBindings = new WeakMap<object, unknown[]>();
  const wrap = (
    statement: D1PreparedStatement,
    query: string,
    bindings: unknown[] = [],
  ): D1PreparedStatement => {
    const wrapped = new Proxy(statement, {
      get(target, property) {
        if (property === "bind") {
          return (...values: unknown[]) =>
            wrap(target.bind(...values), query, values);
        }
        if (
          options.forbidStandaloneReads &&
          ["first", "all", "run", "raw"].includes(String(property))
        ) {
          return () => {
            throw new Error("rating-read-outside-batch");
          };
        }
        if (property === "first") {
          return async () => {
            firstQueries.push(query);
            const row = await target.first<Record<string, unknown>>();
            return row &&
              query.includes("AS canonical_owner_login_uid") &&
              options.mapMutationRow
              ? options.mapMutationRow(row)
              : row;
          };
        }
        if (property === "all") {
          return async () => {
            allQueries.push(query);
            return target.all<Record<string, unknown>>();
          };
        }
        const member = Reflect.get(target, property, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
    nativeStatements.set(wrapped, statement);
    statementQueries.set(wrapped, query);
    statementBindings.set(wrapped, bindings);
    return wrapped;
  };
  const database = new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (query: string) => wrap(target.prepare(query), query);
      }
      if (property === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          batchQueries.push(
            statements.map(
              (statement) => statementQueries.get(statement) || "",
            ),
          );
          batchBindings.push(
            statements.map(
              (statement) => statementBindings.get(statement) || [],
            ),
          );
          if (options.batchFailure) throw options.batchFailure;
          if (batchQueries.length === 1) await options.beforeFirstBatch?.();
          const results = await target.batch<Record<string, unknown>>(
            statements.map(
              (statement) => nativeStatements.get(statement) || statement,
            ),
          );
          if (batchQueries.length === 1) await options.afterFirstBatch?.();
          return options.mapBatchResults?.(results) || results;
        };
      }
      const member = Reflect.get(target, property, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  return { database, firstQueries, allQueries, batchQueries, batchBindings };
}

async function expectSupersededEdit(
  initial: CanonicalProfileMutationSnapshot,
  stale: ProfileCustomizationUpdateRequest,
  recovered: ProfileCustomizationUpdateRequest[],
  outcome: "edit-conflict" | "stale-edit" = "edit-conflict",
) {
  const uid = initial.owner.loginUid;
  const observed = observeDatabase({
    beforeFirstBatch: async () => {
      const current = createProfileCustomizationRepository(testEnv);
      for (const edit of recovered)
        await current.updateCustomization(uid, edit, async () => undefined);
    },
  });
  const repository = createProfileCustomizationRepository(testEnv, {
    d1: observed.database,
  });
  await expect(
    repository.updateCustomization(uid, stale, async () => undefined),
  ).resolves.toBe(outcome);
  const saved = await readCanonicalProfile(db, initial.profile.profileId);
  expect(saved?.revision).toBe(initial.profile.revision + recovered.length);
  return saved?.profile;
}

async function readProfileRow(profileId: string) {
  const row = await db
    .prepare("SELECT * FROM profile_records_canonical WHERE profile_id = ?")
    .bind(profileId)
    .first<Record<string, unknown>>();
  expect(row).not.toBeNull();
  return row!;
}

async function expectProfileUpdate(
  observed: ReturnType<typeof observeDatabase>,
  original: Record<string, unknown>,
  changes: Record<string, unknown>,
  touched?: ProfileCustomizationUpdateRequest["field"],
) {
  const updates = observed.batchQueries.flatMap((queries, batchIndex) =>
    queries.flatMap((query, statementIndex) =>
      /^\s*UPDATE profile_records_canonical\s+SET\b/.test(query)
        ? [
            {
              query,
              bindings: observed.batchBindings[batchIndex]![statementIndex]!,
            },
          ]
        : [],
    ),
  );
  expect(updates).toHaveLength(1);
  const { query, bindings } = updates[0]!;
  const assignments = query.split("SET")[1]!.split("WHERE")[0]!;
  const columns = Array.from(
    assignments.matchAll(/(?:^|,)\s*([a-z_]+)\s*=/g),
    (match) => match[1]!,
  );
  expect([...columns].sort()).toEqual(
    [...Object.keys(changes), "customization_revisions_json"].sort(),
  );
  expect(bindings).toEqual([
    ...columns
      .filter(
        (column) =>
          column !== "revision" && column !== "customization_revisions_json",
      )
      .map((column) => changes[column]),
    ...(touched ? [`$."${touched}"`] : []),
    original.profile_id,
  ]);
  const row = await readProfileRow(String(original.profile_id));
  expect(row).toEqual({
    ...original,
    ...changes,
    customization_revisions_json: expect.any(String),
  });
  expect(JSON.parse(String(row.customization_revisions_json))).toEqual({
    floor: 1,
    seen: changes.revision,
    ...(touched ? { [touched]: changes.revision } : {}),
  });
}

async function mergeOwner(
  source: CanonicalProfileMutationSnapshot,
  target: CanonicalProfileMutationSnapshot,
): Promise<void> {
  await commitCanonicalPlan(db, {
    expectations: [
      { kind: "profile-revision", ...source.profile },
      { kind: "profile-revision", ...target.profile },
      { kind: "login-owner-revision", ...source.owner },
      {
        kind: "merge-target-absent",
        sourceProfileId: source.profile.profileId,
      },
    ],
    mutations: [
      {
        kind: "update-login-owner",
        value: {
          ...source.owner,
          profileId: target.profile.profileId,
          updatedAtMs: 3_000,
        },
      },
      {
        kind: "retire-profile-with-redirect",
        profile: materializeCanonicalProfile({
          ...source.profile,
          state: "retiring",
          mergedIntoProfileId: target.profile.profileId,
          mergedAtMs: 3_000,
          updatedAtMs: 3_000,
        }),
        redirect: {
          sourceProfileId: source.profile.profileId,
          targetProfileId: target.profile.profileId,
          mergedAtMs: 3_000,
          opId: "mutation-test-merge",
        },
      },
    ],
  });
}

describe("canonical profile mutation reads", () => {
  beforeAll(async () => {
    await applyRetiredProfileMigrations(
      db,
      testEnv.TEST_PROFILE_D1_MIGRATIONS,
      "c".repeat(64),
    );
  });

  describe("paired mutable rating reads", () => {
    it("reads both mutable profiles in one ordered two-query batch", async () => {
      const player = await createProfile(
        { rating: 0, nonce: 0, totalManaPoints: 0, emoji: 0 },
        { gameplayEmoji: 0 },
      );
      const opponent = await createProfile(
        {},
        {
          emojiPresent: false,
          gameplayEmoji: 0,
          winPresent: false,
          sortPresence: { rating: false, nonce: false, mp: true, gum: false },
          sortValues: { mp: null, gum: null },
        },
      );
      const observed = observeDatabase({ forbidStandaloneReads: true });
      await expect(
        readMutableRatingProfiles(observed.database, {
          playerLoginUid: player.owner.loginUid,
          opponentLoginUid: opponent.owner.loginUid,
        }),
      ).resolves.toEqual({
        player: mutableSnapshot(player),
        opponent: mutableSnapshot(opponent),
      });
      expect(observed.firstQueries).toHaveLength(0);
      expect(observed.batchQueries.map((queries) => queries.length)).toEqual([
        2,
      ]);
      expect(observed.batchBindings).toEqual([
        [[player.owner.loginUid], [opponent.owner.loginUid]],
      ]);
      expect(observed.batchQueries[0]!.join("\n")).not.toMatch(
        /profile_february_opponents_canonical|profile_auth_methods_canonical|profile_auth_recovery_jobs_canonical|FROM profile_login_owners_canonical\s+WHERE profile_id/,
      );
    });

    it.each([
      ["player", true, false],
      ["opponent", false, true],
      ["both", true, true],
    ])(
      "returns null for missing %s logins",
      async (_label, missingPlayer, missingOpponent) => {
        const existing = await createProfile();
        const observed = observeDatabase({ forbidStandaloneReads: true });
        await expect(
          readMutableRatingProfiles(observed.database, {
            playerLoginUid: missingPlayer
              ? "missing-rating-player"
              : existing.owner.loginUid,
            opponentLoginUid: missingOpponent
              ? "missing-rating-opponent"
              : existing.owner.loginUid,
          }),
        ).resolves.toEqual({
          player: missingPlayer ? null : mutableSnapshot(existing),
          opponent: missingOpponent ? null : mutableSnapshot(existing),
        });
        expect(observed.batchQueries.map((queries) => queries.length)).toEqual([
          2,
        ]);
      },
    );

    it("keeps both roles when logins share a canonical profile", async () => {
      const source = await createProfile();
      const target = await createProfile();
      const expectedProfile = mutableSnapshot(target).profile;
      await mergeOwner(source, target);
      const observed = observeDatabase({ forbidStandaloneReads: true });
      for (const playerLoginUid of [
        source.owner.loginUid,
        target.owner.loginUid,
      ]) {
        const result = await readMutableRatingProfiles(observed.database, {
          playerLoginUid,
          opponentLoginUid: target.owner.loginUid,
        });
        expect(result.player?.owner.loginUid).toBe(playerLoginUid);
        expect(result.opponent?.owner).toEqual(target.owner);
        expect(result.player?.profile).toEqual(expectedProfile);
        expect(result.opponent?.profile).toEqual(expectedProfile);
      }
      expect(observed.batchQueries.map((queries) => queries.length)).toEqual([
        2, 2,
      ]);
    });

    it.each(["before", "after"] as const)(
      "keeps owner and profile coherent when a merge occurs %s the batch",
      async (timing) => {
        const source = await createProfile({ rating: 1200 });
        const target = await createProfile({ rating: 1800 });
        const merge = () => mergeOwner(source, target);
        const observed = observeDatabase({
          forbidStandaloneReads: true,
          ...(timing === "before"
            ? { beforeFirstBatch: merge }
            : { afterFirstBatch: merge }),
        });
        const result = await readMutableRatingProfiles(observed.database, {
          playerLoginUid: source.owner.loginUid,
          opponentLoginUid: target.owner.loginUid,
        });
        expect(result.opponent).toEqual(mutableSnapshot(target));
        expect(result.player).toEqual(
          timing === "before"
            ? {
                owner: {
                  ...source.owner,
                  profileId: target.profile.profileId,
                  revision: 2,
                  updatedAtMs: 3_000,
                },
                profile: mutableSnapshot(target).profile,
              }
            : mutableSnapshot(source),
        );
        expect(observed.batchQueries.map((queries) => queries.length)).toEqual([
          2,
        ]);
      },
    );

    it.each([
      ["dangling player owner", 0, { profile_id: null, payload_json: null }],
      [
        "player login mismatch",
        0,
        { canonical_owner_login_uid: "another-login" },
      ],
      [
        "opponent profile mismatch",
        1,
        { canonical_owner_profile_id: "another-profile" },
      ],
      ["invalid player owner", 0, { canonical_owner_revision: 0 }],
      ["invalid opponent profile", 1, { revision: 0 }],
      ["invalid player payload", 0, { payload_json: "{}" }],
      ["invalid opponent gameplay emoji", 1, { gameplay_emoji: "0" }],
      [
        "retiring player",
        0,
        { state: "retiring", merged_into_profile_id: "target" },
      ],
      [
        "active opponent redirect",
        1,
        { canonical_merge_source_profile_id: "source" },
      ],
    ] as const)("rejects a corrupt %s", async (_label, index, changes) => {
      const initial = await createProfile();
      const observed = observeDatabase({
        forbidStandaloneReads: true,
        mapBatchResults: (results) =>
          results.map((result, resultIndex) =>
            resultIndex === index
              ? {
                  ...result,
                  results: result.results.map((row) => ({
                    ...row,
                    ...changes,
                  })),
                }
              : result,
          ),
      });
      await expect(
        readMutableRatingProfiles(observed.database, {
          playerLoginUid: initial.owner.loginUid,
          opponentLoginUid: initial.owner.loginUid,
        }),
      ).rejects.toBeInstanceOf(CanonicalProfileCorruption);
    });

    it("preserves D1 read failures", async () => {
      const failure = new Error("rating-d1-read-failed");
      const observed = observeDatabase({
        forbidStandaloneReads: true,
        beforeFirstBatch: async () => {
          throw failure;
        },
      });
      await expect(
        readMutableRatingProfiles(observed.database, {
          playerLoginUid: "player",
          opponentLoginUid: "opponent",
        }),
      ).rejects.toBe(failure);
      expect(observed.batchQueries.map((queries) => queries.length)).toEqual([
        2,
      ]);
    });
  });

  it("reads the owner and complete mutable profile in one query", async () => {
    const initial = await createProfile(
      { eth: "0xwallet", sol: "sol-wallet" },
      {
        emojiPresent: false,
        gameplayEmoji: 0,
        winPresent: false,
        sortPresence: {
          rating: false,
          mp: true,
          nonce: true,
          dust: true,
          slime: true,
          gum: false,
          metal: true,
          ice: true,
        },
        sortValues: {
          rating: null,
          mp: null,
          nonce: null,
          dust: 1,
          slime: 2,
          gum: null,
          metal: 4,
          ice: 5,
        },
      },
    );
    const observed = observeDatabase();
    await expect(
      readCanonicalProfileMutationByLogin(
        observed.database,
        initial.owner.loginUid,
      ),
    ).resolves.toEqual(initial);
    expect(observed.firstQueries).toHaveLength(1);
    expect(observed.batchQueries).toHaveLength(0);
    expect(observed.firstQueries[0]).not.toMatch(
      /profile_auth_methods_canonical|profile_auth_recovery_jobs_canonical|profile_february_opponents_canonical/,
    );
  });

  it("returns null for a missing login without a second observation", async () => {
    const observed = observeDatabase();
    await expect(
      readCanonicalProfileMutationByLogin(
        observed.database,
        "missing-mutation-login",
      ),
    ).resolves.toBeNull();
    expect(observed.firstQueries).toHaveLength(1);
  });

  it.each([
    ["dangling owner", { profile_id: null, payload_json: null }],
    ["owner login mismatch", { canonical_owner_login_uid: "another-login" }],
    [
      "owner profile mismatch",
      { canonical_owner_profile_id: "another-profile" },
    ],
    ["owner revision", { canonical_owner_revision: 0 }],
    ["owner timestamp", { canonical_owner_created_at_ms: -1 }],
    ["profile revision", { revision: 0 }],
    ["profile payload", { payload_json: "{}" }],
    ["gameplay emoji", { gameplay_emoji: 0 }],
    ["username key", { username_key: "unexpected-name" }],
    ["sort presence", { rating_sort_present: 0 }],
    ["gameplay emoji", { gameplay_emoji: "{}" }],
    [
      "retiring profile",
      { state: "retiring", merged_into_profile_id: "target" },
    ],
    ["active merge mapping", { canonical_merge_source_profile_id: "source" }],
  ])(
    "rejects corrupt %s without treating it as missing",
    async (_name, changes) => {
      const initial = await createProfile();
      const observed = observeDatabase({
        mapMutationRow: (row) => ({ ...row, ...changes }),
      });
      await expect(
        readCanonicalProfileMutationByLogin(
          observed.database,
          initial.owner.loginUid,
        ),
      ).rejects.toBeInstanceOf(CanonicalProfileCorruption);
      expect(observed.firstQueries).toHaveLength(1);
    },
  );

  it("preserves legacy and sparse fields through a customization update", async () => {
    const initial = await createProfile(
      {},
      {
        emojiPresent: false,
        gameplayEmoji: 0,
        winPresent: false,
        sortPresence: { rating: false, nonce: false, mp: true },
        sortValues: { mp: null },
      },
    );
    const original = await readProfileRow(initial.profile.profileId);
    const observed = observeDatabase();
    await expect(
      createProfileCustomizationRepository(testEnv, {
        d1: observed.database,
        now: () => 4_000,
      }).updateCustomization(
        initial.owner.loginUid,
        { field: "cardBackgroundId", value: 4 },
        async () => undefined,
      ),
    ).resolves.toBe("updated");
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toEqual({
      ...initial.profile,
      profile: { ...initial.profile.profile, cardBackgroundId: 4 },
      revision: 2,
      updatedAtMs: 4_000,
    });
    expect(observed.firstQueries).toHaveLength(1);
    expect(observed.allQueries).toHaveLength(0);
    expect(observed.batchQueries.map((queries) => queries.length)).toEqual([6]);
    await expectProfileUpdate(
      observed,
      original,
      {
        payload_json: JSON.stringify({
          ...initial.profile.profile,
          cardBackgroundId: 4,
        }),
        updated_at_ms: 4_000,
        revision: 2,
      },
      "cardBackgroundId",
    );
  });

  it("retries overlapping background edits from an older client", async () => {
    const initial = await createProfile({ cardBackgroundId: 7 });
    const uid = initial.owner.loginUid;
    const observed = observeDatabase({
      beforeFirstBatch: async () => {
        await createProfileCustomizationRepository(testEnv).updateCustomization(
          uid,
          { field: "cardBackgroundId", value: 8 },
          async () => undefined,
        );
      },
    });
    const repo = createProfileCustomizationRepository(testEnv, {
      d1: observed.database,
    });
    await expect(
      repo.updateCustomization(
        uid,
        { field: "cardBackgroundId", value: 9 },
        async () => undefined,
      ),
    ).resolves.toBe("updated");
    const saved = await readCanonicalProfile(db, initial.profile.profileId);
    expect(saved?.profile.cardBackgroundId).toBe(9);
    expect(observed.firstQueries).toHaveLength(2);
  });

  it("acknowledges guarded appearance edits at the revision committed after rebase", async () => {
    const initial = await createProfile({
      cardBackgroundId: 7,
      cardSubtitleId: 0,
      profileCounter: "gp",
      emoji: 2,
      aura: "none",
    });
    const uid = initial.owner.loginUid;
    const observed = observeDatabase({
      beforeFirstBatch: async () => {
        await createProfileCustomizationRepository(testEnv).updateCustomization(
          uid,
          { field: "completedProblems", value: ["one", "two"] },
          async () => undefined,
        );
      },
    });
    const repository = createProfileCustomizationRepository(testEnv, {
      d1: observed.database,
    });
    for (const [index, request] of (
      [
        { field: "cardBackgroundId", value: 9, ifCurrent: 7 },
        { field: "cardSubtitleId", value: 4, ifCurrent: 0 },
        { field: "profileCounter", value: "mp", ifCurrent: "gp" },
        {
          field: "emojiAndAura",
          value: { emoji: 0, aura: "none" },
          ifCurrent: { emoji: 2, aura: "none" },
        },
      ] as const
    ).entries()) {
      const applied = await repository.updateCustomization(
        uid,
        { ...request, ifProfileRevision: initial.profile.revision },
        async () => undefined,
      );
      const saved = await readCanonicalProfile(db, initial.profile.profileId);
      expect(applied).toEqual({
        field: request.field,
        value: request.value,
        revision: 3 + index,
      });
      expect(saved?.revision).toBe(3 + index);
    }
  });

  it("rejects replay if the current field already changed before its first database read", async () => {
    await expectSupersededEdit(
      await createProfile({ cardBackgroundId: 10 }),
      { field: "cardBackgroundId", value: 9, ifCurrent: 8 },
      [],
      "stale-edit",
    );
  });

  it.each([
    {
      field: "cardBackgroundId",
      undo: { field: "cardBackgroundId", value: 7, ifCurrent: 7 },
      late: { field: "cardBackgroundId", value: 8, ifCurrent: 7 },
    },
    {
      field: "cardStickers",
      undo: { field: "cardStickers", slot: "mana", value: {}, ifCurrent: null },
      late: {
        field: "cardStickers",
        slot: "mana",
        value: { mana: "blue-mana" },
        ifCurrent: null,
      },
    },
  ] as const)(
    "rejects a delayed $field save that arrives after a recovered Undo",
    async ({ field, undo, late }) => {
      const initial = await createProfile({
        cardBackgroundId: 7,
        cardStickers: {},
      });
      const repo = createProfileCustomizationRepository(testEnv);
      const submit = (edit: ProfileCustomizationUpdateRequest) =>
        repo.updateCustomization(
          initial.owner.loginUid,
          {
            ...edit,
            ifProfileRevision: initial.profile.revision,
            ifProfileId: initial.profile.profileId,
          },
          async () => undefined,
        );
      const recovered = await submit(undo);
      await expect(submit(late)).resolves.toBe("edit-conflict");
      expect(recovered).toEqual({ field, value: undo.value, revision: 2 });
      const saved = await readCanonicalProfile(db, initial.profile.profileId);
      expect(saved?.revision).toBe(2);
      expect(saved?.profile[field]).toEqual(undo.value);
    },
  );

  it("returns the merged profile when a guarded edit retries across progress, mining and another field", async () => {
    const initial = await createProfile({
      cardBackgroundId: 7,
      cardSubtitleId: 0,
    });
    const uid = initial.owner.loginUid;
    const writer = createProfileCustomizationRepository(testEnv);
    const mining = {
      lastRockDate: "2026-09-11",
      materials: { dust: 0, slime: 3, gum: 4, metal: 5, ice: 6 },
    };
    await writer.updateCustomization(
      uid,
      { field: "completedProblems", value: ["one", "two"] },
      async () => undefined,
    );
    const observed = observeDatabase({
      beforeFirstBatch: async () => {
        const snapshot =
          await createMiningRepository(testEnv).getOwnedProfileSnapshot(uid);
        await expect(snapshot!.commitMining(mining)).resolves.toBe("updated");
        await writer.updateCustomization(
          uid,
          { field: "cardSubtitleId", value: 4 },
          async () => undefined,
        );
      },
    });
    const applied = await createProfileCustomizationRepository(testEnv, {
      d1: observed.database,
    }).updateCustomization(
      uid,
      {
        field: "cardBackgroundId",
        value: 8,
        ifCurrent: 7,
        ifProfileRevision: initial.profile.revision,
        ifProfileId: initial.profile.profileId,
      },
      async () => undefined,
    );
    const profile = {
      ...initial.profile.profile,
      completedProblemIds: ["one", "two"],
      mining,
      cardBackgroundId: 8,
      cardSubtitleId: 4,
    };
    expect(observed.batchQueries).toHaveLength(2);
    expect(applied).toEqual({
      field: "cardBackgroundId",
      value: 8,
      revision: 5,
      profile: { ...profile, profileRevision: 5 },
    });
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toMatchObject({
      revision: 5,
      profile,
    });
  });

  it("keeps sticker guards independent and rejects a delayed placement after removal", async () => {
    const initial = await createProfile({ cardStickers: {} });
    const repo = createProfileCustomizationRepository(testEnv);
    const submit = (edit: ProfileCustomizationUpdateRequest) =>
      repo.updateCustomization(
        initial.owner.loginUid,
        { ifProfileRevision: initial.profile.revision, ...edit },
        async () => undefined,
      );
    const place = {
      field: "cardStickers",
      slot: "mana",
      value: { mana: "blue-mana" },
      ifCurrent: null,
    } as const;
    await expect(submit(place)).resolves.toMatchObject({ revision: 2 });
    await expect(submit(place)).resolves.toBe("stale-edit");
    await expect(
      submit({
        field: "cardStickers",
        slot: "bottom-left",
        value: { "bottom-left": "heart" },
        ifCurrent: null,
      }),
    ).resolves.toEqual({
      field: "cardStickers",
      value: { mana: "blue-mana", "bottom-left": "heart" },
      revision: 3,
    });
    await expect(
      submit({
        ...place,
        value: {},
        ifCurrent: "blue-mana",
        ifProfileRevision: 2,
      }),
    ).resolves.toEqual({
      field: "cardStickers",
      value: { "bottom-left": "heart" },
      revision: 4,
    });
    await expect(submit(place)).resolves.toBe("edit-conflict");
    const saved = await readCanonicalProfile(db, initial.profile.profileId);
    expect(saved?.revision).toBe(4);
    expect(saved?.profile.cardStickers).toEqual({ "bottom-left": "heart" });
  });

  it("refuses to replay a guarded edit onto a merged profile with the same value and revision", async () => {
    const source = await createProfile({ cardBackgroundId: 7 });
    const target = await createProfile({ cardBackgroundId: 7 });
    const observed = observeDatabase({
      beforeFirstBatch: () => mergeOwner(source, target),
    });
    const repo = createProfileCustomizationRepository(testEnv, {
      d1: observed.database,
    });
    const submit = () =>
      repo.updateCustomization(
        source.owner.loginUid,
        {
          field: "cardBackgroundId",
          value: 8,
          ifCurrent: 7,
          ifProfileRevision: source.profile.revision,
          ifProfileId: source.profile.profileId,
        },
        async () => undefined,
      );
    await expect(submit()).resolves.toBe("edit-conflict");
    expect(observed.firstQueries).toHaveLength(2);
    await expect(submit()).resolves.toBe("edit-conflict");
    expect(observed.batchQueries).toHaveLength(1);
    await expect(
      readCanonicalProfile(db, target.profile.profileId),
    ).resolves.toEqual(target.profile);
  });

  it.each([false, true])(
    "rejects guards spanning an older writer with existing history %s",
    async (tracked) => {
      const initial = await createProfile({ cardBackgroundId: 7 });
      const uid = initial.owner.loginUid;
      const repo = createProfileCustomizationRepository(testEnv);
      const unrelated = () =>
        repo.updateCustomization(
          uid,
          { field: "cardSubtitleId", value: 4 },
          async () => undefined,
        );
      const submit = (ifProfileRevision: number) =>
        repo.updateCustomization(
          uid,
          {
            field: "cardBackgroundId",
            value: 8,
            ifCurrent: 7,
            ifProfileRevision,
          },
          async () => undefined,
        );
      if (tracked) await unrelated();
      const base = tracked ? 2 : 1;
      await db
        .prepare(
          "UPDATE profile_records_canonical SET revision = revision + 1 WHERE profile_id = ?",
        )
        .bind(initial.profile.profileId)
        .run();
      await expect(submit(base)).resolves.toBe("edit-conflict");
      await unrelated();
      await expect(submit(base)).resolves.toBe("edit-conflict");
      await expect(submit(base + 3)).resolves.toBe("edit-conflict");
      await expect(submit(base + 1)).resolves.toEqual({
        field: "cardBackgroundId",
        value: 8,
        revision: base + 3,
      });
    },
  );

  it.each([
    { recovered: [9] },
    { recovered: [7] },
    { recovered: [9, 7] },
  ] as const)(
    "keeps recovered background saves $recovered when an older keepalive conflicts",
    async ({ recovered }) => {
      const saved = await expectSupersededEdit(
        await createProfile({ cardBackgroundId: 7 }),
        { field: "cardBackgroundId", value: 8, ifCurrent: 7 },
        recovered.map((value) => ({ field: "cardBackgroundId", value })),
        recovered.at(-1) === 7 ? "edit-conflict" : "stale-edit",
      );
      expect(saved?.cardBackgroundId).toBe(recovered.at(-1));
    },
  );

  it("protects a recovered Undo followed by an unrelated edit before the reread", async () => {
    const saved = await expectSupersededEdit(
      await createProfile({ cardBackgroundId: 7 }),
      { field: "cardBackgroundId", value: 8, ifCurrent: 7 },
      [
        { field: "cardBackgroundId", value: 7 },
        { field: "cardSubtitleId", value: 4 },
      ],
    );
    expect(saved).toMatchObject({ cardBackgroundId: 7, cardSubtitleId: 4 });
  });

  it("preserves Undo back to a default Mon when the previous selection was implicit", async () => {
    const initial = await createProfile({ profileMons: null });
    const defaults = getDefaultMonsSelection(initial.profile.profileId);
    const saved = await expectSupersededEdit(
      initial,
      {
        field: "profileMons",
        slot: "demon",
        ifCurrent: defaults.demon,
        value: { ...defaults, demon: defaults.demon ? 0 : 1 },
      },
      [{ field: "profileMons", slot: "demon", value: defaults }],
    );
    expect(saved?.profileMons).toEqual(defaults);
  });

  it.each(
    ["sticker", "selected Mon", "default Mon"].flatMap((kind) =>
      [1, 2].map((commits) => ({ kind, commits })),
    ),
  )(
    "applies a legacy Undo for $kind after $commits concurrent commits",
    async ({ kind, commits }) => {
      const initial = await createProfile({
        cardStickers: {},
        profileMons:
          kind === "selected Mon"
            ? { demon: 0, angel: 0, drainer: 0, spirit: 0, mystic: 0 }
            : null,
      });
      const uid = initial.owner.loginUid;
      const mons =
        initial.profile.profile.profileMons ??
        getDefaultMonsSelection(initial.profile.profileId);
      const undo: ProfileSelection =
        kind === "sticker"
          ? {
              field: "cardStickers",
              value: commits === 1 ? {} : { "bottom-left": "heart" },
            }
          : {
              field: "profileMons",
              value:
                commits === 1 ? mons : { ...mons, demon: mons.demon ? 0 : 1 },
            };
      const edit: ProfileSelection =
        undo.field === "cardStickers"
          ? { field: undo.field, value: { ...undo.value, mana: "blue-mana" } }
          : {
              field: undo.field,
              value: { ...undo.value, angel: mons.angel ? 0 : 1 },
            };
      const observed = observeDatabase({
        beforeFirstBatch: async () => {
          const writer = createProfileCustomizationRepository(testEnv);
          if (commits === 2)
            await writer.updateCustomization(uid, undo, async () => undefined);
          await writer.updateCustomization(uid, edit, async () => undefined);
        },
      });
      const repo = createProfileCustomizationRepository(testEnv, {
        d1: observed.database,
      });
      const authorized: Array<ProfileSelection | undefined> = [];
      await expect(
        repo.updateCustomization(uid, undo, async (_profile, selection) => {
          authorized.push(selection);
        }),
      ).resolves.toBe("updated");
      const saved = await readCanonicalProfile(db, initial.profile.profileId);
      expect(saved?.revision).toBe(initial.profile.revision + commits + 1);
      expect(saved?.profile[undo.field]).toEqual(undo.value);
      expect(authorized).toEqual([undefined, undo]);
    },
  );

  it("rebases a legacy sticker edit without losing a concurrent slot or skipping authorization", async () => {
    const initial = await createProfile({
      cardStickers: { "bottom-right": "star" },
    });
    const uid = initial.owner.loginUid;
    const observed = observeDatabase({
      beforeFirstBatch: async () => {
        await createProfileCustomizationRepository(testEnv).updateCustomization(
          uid,
          {
            field: "cardStickers",
            slot: "big-mon-top-right",
            value: { "big-mon-top-right": "gate" },
          },
          async () => undefined,
        );
      },
    });
    const repo = createProfileCustomizationRepository(testEnv, {
      d1: observed.database,
    });
    const authorized: Array<ProfileSelection | undefined> = [];
    await expect(
      repo.updateCustomization(
        uid,
        { field: "cardStickers", value: { "bottom-left": "heart" } },
        async (_profile, selection) => {
          authorized.push(selection);
        },
      ),
    ).resolves.toBe("updated");
    const expected = { "bottom-left": "heart", "big-mon-top-right": "gate" };
    expect(authorized).toEqual([
      undefined,
      { field: "cardStickers", value: expected },
    ]);
    const saved = await readCanonicalProfile(db, initial.profile.profileId);
    expect(saved?.profile.cardStickers).toEqual(expected);
  });

  it("merges a legacy Mon change from defaults with a concurrent selection", async () => {
    const initial = await createProfile({ profileMons: null });
    const uid = initial.owner.loginUid;
    const defaults = getDefaultMonsSelection(initial.profile.profileId);
    const angel = defaults.angel ? 0 : 1;
    const demon = defaults.demon ? 0 : 1;
    const observed = observeDatabase({
      beforeFirstBatch: async () => {
        await createProfileCustomizationRepository(testEnv).updateCustomization(
          uid,
          { field: "profileMons", value: { ...defaults, angel } },
          async () => undefined,
        );
      },
    });
    const repo = createProfileCustomizationRepository(testEnv, {
      d1: observed.database,
    });
    await expect(
      repo.updateCustomization(
        uid,
        { field: "profileMons", value: { ...defaults, demon } },
        async () => undefined,
      ),
    ).resolves.toBe("updated");
    const saved = await readCanonicalProfile(db, initial.profile.profileId);
    expect(saved?.profile.profileMons).toEqual({ ...defaults, demon, angel });
  });

  it("rechecks the sticker precondition after a concurrent placement", async () => {
    const saved = await expectSupersededEdit(
      await createProfile({ cardStickers: {} }),
      {
        field: "cardStickers",
        slot: "mana",
        value: { mana: "blue-mana" },
        ifCurrent: null,
      },
      [{ field: "cardStickers", slot: "mana", value: { mana: "metal-mana" } }],
      "stale-edit",
    );
    expect(saved?.cardStickers).toEqual({ mana: "metal-mana" });
  });

  it("protects a legacy Undo that leaves the whole sticker map unchanged", async () => {
    const initial = await createProfile({ cardStickers: {} });
    const saved = await expectSupersededEdit(
      initial,
      {
        field: "cardStickers",
        slot: "mana",
        value: { mana: "blue-mana" },
        ifCurrent: null,
        ifProfileRevision: initial.profile.revision,
      },
      [{ field: "cardStickers", value: {} }],
    );
    expect(saved?.cardStickers).toEqual({});
  });

  it("rebases a Mon slot on the latest selection and reauthorizes it after a conflict", async () => {
    const base = {
      demon: 0,
      angel: 2,
      drainer: 0,
      spirit: 0,
      mystic: 0,
    } as const;
    const concurrent = { ...base, drainer: 5, spirit: 1 } as const;
    const initial = await createProfile({ profileMons: base });
    const observed = observeDatabase({
      beforeFirstBatch: async () => {
        await expect(
          createProfileCustomizationRepository(testEnv).updateCustomization(
            initial.owner.loginUid,
            { field: "profileMons", value: concurrent },
            async () => undefined,
          ),
        ).resolves.toBe("updated");
      },
    });
    const authorized: Array<ProfileSelection | undefined> = [];
    const applied = await createProfileCustomizationRepository(testEnv, {
      d1: observed.database,
    }).updateCustomization(
      initial.owner.loginUid,
      {
        field: "profileMons",
        slot: "demon",
        ifCurrent: 0,
        ifProfileRevision: initial.profile.revision,
        value: { ...base, demon: 1, angel: 0 },
      },
      async (_profile, selection) => {
        authorized.push(selection);
      },
    );
    const expected = {
      field: "profileMons",
      value: { ...concurrent, demon: 1 },
    };
    expect(authorized).toEqual([
      { field: "profileMons", value: { ...base, demon: 1 } },
      expected,
    ]);
    expect(applied).toEqual({ ...expected, revision: 3 });
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toMatchObject({
      revision: 3,
      profile: { profileMons: expected.value },
    });
  });

  it("uses the profile's default Mons for untouched slots on the first edit", async () => {
    const initial = await createProfile({ profileMons: null });
    const defaults = getDefaultMonsSelection(initial.profile.profileId);
    const demon = defaults.demon === 0 ? 1 : 0;
    const applied = await createProfileCustomizationRepository(
      testEnv,
    ).updateCustomization(
      initial.owner.loginUid,
      {
        field: "profileMons",
        slot: "demon",
        value: { demon, angel: 0, drainer: 5, spirit: 0, mystic: 0 },
      },
      async () => undefined,
    );
    const expected = { ...defaults, demon };
    expect(applied).toEqual({
      field: "profileMons",
      value: expected,
      revision: 2,
    });
    const saved = await readCanonicalProfile(db, initial.profile.profileId);
    expect(saved?.profile.profileMons).toEqual(expected);
  });

  it("adds and removes a single sticker while ignoring stale unrelated slots", async () => {
    const base = {
      "bottom-left": "heart",
      "big-mon-top-right": "gate",
    } as const;
    const initial = await createProfile({ cardStickers: base });
    const repository = createProfileCustomizationRepository(testEnv);
    for (const [value, expected] of [
      [{ mana: "blue-mana" }, { ...base, mana: "blue-mana" }],
      [{ "bottom-right": "cursor" }, base],
    ] as const) {
      const applied = await repository.updateCustomization(
        initial.owner.loginUid,
        { field: "cardStickers", slot: "mana", value },
        async (_profile, selection) => {
          expect(selection).toEqual({ field: "cardStickers", value: expected });
        },
      );
      expect(applied).toMatchObject({ field: "cardStickers", value: expected });
      const saved = await readCanonicalProfile(db, initial.profile.profileId);
      expect(saved?.profile.cardStickers).toEqual(expected);
    }
  });

  it("increments the revision for an unchanged customization at the same timestamp", async () => {
    const initial = await createProfile();
    const original = await readProfileRow(initial.profile.profileId);
    const observed = observeDatabase();
    let authorizations = 0;
    await expect(
      createProfileCustomizationRepository(testEnv, {
        d1: observed.database,
        now: () => initial.profile.updatedAtMs,
      }).updateCustomization(
        initial.owner.loginUid,
        { field: "tutorialCompleted", value: true },
        async () => {
          authorizations++;
        },
      ),
    ).resolves.toBe("updated");
    expect(authorizations).toBe(1);
    expect(observed.firstQueries).toHaveLength(1);
    expect(observed.allQueries).toHaveLength(0);
    expect(observed.batchQueries.map((queries) => queries.length)).toEqual([6]);
    await expectProfileUpdate(observed, original, { revision: 2 });
  });

  it.each([-1, 0, 999, 1_000.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an invalid profile update timestamp %s without writing",
    async (updatedAtMs) => {
      const initial = await createProfile();
      const original = await readProfileRow(initial.profile.profileId);
      const customization = observeDatabase();
      await expect(
        createProfileCustomizationRepository(testEnv, {
          d1: customization.database,
          now: () => updatedAtMs,
        }).updateCustomization(
          initial.owner.loginUid,
          { field: "cardBackgroundId", value: 4 },
          async () => undefined,
        ),
      ).rejects.toThrow("invalid-canonical-profile");
      expect(customization.firstQueries).toHaveLength(1);
      expect(customization.batchQueries).toHaveLength(0);

      const username = observeDatabase();
      await expect(
        createUsernameRepository(testEnv, {
          d1: username.database,
          now: () => updatedAtMs,
        }).editUsername(
          initial.owner.loginUid,
          `Invalid${crypto.randomUUID()}`,
        ),
      ).rejects.toBeInstanceOf(UsernameRepositoryFailure);
      expect(username.firstQueries).toHaveLength(2);
      expect(username.batchQueries).toHaveLength(0);

      const mining = observeDatabase();
      const profile = await createMiningRepository(testEnv, {
        d1: mining.database,
        now: () => updatedAtMs,
      }).getOwnedProfileSnapshot(initial.owner.loginUid);
      await expect(profile!.commitMining(profile!.mining)).rejects.toThrow(
        "invalid-canonical-profile",
      );
      expect(mining.firstQueries).toHaveLength(1);
      expect(mining.batchQueries).toHaveLength(0);
      await expect(readProfileRow(initial.profile.profileId)).resolves.toEqual(
        original,
      );
    },
  );

  it("replaces a legacy emoji with zero without changing sparse fields", async () => {
    const initial = await createProfile(
      { aura: "rainbow" },
      {
        emojiPresent: false,
        gameplayEmoji: 0,
        winPresent: false,
        sortPresence: { rating: false, nonce: false, mp: true },
        sortValues: { mp: null },
      },
    );
    const original = await readProfileRow(initial.profile.profileId);
    const observed = observeDatabase();
    await expect(
      createProfileCustomizationRepository(testEnv, {
        d1: observed.database,
        now: () => 4_000,
      }).updateCustomization(
        initial.owner.loginUid,
        { field: "emojiAndAura", value: { emoji: 0, aura: "none" } },
        async () => undefined,
      ),
    ).resolves.toBe("updated");
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toEqual({
      ...initial.profile,
      profile: { ...initial.profile.profile, emoji: 0, aura: "none" },
      emojiPresent: true,
      gameplayEmoji: 0,
      revision: 2,
      updatedAtMs: 4_000,
    });
    expect(observed.firstQueries).toHaveLength(1);
    expect(observed.allQueries).toHaveLength(0);
    expect(observed.batchQueries.map((queries) => queries.length)).toEqual([6]);
    await expectProfileUpdate(
      observed,
      original,
      {
        payload_json: JSON.stringify({
          ...initial.profile.profile,
          emoji: 0,
          aura: "none",
        }),
        emoji_present: 1,
        updated_at_ms: 4_000,
        revision: 2,
      },
      "emojiAndAura",
    );
  });

  it("updates every mining sort while preserving unrelated sparse fields", async () => {
    const initial = await createProfile(
      {},
      {
        emojiPresent: false,
        gameplayEmoji: 0,
        winPresent: false,
        sortPresence: {
          rating: false,
          mp: true,
          dust: false,
          slime: false,
          gum: false,
          metal: false,
          ice: false,
        },
        sortValues: { mp: null },
      },
    );
    const mining = {
      lastRockDate: "2026-09-11",
      materials: { dust: 0, slime: 3, gum: 4, metal: 5, ice: 6 },
    };
    const original = await readProfileRow(initial.profile.profileId);
    const observed = observeDatabase();
    const snapshot = await createMiningRepository(testEnv, {
      d1: observed.database,
      now: () => 4_000,
    }).getOwnedProfileSnapshot(initial.owner.loginUid);
    expect(snapshot).not.toBeNull();
    await expect(snapshot!.commitMining(mining)).resolves.toBe("updated");
    expect(observed.allQueries).toHaveLength(0);
    expect(observed.firstQueries).toHaveLength(1);
    expect(observed.batchQueries).toHaveLength(1);
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toEqual({
      ...initial.profile,
      profile: { ...initial.profile.profile, mining },
      sortPresence: {
        ...initial.profile.sortPresence,
        dust: true,
        slime: true,
        gum: true,
        metal: true,
        ice: true,
      },
      sortValues: { ...initial.profile.sortValues, ...mining.materials },
      revision: 2,
      updatedAtMs: 4_000,
    });
    await expectProfileUpdate(observed, original, {
      payload_json: JSON.stringify({ ...initial.profile.profile, mining }),
      ...Object.fromEntries(
        Object.entries(mining.materials).flatMap(([material, value]) => [
          [`${material}_sort`, value],
          [`${material}_sort_present`, 1],
        ]),
      ),
      updated_at_ms: 4_000,
      revision: 2,
    });
  });

  it.each(["customization", "mining"] as const)(
    "increments the revision for an unchanged %s value and timestamp",
    async (operation) => {
      const initial = await createProfile({ cardBackgroundId: 4 });
      const original = await readProfileRow(initial.profile.profileId);
      const observed = observeDatabase();
      const dependencies = {
        d1: observed.database,
        now: () => initial.profile.updatedAtMs,
      };
      if (operation === "customization") {
        let authorizations = 0;
        await expect(
          createProfileCustomizationRepository(
            testEnv,
            dependencies,
          ).updateCustomization(
            initial.owner.loginUid,
            { field: "cardBackgroundId", value: 4 },
            async () => {
              authorizations++;
            },
          ),
        ).resolves.toBe("updated");
        expect(authorizations).toBe(1);
      } else {
        const snapshot = await createMiningRepository(
          testEnv,
          dependencies,
        ).getOwnedProfileSnapshot(initial.owner.loginUid);
        expect(snapshot).not.toBeNull();
        await expect(snapshot!.commitMining(snapshot!.mining)).resolves.toBe(
          "updated",
        );
      }
      expect(observed.firstQueries).toHaveLength(1);
      expect(observed.allQueries).toHaveLength(0);
      expect(observed.batchQueries.map((queries) => queries.length)).toEqual([
        6,
      ]);
      await expectProfileUpdate(
        observed,
        original,
        { revision: 2 },
        operation === "customization" ? "cardBackgroundId" : undefined,
      );
    },
  );

  it("rejects a mining write after a concurrent edit without overwriting it", async () => {
    const initial = await createProfile();
    const observed = observeDatabase({
      beforeFirstBatch: async () => {
        await createProfileCustomizationRepository(testEnv, {
          now: () => 3_000,
        }).updateCustomization(
          initial.owner.loginUid,
          { field: "cardBackgroundId", value: 4 },
          async () => undefined,
        );
      },
    });
    const snapshot = await createMiningRepository(testEnv, {
      d1: observed.database,
      now: () => 4_000,
    }).getOwnedProfileSnapshot(initial.owner.loginUid);
    expect(snapshot).not.toBeNull();
    await expect(
      snapshot!.commitMining({
        lastRockDate: "2026-09-11",
        materials: { dust: 0, slime: 3, gum: 4, metal: 5, ice: 6 },
      }),
    ).resolves.toBe("conflict");
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toEqual({
      ...initial.profile,
      profile: { ...initial.profile.profile, cardBackgroundId: 4 },
      revision: 2,
      updatedAtMs: 3_000,
    });
    expect(observed.allQueries).toHaveLength(0);
    expect(observed.firstQueries).toHaveLength(1);
    expect(observed.batchQueries).toHaveLength(1);
  });

  it.each(["move", "revision"] as const)(
    "rejects a mining write after an owner %s without a profile revision change",
    async (change) => {
      const source = await createProfile();
      const target = await createProfile();
      const nextProfileId =
        change === "move" ? target.profile.profileId : source.profile.profileId;
      const observed = observeDatabase({
        beforeFirstBatch: () =>
          commitCanonicalPlan(db, {
            expectations: [{ kind: "login-owner-revision", ...source.owner }],
            mutations: [
              {
                kind: "update-login-owner",
                value: {
                  ...source.owner,
                  profileId: nextProfileId,
                  updatedAtMs: 3_000,
                },
              },
            ],
          }),
      });
      const repository = createMiningRepository(testEnv, {
        d1: observed.database,
        now: () => 4_000,
      });
      const stale = await repository.getOwnedProfileSnapshot(
        source.owner.loginUid,
      );
      expect(stale).not.toBeNull();
      const mining = {
        lastRockDate: "2026-09-11",
        materials: { dust: 9, slime: 3, gum: 4, metal: 5, ice: 6 },
      };
      await expect(stale!.commitMining(mining)).resolves.toBe("conflict");
      await expect(
        readCanonicalProfile(db, source.profile.profileId),
      ).resolves.toEqual(source.profile);
      await expect(
        readCanonicalProfile(db, target.profile.profileId),
      ).resolves.toEqual(target.profile);
      const current = await repository.getOwnedProfileSnapshot(
        source.owner.loginUid,
      );
      expect(current?.profileId).toBe(nextProfileId);
      await expect(current!.commitMining(mining)).resolves.toBe("updated");
      await expect(
        readCanonicalProfile(db, nextProfileId),
      ).resolves.toMatchObject({
        profile: { mining },
        revision: 2,
      });
      expect(observed.firstQueries).toHaveLength(2);
      expect(observed.allQueries).toHaveLength(0);
      expect(observed.batchQueries.map((queries) => queries.length)).toEqual([
        6, 6,
      ]);
      expect(observed.batchQueries[0]![2]!).toContain(
        "login_uid = ? AND profile_id = ? AND revision = ?",
      );
      expect(observed.batchBindings[0]![2]!).toEqual([
        source.owner.loginUid,
        source.owner.profileId,
        source.owner.revision,
      ]);
    },
  );

  it("rejects a mining commit when writes freeze after reading its snapshot", async () => {
    const initial = await createProfile();
    const snapshot = await createMiningRepository(testEnv, {
      now: () => 4_000,
    }).getOwnedProfileSnapshot(initial.owner.loginUid);
    expect(snapshot).not.toBeNull();
    await db
      .prepare(
        "UPDATE profile_canonical_control SET state = 'frozen' WHERE singleton = 1",
      )
      .run();
    try {
      await expect(
        snapshot!.commitMining({
          lastRockDate: "2026-09-11",
          materials: { dust: 0, slime: 3, gum: 4, metal: 5, ice: 6 },
        }),
      ).rejects.toBeInstanceOf(ProfileWritesDisabledFailure);
      await expect(
        readCanonicalProfile(db, initial.profile.profileId),
      ).resolves.toEqual(initial.profile);
    } finally {
      await db
        .prepare(
          "UPDATE profile_canonical_control SET state = 'active' WHERE singleton = 1",
        )
        .run();
    }
  });

  it("never writes when customization authorization fails", async () => {
    const initial = await createProfile();
    const observed = observeDatabase();
    const failure = new Error("not-owned");
    await expect(
      createProfileCustomizationRepository(testEnv, {
        d1: observed.database,
      }).updateCustomization(
        initial.owner.loginUid,
        { field: "cardBackgroundId", value: 4 },
        async () => {
          throw failure;
        },
      ),
    ).rejects.toBe(failure);
    expect(observed.batchQueries).toHaveLength(0);
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toEqual(initial.profile);
  });

  it("rereads and reauthorizes after a concurrent profile edit", async () => {
    const initial = await createProfile();
    const observed = observeDatabase();
    let authorizations = 0;
    const username = `Concurrent${crypto.randomUUID()}`;
    await expect(
      createProfileCustomizationRepository(testEnv, {
        d1: observed.database,
      }).updateCustomization(
        initial.owner.loginUid,
        { field: "cardBackgroundId", value: 4 },
        async () => {
          authorizations += 1;
          if (authorizations === 1) {
            await createUsernameRepository(testEnv).editUsername(
              initial.owner.loginUid,
              username,
            );
          }
        },
      ),
    ).resolves.toBe("updated");
    expect(authorizations).toBe(2);
    expect(observed.firstQueries).toHaveLength(2);
    expect(observed.batchQueries).toHaveLength(2);
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toMatchObject({
      profile: { username, cardBackgroundId: 4 },
      revision: 3,
    });
  });

  it("exhausts customization conflicts after five fresh authorizations and clocks", async () => {
    const initial = await createProfile();
    const conflict = new CanonicalProfileConflict();
    const observed = observeDatabase({ batchFailure: conflict });
    let authorizations = 0;
    let clockReads = 0;
    await expect(
      createProfileCustomizationRepository(testEnv, {
        d1: observed.database,
        now: () => {
          expect(authorizations).toBe(clockReads + 1);
          return 4_000 + clockReads++;
        },
      }).updateCustomization(
        initial.owner.loginUid,
        { field: "cardBackgroundId", value: 4 },
        async () => {
          authorizations++;
        },
      ),
    ).rejects.toBe(conflict);
    expect(authorizations).toBe(5);
    expect(clockReads).toBe(5);
    expect(observed.firstQueries).toHaveLength(5);
    expect(observed.batchQueries).toHaveLength(5);
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toEqual(initial.profile);
  });

  it("reauthorizes against the new owner's wallets after a concurrent merge", async () => {
    const source = await createProfile({ eth: "0xsource", sol: "sol-source" });
    const target = await createProfile({ eth: "0xtarget", sol: "sol-target" });
    const authorizations: Array<{
      documentName: string;
      eth: string;
      sol: string;
    }> = [];
    const observed = observeDatabase();
    await expect(
      createProfileCustomizationRepository(testEnv, {
        d1: observed.database,
      }).updateCustomization(
        source.owner.loginUid,
        { field: "cardBackgroundId", value: 4 },
        async (profile) => {
          authorizations.push(profile);
          if (authorizations.length === 1) await mergeOwner(source, target);
        },
      ),
    ).resolves.toBe("updated");
    expect(authorizations).toEqual([
      {
        documentName: source.profile.profileId,
        eth: "0xsource",
        sol: "sol-source",
      },
      {
        documentName: target.profile.profileId,
        eth: "0xtarget",
        sol: "sol-target",
      },
    ]);
    expect(observed.firstQueries).toHaveLength(2);
    await expect(
      readCanonicalProfile(db, target.profile.profileId),
    ).resolves.toMatchObject({
      profile: { cardBackgroundId: 4 },
    });
    const retired = await readCanonicalProfile(db, source.profile.profileId);
    expect(retired?.state).toBe("retiring");
    expect(retired?.profile.cardBackgroundId).toBe(
      source.profile.profile.cardBackgroundId,
    );
  });

  it.each([false, true])(
    "keeps rename and unchanged-name query budgets and sparse fields: %s",
    async (sparse) => {
      const initial = await createProfile(
        {},
        sparse
          ? {
              emojiPresent: false,
              gameplayEmoji: 0,
              winPresent: false,
              sortPresence: {
                rating: false,
                nonce: false,
                mp: true,
                gum: false,
              },
              sortValues: { mp: null, gum: null },
            }
          : {},
      );
      const original = await readProfileRow(initial.profile.profileId);
      const username = `Rename${crypto.randomUUID()}`;
      const expected = {
        profileRevision: 2,
        profile: { ...initial.profile.profile, username, profileRevision: 2 },
      };
      const renamed = observeDatabase();
      await expect(
        createUsernameRepository(testEnv, {
          d1: renamed.database,
          now: () => 4_000,
        }).editUsername(initial.owner.loginUid, username, true),
      ).resolves.toEqual(expected);
      expect(renamed.firstQueries).toHaveLength(2);
      expect(renamed.allQueries).toHaveLength(0);
      expect(renamed.batchQueries.map((queries) => queries.length)).toEqual([
        7,
      ]);
      await expectProfileUpdate(renamed, original, {
        payload_json: JSON.stringify({ ...initial.profile.profile, username }),
        username_key: username.toLowerCase(),
        updated_at_ms: 4_000,
        revision: 2,
      });
      const renamedRow = await readProfileRow(initial.profile.profileId);
      const unchanged = observeDatabase();
      await expect(
        createUsernameRepository(testEnv, {
          d1: unchanged.database,
          now: () => 5_000,
        }).editUsername(initial.owner.loginUid, username, true),
      ).resolves.toEqual(expected);
      expect(unchanged.firstQueries).toHaveLength(1);
      expect(unchanged.allQueries).toHaveLength(0);
      expect(unchanged.batchQueries).toHaveLength(0);
      await expect(readProfileRow(initial.profile.profileId)).resolves.toEqual(
        renamedRow,
      );
      const caseOnly = observeDatabase();
      await expect(
        createUsernameRepository(testEnv, {
          d1: caseOnly.database,
          now: () => 6_000,
        }).editUsername(initial.owner.loginUid, username.toUpperCase()),
      ).resolves.toBe("updated");
      expect(caseOnly.firstQueries).toHaveLength(2);
      expect(caseOnly.allQueries).toHaveLength(0);
      expect(caseOnly.batchQueries.map((queries) => queries.length)).toEqual([
        7,
      ]);
      await expectProfileUpdate(caseOnly, renamedRow, {
        payload_json: JSON.stringify({
          ...initial.profile.profile,
          username: username.toUpperCase(),
        }),
        updated_at_ms: 6_000,
        revision: 3,
      });
    },
  );

  it("returns the committed profile after a concurrent edit during rename", async () => {
    const initial = await createProfile();
    const username = `Retry${crypto.randomUUID()}`;
    const observed = observeDatabase({
      beforeFirstBatch: async () => {
        await createProfileCustomizationRepository(testEnv).updateCustomization(
          initial.owner.loginUid,
          { field: "cardBackgroundId", value: 4 },
          async () => undefined,
        );
      },
    });
    await expect(
      createUsernameRepository(testEnv, { d1: observed.database }).editUsername(
        initial.owner.loginUid,
        username,
        true,
      ),
    ).resolves.toEqual({
      profileRevision: 3,
      profile: {
        ...initial.profile.profile,
        username,
        cardBackgroundId: 4,
        profileRevision: 3,
      },
    });
    expect(observed.firstQueries).toHaveLength(4);
    expect(observed.batchQueries).toHaveLength(2);
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toMatchObject({
      profile: { username, cardBackgroundId: 4 },
      revision: 3,
    });
  });

  it("reports a username claimed between its read and guarded commit", async () => {
    const initial = await createProfile();
    const competitor = await createProfile();
    const username = `Contested${crypto.randomUUID()}`;
    const observed = observeDatabase({
      beforeFirstBatch: async () => {
        await createUsernameRepository(testEnv).editUsername(
          competitor.owner.loginUid,
          username,
        );
      },
    });
    await expect(
      createUsernameRepository(testEnv, { d1: observed.database }).editUsername(
        initial.owner.loginUid,
        username,
      ),
    ).resolves.toBe("taken");
    expect(observed.firstQueries).toHaveLength(4);
    expect(observed.batchQueries).toHaveLength(1);
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toEqual(initial.profile);
  });

  it.each([
    { configured: 2, expected: 2 },
    { configured: 0, expected: 5 },
  ])(
    "keeps username retry limit $expected for configuration $configured and samples its clock once",
    async ({ configured, expected }) => {
      const initial = await createProfile();
      const observed = observeDatabase({
        batchFailure: new CanonicalProfileConflict(),
      });
      let clockReads = 0;
      await expect(
        createUsernameRepository(testEnv, {
          d1: observed.database,
          maxTransactionAttempts: configured,
          now: () => {
            clockReads++;
            return 4_000;
          },
        }).editUsername(initial.owner.loginUid, `Retry${crypto.randomUUID()}`),
      ).rejects.toBeInstanceOf(UsernameRepositoryFailure);
      expect(clockReads).toBe(1);
      expect(observed.firstQueries).toHaveLength(expected * 2);
      expect(observed.batchQueries).toHaveLength(expected);
      await expect(
        readCanonicalProfile(db, initial.profile.profileId),
      ).resolves.toEqual(initial.profile);
    },
  );

  it("rechecks username clearing after a concurrent social method link", async () => {
    const initial = await createProfile({
      username: `ClearRace${crypto.randomUUID()}`,
    });
    const normalizedValue = crypto.randomUUID();
    const observed = observeDatabase({
      afterFirstBatch: async () => {
        await commitCanonicalPlan(db, {
          expectations: [
            { kind: "profile-revision", ...initial.profile },
            { kind: "auth-method-absent", method: "x", normalizedValue },
          ],
          mutations: [
            {
              kind: "update-active-profile",
              value: materializeCanonicalProfile({
                ...initial.profile,
                updatedAtMs: 3_000,
              }),
            },
            {
              kind: "insert-auth-method",
              value: {
                method: "x",
                normalizedValue,
                rawValue: normalizedValue,
                profileId: initial.profile.profileId,
                appleEmailMasked: null,
                xUsername: "NewSocialMethod",
                linkedAtMs: 3_000,
                consentAtMs: null,
                consentSource: null,
                createdAtMs: 3_000,
                updatedAtMs: 3_000,
              },
            },
          ],
        });
      },
    });
    await expect(
      createUsernameRepository(testEnv, {
        d1: observed.database,
        now: () => 4_000,
      }).editUsername(initial.owner.loginUid, ""),
    ).resolves.toBe("cannot-clear");
    expect(observed.firstQueries).toHaveLength(0);
    expect(observed.allQueries).toHaveLength(0);
    expect(observed.batchQueries.map((queries) => queries.length)).toEqual([
      2, 6, 2,
    ]);
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toMatchObject({
      profile: { username: initial.profile.profile.username },
      revision: 2,
    });
  });

  it("re-resolves username clearing after ownership changes following the read", async () => {
    const source = await createProfile({
      username: `ClearSource${crypto.randomUUID()}`,
    });
    const target = await createProfile({
      username: `ClearTarget${crypto.randomUUID()}`,
    });
    const observed = observeDatabase({
      afterFirstBatch: () => mergeOwner(source, target),
    });
    await expect(
      createUsernameRepository(testEnv, {
        d1: observed.database,
        now: () => 4_000,
      }).editUsername(source.owner.loginUid, "", true),
    ).resolves.toEqual({
      profileRevision: 2,
      profile: {
        ...target.profile.profile,
        username: null,
        profileRevision: 2,
      },
    });
    expect(observed.allQueries).toHaveLength(0);
    expect(observed.batchQueries.map((queries) => queries.length)).toEqual([
      2, 6, 2, 6,
    ]);
    await expect(
      readCanonicalProfile(db, target.profile.profileId),
    ).resolves.toMatchObject({ profile: { username: null }, revision: 2 });
    await expect(
      readCanonicalProfile(db, source.profile.profileId),
    ).resolves.toMatchObject({
      state: "retiring",
      profile: { username: source.profile.profile.username },
    });
  });

  it("reads missing and already-cleared usernames once without writing", async () => {
    const initial = await createProfile();
    for (const [loginUid, outcome] of [
      [`missing-clear-${crypto.randomUUID()}`, "profile-not-found"],
      [
        initial.owner.loginUid,
        {
          profileRevision: 1,
          profile: { ...initial.profile.profile, profileRevision: 1 },
        },
      ],
    ] as const) {
      const observed = observeDatabase();
      await expect(
        createUsernameRepository(testEnv, {
          d1: observed.database,
        }).editUsername(loginUid, "", true),
      ).resolves.toEqual(outcome);
      expect(observed.allQueries).toHaveLength(0);
      expect(observed.firstQueries).toHaveLength(0);
      expect(observed.batchQueries.map((queries) => queries.length)).toEqual([
        2,
      ]);
    }
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toEqual(initial.profile);
  });

  it.each([
    ["dangling owner", { profile_id: null, payload_json: null }],
    ["owner revision", { canonical_owner_revision: 0 }],
    ["owner mismatch", { canonical_owner_profile_id: "another-profile" }],
    ["profile payload", { payload_json: "{}" }],
    ["active redirect", { canonical_merge_source_profile_id: "source" }],
    ["partial auth method", { method: "x" }],
  ])("rejects corrupt %s during username clearing", async (_name, changes) => {
    const initial = await createProfile({
      username: `CorruptClear${crypto.randomUUID()}`,
    });
    const observed = observeDatabase({
      mapBatchResults: (results) =>
        results.map((result, index) => ({
          ...result,
          results: Object.hasOwn(changes, "method")
            ? index === 1
              ? [changes]
              : result.results
            : index === 0
              ? result.results.map((row) => ({ ...row, ...changes }))
              : result.results,
        })),
    });
    await expect(
      createUsernameRepository(testEnv, {
        d1: observed.database,
      }).editUsername(initial.owner.loginUid, ""),
    ).rejects.toBeInstanceOf(UsernameRepositoryFailure);
    expect(observed.allQueries).toHaveLength(0);
    expect(observed.batchQueries.map((queries) => queries.length)).toEqual([2]);
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toEqual(initial.profile);
  });

  it("does not write after a focused username read fails", async () => {
    const initial = await createProfile({
      username: `UnavailableClear${crypto.randomUUID()}`,
    });
    const observed = observeDatabase({
      batchFailure: new Error("d1-unavailable"),
    });
    await expect(
      createUsernameRepository(testEnv, {
        d1: observed.database,
      }).editUsername(initial.owner.loginUid, ""),
    ).rejects.toBeInstanceOf(UsernameRepositoryFailure);
    expect(observed.allQueries).toHaveLength(0);
    expect(observed.batchQueries.map((queries) => queries.length)).toEqual([2]);
    await expect(
      readCanonicalProfile(db, initial.profile.profileId),
    ).resolves.toEqual(initial.profile);
  });

  it.each<{
    methods: CanonicalAuthMethodValue["method"][];
    eth: string | null;
    outcome: "cannot-clear" | "updated";
  }>([
    { methods: ["apple"], eth: "0xlegacy-wallet", outcome: "cannot-clear" },
    { methods: ["x"], eth: null, outcome: "cannot-clear" },
    { methods: ["apple", "eth"], eth: null, outcome: "updated" },
    { methods: ["x", "sol"], eth: null, outcome: "updated" },
    { methods: [], eth: null, outcome: "updated" },
  ])(
    "keeps canonical auth-method clearing policy for $methods",
    async ({ methods, eth, outcome }) => {
      const initial = await createProfile({
        username: `Clear${crypto.randomUUID()}`,
        eth,
      });
      for (const method of methods) {
        const normalizedValue = crypto.randomUUID();
        await commitCanonicalPlan(db, {
          expectations: [
            { kind: "auth-method-absent", method, normalizedValue },
          ],
          mutations: [
            {
              kind: "insert-auth-method",
              value: {
                method,
                normalizedValue,
                rawValue: normalizedValue,
                profileId: initial.profile.profileId,
                appleEmailMasked: null,
                xUsername: null,
                linkedAtMs: null,
                consentAtMs: null,
                consentSource: null,
                createdAtMs: 2_000,
                updatedAtMs: 2_000,
              },
            },
          ],
        });
      }
      const observed = observeDatabase();
      await expect(
        createUsernameRepository(testEnv, {
          d1: observed.database,
        }).editUsername(initial.owner.loginUid, ""),
      ).resolves.toBe(outcome);
      expect(observed.firstQueries).toHaveLength(0);
      expect(observed.allQueries).toHaveLength(0);
      expect(observed.batchQueries[0]![1]!).toContain(
        "FROM profile_auth_methods_canonical",
      );
      expect(observed.batchQueries[0]!.join("\n")).not.toMatch(
        /profile_auth_recovery_jobs_canonical|profile_february_opponents_canonical/,
      );
      expect(observed.batchQueries.map((queries) => queries.length)).toEqual(
        outcome === "updated" ? [2, 6] : [2],
      );
      await expect(
        readCanonicalProfile(db, initial.profile.profileId),
      ).resolves.toMatchObject({
        profile: {
          username:
            outcome === "updated" ? null : initial.profile.profile.username,
        },
      });
    },
  );
});
