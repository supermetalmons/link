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
): string | null {
  if (!text) return text;
  try {
    return parseStoredRematchEnd(text)?.operationId ?? null;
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
