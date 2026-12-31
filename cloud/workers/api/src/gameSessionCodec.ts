import {
  GameSessionTransitionFailure,
  type StoredSessionMatchCreation,
} from "./gameSessionIntentRecords.ts";
import type { MatchCreationRecord } from "@mons/shared/match-protocol";
import { isGameSessionMatch } from "@mons/shared/game-sessions";
import { readMatchCreationInput } from "./matchRecordCodec.ts";
import { isSafeRecordKey } from "./recordKeys.ts";
import { canonicalJson, sha256Hex } from "./canonicalJson.ts";
import type { AutomatchRoot } from "./automatchD1/types.ts";
import {
  InviteSourceFailure,
  type InviteSourcePersistenceChange,
} from "./inviteSourceD1.ts";
import type { MatchStateCreation } from "./matchStateTypes.ts";
import type { GameSessionChange } from "../../../runtime/gameSessionChanges.js";
export {
  GameSessionTransitionFailure,
  readGameSessionIntent,
  serializeGameSessionIntent,
  gameSessionIntentResources,
} from "./gameSessionIntentRecords.ts";
export type {
  GameSessionIntentWrite,
  StoredSessionMatchCreation,
} from "./gameSessionIntentRecords.ts";

type SessionValue<Change> = Change extends { value: infer Value }
  ? Value
  : never;
type FieldValue<Value> = Value extends object ? Value[keyof Value] : never;
type FieldChange = Extract<
  GameSessionChange,
  { kind: "invite-fields" | "telegram-source-merge" | "profile-outbox-merge" }
>;
type ReceiptChange = Extract<GameSessionChange, { kind: "mutation-receipt" }>;
type HistoryChanges = Extract<
  GameSessionChange,
  { kind: "profile-outbox-merge" }
>;
export type EncodedSessionChangeValue =
  | SessionValue<Exclude<GameSessionChange, FieldChange>>
  | FieldValue<SessionValue<FieldChange>>
  | ReceiptChange["expiration"]
  | NonNullable<HistoryChanges["historicalMatches"]>[string]
  | string;

const GAME_SESSION_CREATION_FIELD = "sessionCreation";
const GAME_SESSION_TRANSITION_FIELD = "sessionTransition";
type JsonRecord = Record<string, unknown>;
function fail(code: string): never {
  throw new GameSessionTransitionFailure(code);
}

function record(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function canonical(value: unknown): string {
  return canonicalJson(value, () => fail("invalid-json"));
}

export async function digest(value: unknown): Promise<string> {
  return sha256Hex(canonical(value));
}

function pathParts(path: string): string[] {
  const parts = path.split("/");
  if (parts.some((part) => !isSafeRecordKey(part))) fail("invalid-path");
  return parts;
}

export function readField(value: unknown, path: string): unknown {
  let current = value;
  for (const key of path.split("/")) {
    if (!record(current) || !Object.hasOwn(current, key)) return null;
    current = current[key];
  }
  return current ?? null;
}

export function gameSessionOperationResource(operationId: string): string {
  if (!isSafeRecordKey(operationId)) fail("invalid-operation");
  return `gameplay-operation:${operationId}`;
}

export type SessionRecordChange =
  | Exclude<
      GameSessionChange,
      { kind: `invite-${string}` | "match-create" | "mutation-receipt" }
    >
  | {
      kind: "mutation-receipt";
      value: ReceiptChange["value"] | ReceiptChange["expiration"];
    };
type RecordGroup = {
  root: AutomatchRoot;
  key: string;
  changes: SessionRecordChange[];
};
type MatchUpdate = { path: string; value: MatchCreationRecord };
type RecordPlan = {
  records: readonly RecordGroup[];
  resources: readonly string[];
};
export type SessionTransitionPlan = RecordPlan & {
  kind: "transition";
  inviteId: string;
  inviteChanges: readonly InviteSourcePersistenceChange[];
  inviteUpdates: JsonRecord;
  matchUpdates: readonly MatchUpdate[];
  expectedFields: readonly string[];
};
export type SessionWritePlan =
  (RecordPlan & { kind: "direct" }) | SessionTransitionPlan;

type SessionUpdates = Record<string, EncodedSessionChangeValue>;

function encodeRecord(
  updates: SessionUpdates,
  path: string,
  change: SessionRecordChange,
) {
  if (change.kind === "profile-outbox-merge") {
    for (const [field, value] of Object.entries(change.value))
      if (field !== "historicalMatches") updates[`${path}/${field}`] = value;
    for (const [id, value] of Object.entries(change.historicalMatches ?? {}))
      updates[`${path}/historicalMatches/${id}`] = value;
  } else if (change.kind === "telegram-source-merge") {
    for (const [field, value] of Object.entries(change.value))
      updates[`${path}/${field}`] = value;
  } else updates[path] = change.value;
}

function collectSessionChanges(
  changes: readonly GameSessionChange[],
  legacy?: SessionUpdates,
) {
  const updates: SessionUpdates = legacy ?? {};
  const groups = new Map<string, RecordGroup>();
  const inviteIds = new Set<string>();
  const resources = new Set<string>();
  const inviteChanges: InviteSourcePersistenceChange[] = [];
  const inviteUpdates: JsonRecord = {};
  const matchUpdates: MatchUpdate[] = [];
  const matchIds: string[] = [];

  function add(root: AutomatchRoot, key: string, change: SessionRecordChange) {
    const path = `${root}/${key}`;
    const group = groups.get(path);
    if (group) group.changes.push(change);
    else groups.set(path, { root, key, changes: [change] });
    if (legacy) encodeRecord(legacy, path, change);
  }

  for (const change of changes) {
    if ("inviteId" in change) {
      inviteIds.add(change.inviteId);
      resources.add(change.inviteId);
    }
    switch (change.kind) {
      case "invite-merge":
      case "invite-fields":
        if (!record(change.value)) fail("invalid-invite-write");
        if (change.kind === "invite-merge")
          updates[`invites/${change.inviteId}`] = change.value;
        for (const [field, value] of Object.entries(change.value)) {
          if (!isSafeRecordKey(field)) fail("invalid-invite-field");
          inviteUpdates[field] = value;
          if (change.kind === "invite-fields")
            updates[`invites/${change.inviteId}/${field}`] = value;
        }
        inviteChanges.push({ inviteId: change.inviteId, value: change.value });
        break;
      case "invite-operation": {
        const field = `automatchOperationIds/${change.loginUid}`;
        updates[`invites/${change.inviteId}/${field}`] = change.operationId;
        inviteUpdates[field] = change.operationId;
        inviteChanges.push({
          inviteId: change.inviteId,
          value: {},
          operationIds: { [change.loginUid]: change.operationId },
        });
        break;
      }
      case "invite-rematches": {
        const field = `${change.role}Rematches`;
        updates[`invites/${change.inviteId}/${field}`] = change.value;
        inviteUpdates[field] = change.value;
        inviteChanges.push({
          inviteId: change.inviteId,
          value: { [field]: change.value },
        });
        break;
      }
      case "match-create": {
        if (
          !record(change.value) ||
          typeof change.value.fen !== "string" ||
          !change.value.fen ||
          Object.hasOwn(change.value, GAME_SESSION_CREATION_FIELD)
        )
          fail("unsupported-effect");
        const path = `players/${change.playerId}/matches/${change.matchId}`;
        updates[path] = change.value;
        matchIds.push(change.matchId);
        matchUpdates.push({ path, value: change.value });
        break;
      }
      case "automatch-entry":
        add("automatch", change.inviteId, change);
        break;
      case "telegram-source":
      case "telegram-source-merge":
        add("telegramAutomatches", change.inviteId, change);
        break;
      case "telegram-outbox":
        add("telegramProjectionOutbox/automatch", change.inviteId, change);
        break;
      case "profile-outbox":
      case "profile-outbox-merge":
        add("profileGameProjectionOutbox/automatch", change.inviteId, change);
        break;
      case "mutation-receipt": {
        const { kind, operationId, value, expiration } = change;
        add("gameplayMutationReceipts", operationId, { kind, value });
        add("gameplayMutationReceiptExpirations", operationId, {
          kind,
          value: expiration,
        });
        resources.add(gameSessionOperationResource(operationId));
        const id = value.inviteId ?? value.response?.inviteId;
        if (typeof id === "string") inviteIds.add(id);
        break;
      }
      default:
        change satisfies never;
        fail("unsupported-effect");
    }
  }
  return {
    groups,
    updates,
    resources: [...resources],
    inviteIds,
    inviteChanges,
    inviteUpdates,
    matchIds,
    matchUpdates,
  };
}

export function encodeSessionChanges(changes: readonly GameSessionChange[]) {
  const updates: SessionUpdates = {};
  collectSessionChanges(changes, updates);
  return updates;
}

function validateTransition({
  groups,
  updates,
  inviteIds,
  inviteUpdates,
  matchIds,
}: ReturnType<typeof collectSessionChanges>) {
  for (const [path, group] of groups)
    for (const change of group.changes) encodeRecord(updates, path, change);
  for (const path of Object.keys(updates)) {
    pathParts(path);
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
      if (Object.hasOwn(updates, path.slice(0, i))) fail("overlapping-updates");
    }
  }
  if (inviteIds.size !== 1 || !groups.size) fail("invalid-scope");
  const inviteId = [...inviteIds][0]!;
  if (!isSafeRecordKey(inviteId)) fail("invalid-invite");
  for (const field of Object.keys(inviteUpdates)) {
    if (
      field === GAME_SESSION_TRANSITION_FIELD &&
      inviteUpdates[field] === null
    )
      continue;
    if (
      [
        GAME_SESSION_TRANSITION_FIELD,
        "wagers",
        "matchesWagerResolutions",
        "reactions",
      ].includes(field.split("/")[0]!)
    )
      fail("reserved-invite-field");
  }
  for (const matchId of matchIds) {
    if (
      matchId !== inviteId &&
      !(
        matchId.startsWith(inviteId) &&
        /^[1-9]\d*$/.test(matchId.slice(inviteId.length))
      )
    )
      fail("match-outside-invite");
  }
  return inviteId;
}

export function planSessionWrite(
  changes: readonly GameSessionChange[],
): SessionWritePlan {
  const batch = collectSessionChanges(structuredClone(changes));
  const { inviteChanges, inviteUpdates, matchUpdates, resources } = batch;
  const records = [...batch.groups.values()];
  if (!inviteChanges.length && !matchUpdates.length)
    return { kind: "direct", records, resources };
  if (inviteChanges.length && !records.length)
    throw new InviteSourceFailure("invite-source-transition-required");
  const inviteId = validateTransition(batch);
  if (!inviteChanges.length) inviteChanges.push({ inviteId, value: {} });
  const expectedFields = [
    ...new Set([
      "hostId",
      "guestId",
      "eventOwned",
      "eventId",
      ...Object.keys(inviteUpdates),
    ]),
  ];
  return {
    kind: "transition",
    records,
    inviteId,
    inviteChanges,
    inviteUpdates,
    matchUpdates,
    resources,
    expectedFields,
  };
}

export function decodeSessionMatchCreation(
  creation: StoredSessionMatchCreation,
): MatchStateCreation {
  const [root, playerId, matches, matchId, extra] = pathParts(creation.path);
  if (
    root !== "players" ||
    !playerId ||
    matches !== "matches" ||
    !matchId ||
    extra
  )
    fail("invalid-match-discovery-path");
  return {
    playerId,
    matchId,
    value: readMatchCreationInput(creation.value),
    marker: creation.marker,
  };
}

export async function encodeSessionMatchCreations(
  updates: readonly MatchUpdate[],
  transitionId: string,
  contentDigest: string,
  createdAtMs: number,
): Promise<StoredSessionMatchCreation[]> {
  if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0)
    fail("invalid-created-at");
  return Promise.all(
    updates.map(async ({ path, value }) => {
      if (!isGameSessionMatch(value)) fail("invalid-match-creation");
      return {
        path,
        value,
        marker: await digest({ transitionId, path, digest: contentDigest }),
      };
    }),
  );
}
