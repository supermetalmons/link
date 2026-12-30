import { applicationStorageKey } from "../session/applicationDataStorage.ts";
import { isMoveFen, isMoveHistoryPrefix } from "@mons/shared/game-sessions";
import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import { isMatchHistoryWithinLimits } from "@mons/shared/match-protocol";
import { isCanonicalLoginUid } from "@mons/shared/ids";

export type RoundRecovery = { verifyAfter: number } | "finish";
export type RoundCheckpoint = Pick<
  MatchSyncSnapshot,
  "hostPlayerId" | "guestPlayerId" | "revision"
> & {
  hostMoves: string;
  guestMoves: string;
  recovery: RoundRecovery | null;
};
export type ResultCheckpoint = RoundCheckpoint & { guestPlayerId: string };

export type MoveDeliveryScope = {
  loginUid: string;
  inviteId: string;
  matchId: string;
  playerId: string;
};

export type MoveDeliveryState = {
  fen: string;
  flatMovesString: string;
};

export type PendingMove = { moveFen: string; fen: string };
export type StoredMoves = {
  version: 1;
  scope: MoveDeliveryScope;
  confirmed: MoveDeliveryState;
  pending: PendingMove[];
  gameVariant?: string;
  finished?: true;
  rejected?: "move" | "variant" | "invalid";
  checkpoint?: ResultCheckpoint & { awaitingHistory?: true };
};

export type MoveDeliveryStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>;

export class MoveDeliveryError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "MoveDeliveryError";
    this.code = code;
  }
}

type MoveScopeFields = { [Key in keyof MoveDeliveryScope]?: unknown };
type StoredMoveFields = Partial<Record<keyof StoredMoves, unknown>>;

export function moveDeliveryStorageKey(scope: MoveDeliveryScope): string {
  return `${applicationStorageKey("pending-moves:")}${JSON.stringify([
    scope.loginUid,
    scope.inviteId,
    scope.matchId,
    scope.playerId,
  ])}`;
}

export function validState(value: unknown): value is MoveDeliveryState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as { fen?: unknown; flatMovesString?: unknown };
  return (
    isMoveFen(state.fen) && isMatchHistoryWithinLimits(state.flatMovesString)
  );
}

function validStoredState(value: unknown): value is MoveDeliveryState {
  return validState(value) && Object.keys(value).length === 2;
}

function validStoredScope(value: unknown): value is MoveDeliveryScope {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== 4
  )
    return false;
  const fields = value as MoveScopeFields;
  return [
    fields.loginUid,
    fields.inviteId,
    fields.matchId,
    fields.playerId,
  ].every(
    (field) =>
      typeof field === "string" && field !== "" && field === field.trim(),
  );
}

function readRecovery(
  value: unknown,
  revision: number,
): ResultCheckpoint["recovery"] {
  if (value === null || value === "finish") return value;
  if (value === "verify") return { verifyAfter: revision };
  if (
    value &&
    typeof value === "object" &&
    Object.keys(value).length === 1 &&
    "verifyAfter" in value &&
    typeof value.verifyAfter === "number" &&
    Number.isSafeInteger(value.verifyAfter) &&
    value.verifyAfter >= 0 &&
    value.verifyAfter <= revision
  )
    return { verifyAfter: value.verifyAfter };
  throw new MoveDeliveryError("invalid-stored-move-result");
}

export function readRoundCheckpoint(
  text: string,
  key: string,
): ResultCheckpoint & { awaitingHistory?: true } {
  return parseRoundCheckpoint(JSON.parse(text), key);
}

function parseRoundCheckpoint(
  value: unknown,
  key: string,
): ResultCheckpoint & { awaitingHistory?: true } {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).some(
      (k) =>
        ![
          "version",
          "scope",
          "hostPlayerId",
          "guestPlayerId",
          "revision",
          "recovery",
          "awaitingHistory",
          "hostMoves",
          "guestMoves",
        ].includes(k),
    ) ||
    !("version" in value && value.version === 1) ||
    ("awaitingHistory" in value && value.awaitingHistory !== true) ||
    !("scope" in value && validStoredScope(value.scope)) ||
    moveDeliveryStorageKey(value.scope) !== key ||
    !("hostPlayerId" in value && isCanonicalLoginUid(value.hostPlayerId)) ||
    !("guestPlayerId" in value && isCanonicalLoginUid(value.guestPlayerId)) ||
    value.hostPlayerId === value.guestPlayerId ||
    (value.hostPlayerId !== value.scope.playerId &&
      value.guestPlayerId !== value.scope.playerId) ||
    !("revision" in value && typeof value.revision === "number") ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0
  )
    throw new MoveDeliveryError("invalid-stored-move-result");
  const { hostPlayerId, guestPlayerId, revision } = value;
  const recovery = readRecovery(
    "recovery" in value ? value.recovery : "finish",
    revision,
  );
  const hostMoves = "hostMoves" in value ? value.hostMoves : "";
  const guestMoves = "guestMoves" in value ? value.guestMoves : "";
  if (
    !isMatchHistoryWithinLimits(hostMoves) ||
    !isMatchHistoryWithinLimits(guestMoves)
  )
    throw new MoveDeliveryError("invalid-stored-move-result");
  return {
    hostPlayerId,
    guestPlayerId,
    revision,
    hostMoves,
    guestMoves,
    recovery,
    ...("awaitingHistory" in value && { awaitingHistory: true }),
  };
}

function hasPendingMoveRecords(
  value: StoredMoveFields,
): value is StoredMoveFields & { pending: PendingMove[] } {
  return (
    Array.isArray(value.pending) &&
    !value.pending.some((entry: unknown) => {
      const move = entry as
        { moveFen?: unknown; fen?: unknown } | null | undefined;
      return (
        !move ||
        typeof move !== "object" ||
        Array.isArray(move) ||
        Object.keys(move).length !== 2 ||
        typeof move.moveFen !== "string" ||
        !move.moveFen ||
        move.moveFen.includes("-") ||
        !isMoveFen(move.fen)
      );
    })
  );
}

export function appendHistory(history: string, move: string): string {
  return history ? `${history}-${move}` : move;
}

export function positionOf({
  fen,
  flatMovesString,
}: MoveDeliveryState): MoveDeliveryState {
  return { fen, flatMovesString: flatMovesString ?? "" };
}

export function positionAfter(
  base: MoveDeliveryState,
  moves: readonly PendingMove[],
): MoveDeliveryState {
  const last = moves.at(-1);
  if (!last) return positionOf(base);
  return {
    fen: last.fen,
    flatMovesString: appendHistory(
      base.flatMovesString,
      moves.map((move) => move.moveFen).join("-"),
    ),
  };
}

export function sameState(
  first: MoveDeliveryState,
  second: MoveDeliveryState,
): boolean {
  return (
    first.flatMovesString === second.flatMovesString && first.fen === second.fen
  );
}

export function extendsHistory(
  state: MoveDeliveryState,
  base: MoveDeliveryState,
): boolean {
  return (
    state.flatMovesString.length > base.flatMovesString.length &&
    isMoveHistoryPrefix(base.flatMovesString, state.flatMovesString)
  );
}

export function coversMovePosition(
  state: MoveDeliveryState,
  base: MoveDeliveryState,
): boolean {
  return sameState(state, base) || extendsHistory(state, base);
}

export function readStoredMoves(
  storage: MoveDeliveryStorage | null,
  key: string,
): StoredMoves | undefined {
  const text = storage?.getItem(key);
  if (!text) return;
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new MoveDeliveryError("invalid-stored-moves");
  }
  const value = parsed as StoredMoveFields;
  if (
    Object.keys(value).some(
      (key) =>
        ![
          "version",
          "scope",
          "confirmed",
          "pending",
          "gameVariant",
          "finished",
          "rejected",
          "checkpoint",
        ].includes(key),
    ) ||
    value.version !== 1 ||
    !validStoredScope(value.scope) ||
    moveDeliveryStorageKey(value.scope) !== key ||
    !validStoredState(value.confirmed) ||
    !hasPendingMoveRecords(value) ||
    (Object.hasOwn(value, "gameVariant") &&
      typeof value.gameVariant !== "string") ||
    (Object.hasOwn(value, "finished") && value.finished !== true) ||
    (Object.hasOwn(value, "rejected") &&
      ((value.rejected !== "move" &&
        value.rejected !== "variant" &&
        value.rejected !== "invalid") ||
        value.finished ||
        value.pending.length !== 0))
  ) {
    throw new MoveDeliveryError("invalid-stored-moves");
  }
  if (!validState(positionAfter(value.confirmed, value.pending)))
    throw new MoveDeliveryError("invalid-stored-moves");
  if (Object.hasOwn(value, "checkpoint")) {
    if (
      !value.checkpoint ||
      typeof value.checkpoint !== "object" ||
      "scope" in value.checkpoint ||
      "version" in value.checkpoint
    )
      throw new MoveDeliveryError("invalid-stored-moves");
    value.checkpoint = parseRoundCheckpoint(
      { ...value.checkpoint, version: 1, scope: value.scope },
      key,
    );
  }
  return value as StoredMoves;
}
