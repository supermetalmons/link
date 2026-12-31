import { applicationStorageKey } from "../session/applicationDataStorage.ts";
import {
  inlineCheckpoint,
  onlyFields,
  type ResultCheckpoint,
} from "./moveJournal.ts";
import {
  GAME_SESSION_OPERATION_ID_PATTERN,
  isMoveHistoryPrefix,
} from "@mons/shared/game-sessions";
import { isMatchHistoryWithinLimits } from "@mons/shared/match-protocol";
import { isCanonicalLoginUid, isSafeRecordKey } from "@mons/shared/ids";
import { parseInviteMatchIndex } from "@mons/shared/rematches";

export type RematchEndScope = { loginUid: string; inviteId: string };
export type PendingRematchEnd = RematchEndScope & {
  matchId: string;
  actorUid: string;
  opponentUid?: string;
  inviteRevision?: number;
  operationId: string;
  cancelPending?: boolean;
  afterSurrender?: true;
  checkpoint?: ResultCheckpoint;
  queuedThrough?: string;
};

export type StoredRematchEnd = { version: 1; record: PendingRematchEnd };

export type RematchEndRemoval = string | PendingRematchEnd;

export function supersededBy(
  saved: PendingRematchEnd,
  next: PendingRematchEnd,
) {
  if (
    next.cancelPending === undefined ||
    next.actorUid !== saved.actorUid ||
    !next.opponentUid ||
    (saved.opponentUid && saved.opponentUid !== next.opponentUid) ||
    (next.inviteRevision ?? -1) < (saved.inviteRevision ?? -1)
  )
    return false;
  if (next.matchId === saved.matchId)
    return next.cancelPending
      ? saved.cancelPending === undefined
      : saved.cancelPending === true;
  const target = parseInviteMatchIndex(saved.inviteId, saved.matchId)!;
  const latest = parseInviteMatchIndex(next.inviteId, next.matchId)!;
  // Canceling a proposal leaves a close for the latest approved round valid.
  if (next.cancelPending && isUnconditionalRematchEnd(saved))
    return target < latest - 1;
  return target < latest;
}

export function sameAction(saved: PendingRematchEnd, local: PendingRematchEnd) {
  if (saved.matchId !== local.matchId || saved.actorUid !== local.actorUid)
    return false;
  if (local.cancelPending && saved.cancelPending === undefined)
    return supersededBy(saved, local);
  return (
    saved.cancelPending === local.cancelPending &&
    saved.opponentUid === local.opponentUid
  );
}

export function matchesRemoval(
  saved: PendingRematchEnd,
  target: RematchEndRemoval | null,
) {
  if (!target || typeof target === "string")
    return saved.operationId === target;
  return (
    saved.operationId === target.operationId || supersededBy(saved, target)
  );
}

function extendsActorHistory(
  point: ResultCheckpoint,
  actorUid: string,
  history: string,
) {
  const confirmed =
    actorUid === point.hostPlayerId ? point.hostMoves : point.guestMoves;
  return history !== confirmed && isMoveHistoryPrefix(confirmed, history);
}

export function setEndCheckpoint(
  record: PendingRematchEnd,
  point: ResultCheckpoint,
  target = record.queuedThrough,
) {
  record.checkpoint = point;
  if (target && extendsActorHistory(point, record.actorUid, target))
    record.queuedThrough = target;
  else delete record.queuedThrough;
}

export const REMATCH_END_STORAGE_PREFIX = applicationStorageKey(
  "pending-rematch-ends:",
);

export function isUnconditionalRematchEnd(
  record: PendingRematchEnd | null,
): boolean {
  return (
    record !== null &&
    (record.cancelPending === false || record.matchId === record.inviteId)
  );
}

export function rematchEndDeliveryStorageKey(scope: RematchEndScope): string {
  return `${REMATCH_END_STORAGE_PREFIX}${JSON.stringify([
    scope.loginUid,
    scope.inviteId,
  ])}`;
}

function inviteForKey(key: string, loginUid: string) {
  try {
    const scope: unknown = JSON.parse(
      key.slice(REMATCH_END_STORAGE_PREFIX.length),
    );
    if (
      Array.isArray(scope) &&
      scope.length === 2 &&
      scope[0] === loginUid &&
      typeof scope[1] === "string"
    )
      return scope[1];
  } catch {}
}

export function storedEndInvites(
  storage: Pick<Storage, "key" | "length"> | null,
  loginUid: string,
  removals: Map<string, RematchEndRemoval>,
) {
  const invites: string[] = [];
  if (!storage) return invites;
  try {
    const count = storage.length;
    const missing = new Set(removals.keys());
    for (let index = 0; index < count; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(REMATCH_END_STORAGE_PREFIX)) continue;
      missing.delete(key);
      const inviteId = inviteForKey(key, loginUid);
      if (inviteId) invites.push(inviteId);
    }
    for (const key of missing) removals.delete(key);
  } catch {}
  return invites;
}

const identifier = (key: unknown): key is string =>
  isSafeRecordKey(key) && key.trim() === key;

export function isPendingRematchEnd(
  value: unknown,
): value is PendingRematchEnd {
  if (
    !onlyFields(value, [
      "loginUid",
      "inviteId",
      "matchId",
      "actorUid",
      "operationId",
      "opponentUid",
      "inviteRevision",
      "cancelPending",
      "afterSurrender",
      "checkpoint",
      "queuedThrough",
    ])
  )
    return false;
  const {
    loginUid,
    inviteId,
    matchId,
    actorUid,
    operationId,
    opponentUid,
    inviteRevision,
    cancelPending,
  } = value;
  if (
    !identifier(loginUid) ||
    !identifier(actorUid) ||
    !identifier(inviteId) ||
    !identifier(matchId) ||
    parseInviteMatchIndex(inviteId, matchId) === null ||
    typeof operationId !== "string" ||
    !GAME_SESSION_OPERATION_ID_PATTERN.test(operationId)
  )
    return false;
  if (
    "cancelPending" in value &&
    (typeof cancelPending !== "boolean" ||
      (cancelPending && inviteId === matchId))
  )
    return false;
  if (
    "afterSurrender" in value &&
    (value.afterSurrender !== true || cancelPending !== false)
  )
    return false;
  if ("opponentUid" in value || "inviteRevision" in value) {
    if (
      !isCanonicalLoginUid(opponentUid) ||
      opponentUid === actorUid ||
      typeof inviteRevision !== "number" ||
      !Number.isSafeInteger(inviteRevision) ||
      inviteRevision < 0
    )
      return false;
  }
  if (!("checkpoint" in value)) return !("queuedThrough" in value);
  if (!value.afterSurrender || !opponentUid) return false;
  const point = inlineCheckpoint(value.checkpoint, {
    loginUid,
    inviteId,
    matchId,
    playerId: actorUid,
  });
  if (
    point.awaitingHistory ||
    (point.hostPlayerId !== opponentUid && point.guestPlayerId !== opponentUid)
  )
    return false;
  if (
    "queuedThrough" in value &&
    (!isMatchHistoryWithinLimits(value.queuedThrough) ||
      !extendsActorHistory(point, actorUid, value.queuedThrough))
  )
    return false;
  value.checkpoint = point;
  return true;
}

function parseStoredRematchEnd(text: string) {
  const saved: unknown = JSON.parse(text);
  return onlyFields(saved, ["version", "record"]) &&
    saved.version === 1 &&
    isPendingRematchEnd(saved.record)
    ? saved.record
    : null;
}

export function storedRematchEndOperationId(
  text: string | null,
  matches?: (record: PendingRematchEnd) => boolean,
): string | null {
  if (!text) return text;
  try {
    const record = parseStoredRematchEnd(text);
    return record && (!matches || matches(record)) ? record.operationId : null;
  } catch {
    return null;
  }
}

export function readScopedRematchEnd(
  key: string,
  text: string | null | undefined,
): PendingRematchEnd | null {
  if (!text) return null;
  const record = parseStoredRematchEnd(text);
  if (!record || rematchEndDeliveryStorageKey(record) !== key) {
    throw new Error("invalid-stored-rematch-end");
  }
  return record;
}

export function readPendingRematchEnd(
  scope: RematchEndScope,
  persistence: Pick<Storage, "getItem"> | null,
): PendingRematchEnd | null {
  const key = rematchEndDeliveryStorageKey(scope);
  return readScopedRematchEnd(key, persistence?.getItem(key));
}
