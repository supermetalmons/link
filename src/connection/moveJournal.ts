import { applicationStorageKey } from "../session/applicationDataStorage.ts";
import {
  countMoveHistory,
  isMoveFen,
  isMoveHistoryPrefix,
} from "@mons/shared/game-sessions";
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

export function includeConfirmed<T extends RoundCheckpoint>(
  point: T,
  actor: string,
  moves: string,
): T {
  const side = actor === point.hostPlayerId ? "hostMoves" : "guestMoves";
  return moves !== point[side] && isMoveHistoryPrefix(point[side], moves)
    ? { ...point, [side]: moves }
    : point;
}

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

export type RejectedMove = {
  players: Pick<ResultCheckpoint, "hostPlayerId" | "guestPlayerId">;
  base: MoveDeliveryState;
  target: MoveDeliveryState;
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

export function matchStorage(
  window: Pick<Window, "sessionStorage"> | undefined,
) {
  try {
    return window?.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export const INVITE_NOT_FOUND = "invite-not-found";
export const MOVE_CONFLICT = "move-delivery-conflict";
export const MOVE_FINISHED = "match-move-finished";
export const MOVE_AUTH_CHANGED = "move-authentication-changed";
export const SNAPSHOT_UNAVAILABLE = "move-snapshot-unavailable";
export const BASELINE_CONFLICT = "move-delivery-baseline-conflict";
const INVALID_JOURNAL = "invalid-stored-moves";
const INVALID_CHECKPOINT = "invalid-stored-move-result";

export class MoveDeliveryError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.name = "MoveDeliveryError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function onlyFields(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  return (
    isRecord(value) && Object.keys(value).every((key) => keys.includes(key))
  );
}

export function moveDeliveryStorageKey(scope: MoveDeliveryScope): string {
  return `${applicationStorageKey("pending-moves:")}${JSON.stringify([
    scope.loginUid,
    scope.inviteId,
    scope.matchId,
    scope.playerId,
  ])}`;
}

export function validState(value: unknown): value is MoveDeliveryState {
  return (
    isRecord(value) &&
    isMoveFen(value.fen) &&
    isMatchHistoryWithinLimits(value.flatMovesString)
  );
}

function validStoredScope(value: unknown): value is MoveDeliveryScope {
  return (
    isRecord(value) &&
    Object.keys(value).length === 4 &&
    [value.loginUid, value.inviteId, value.matchId, value.playerId].every(
      (field) => typeof field === "string" && !!field && field === field.trim(),
    )
  );
}

function readRecovery(
  value: unknown,
  revision: number,
): ResultCheckpoint["recovery"] {
  if (value === null || value === "finish") return value;
  if (value === "verify") return { verifyAfter: revision };
  if (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    typeof value.verifyAfter === "number" &&
    Number.isSafeInteger(value.verifyAfter) &&
    value.verifyAfter >= 0 &&
    value.verifyAfter <= revision
  )
    return { verifyAfter: value.verifyAfter };
  throw new MoveDeliveryError(INVALID_CHECKPOINT);
}

export function readRoundCheckpoint(
  text: string,
  key: string,
): ResultCheckpoint & { awaitingHistory?: true } {
  return parseRoundCheckpoint(JSON.parse(text), key);
}

export function inlineCheckpoint(value: unknown, scope: MoveDeliveryScope) {
  if (!isRecord(value) || "scope" in value || "version" in value)
    throw new MoveDeliveryError(INVALID_JOURNAL);
  return parseRoundCheckpoint(
    { ...value, version: 1, scope },
    moveDeliveryStorageKey(scope),
  );
}

export type MoveOutcome = NonNullable<StoredMoves["rejected"]> | "finished";
export type JournalRead = {
  storage: MoveDeliveryStorage | null;
  stored?: StoredMoves;
  checkpoint?: StoredMoves["checkpoint"];
  persisted?: ReturnType<typeof persistedJournal>;
  outcome?: MoveOutcome | undefined;
};

function isRejection(value: unknown) {
  return value === "move" || value === "invalid" || value === "variant";
}

export function readMoveJournal(
  source: { storage: MoveDeliveryStorage | null },
  key: string,
  report: (error: unknown) => void,
): JournalRead | null {
  let stored: StoredMoves | undefined;
  try {
    const storage = source.storage;
    if (!storage) return null;
    const data = storage.getItem(key);
    if (!data) return { storage };
    try {
      stored = parseStoredMoves(data, key);
    } catch (error) {
      report(error);
      return { storage };
    }
    const marker = stored.checkpoint ? null : storage.getItem(`${key}:result`);
    const receipt = stored.pending.length
      ? storage.getItem(`${key}:outcome`)
      : null;
    let checkpoint = stored.checkpoint;
    let outcome: MoveOutcome | undefined;
    try {
      if (marker) checkpoint = readRoundCheckpoint(marker, key);
      const saved: unknown = receipt && JSON.parse(receipt);
      if (
        isRecord(saved) &&
        saved.data === data &&
        saved.marker === marker &&
        (saved.outcome === "finished" || isRejection(saved.outcome))
      )
        outcome = saved.outcome;
    } catch (error) {
      report(error);
    }
    return {
      storage,
      stored,
      checkpoint,
      outcome,
      persisted: persistedJournal(stored, checkpoint, data, marker, receipt),
    };
  } catch (error) {
    report(error);
    // The queue alone cannot tell us whether replay is safe.
    return stored ? { storage: null, stored } : null;
  }
}

type SavedCheckpoint = StoredMoves["checkpoint"] | null;

function persistedJournal(
  record: StoredMoves,
  checkpoint: SavedCheckpoint,
  data: string,
  marker: string | null,
  receipt: string | null = null,
) {
  return {
    data,
    marker,
    receipt,
    inline: !!record.checkpoint,
    replayable: record.pending.length > 0 && checkpoint?.recovery !== "finish",
  };
}

export class MoveJournalStore {
  rejectedTargets: RejectedMove[] | undefined;
  private readonly key: string;
  private readonly report: (error: unknown) => void;
  private storage: MoveDeliveryStorage | null = null;
  private persisted: ReturnType<typeof persistedJournal> | null = null;
  private unsaved = false;

  constructor(key: string, report: (error: unknown) => void) {
    this.key = key;
    this.report = report;
  }

  get bound() {
    return !!this.storage;
  }

  unbind() {
    this.storage = null;
    this.persisted = null;
  }

  private attempt<T>(operation: (storage: MoveDeliveryStorage) => T) {
    try {
      if (this.storage) return operation(this.storage);
    } catch (error) {
      this.report(error);
    }
  }

  revalidate(outcome?: MoveOutcome) {
    if (!this.storage) return true;
    const saved = this.persisted;
    const matches = (storage: MoveDeliveryStorage) => {
      const data = storage.getItem(this.key);
      if (data === null) {
        this.persisted = null;
        return true;
      }
      return (
        data === saved?.data &&
        (saved.inline ||
          storage.getItem(`${this.key}:result`) === saved.marker) &&
        (!saved.replayable ||
          storage.getItem(`${this.key}:outcome`) === saved.receipt)
      );
    };
    const current = this.attempt(matches) ?? this.attempt(matches);
    if (current === undefined && outcome && saved?.replayable) {
      // Reads can fail while writes work. Never overwrite an unknown queue.
      const { data, marker } = saved;
      this.attempt((storage) =>
        storage.setItem(
          `${this.key}:outcome`,
          JSON.stringify({ data, marker, outcome }),
        ),
      );
    }
    return !!current;
  }

  get hasRecord() {
    return !!this.persisted;
  }

  get inline() {
    return !!this.persisted?.inline;
  }

  get dirty() {
    return this.unsaved;
  }

  read(source: { storage: MoveDeliveryStorage | null }) {
    return readMoveJournal(source, this.key, this.report);
  }

  bind({ storage, persisted }: JournalRead) {
    this.rejectedTargets = undefined;
    this.storage = storage;
    this.persisted = persisted ?? null;
  }

  archive(
    reason: "finished" | "conflict",
    record: StoredMoves | StoredMoves[],
  ) {
    this.attempt((storage) =>
      storage.setItem(`${this.key}:${reason}`, JSON.stringify(record)),
    );
  }

  private writeCheckpoint(
    scope: MoveDeliveryScope,
    checkpoint: NonNullable<SavedCheckpoint>,
  ) {
    if (this.inline) return null;
    return this.attempt((storage) => {
      const marker = JSON.stringify({ version: 1, scope, ...checkpoint });
      storage.setItem(`${this.key}:result`, marker);
      if (this.persisted) {
        this.persisted.marker = marker;
        if (checkpoint.recovery === "finish") this.persisted.replayable = false;
      }
      return marker;
    });
  }

  private commit(persisted: typeof this.persisted) {
    if (this.persisted?.receipt)
      this.attempt((storage) => storage.removeItem(`${this.key}:outcome`));
    this.persisted = persisted;
  }

  private writeRecord(
    storage: MoveDeliveryStorage,
    record: StoredMoves,
    checkpoint: SavedCheckpoint,
    marker = this.persisted?.marker ?? null,
  ) {
    const data = JSON.stringify(record);
    storage.setItem(this.key, data);
    this.commit(persistedJournal(record, checkpoint, data, marker));
  }

  save(
    record: StoredMoves,
    checkpoint: SavedCheckpoint,
    mode: "checkpoint" | "full",
    held?: StoredMoves,
  ) {
    const storage = this.storage;
    if (mode === "checkpoint" && (!storage || !checkpoint)) return;
    if (mode === "full" && held) return;
    const outcome = !!(record.finished || record.rejected);
    try {
      if (!storage) throw new Error("move-storage-unavailable");
      if (!record.pending.length && !outcome) {
        if (!this.persisted && !checkpoint) return;
        storage.removeItem(this.key);
        this.commit(null);
        this.unsaved = false;
        storage.removeItem(`${this.key}:result`);
        return;
      }
      const marker =
        checkpoint && this.writeCheckpoint(record.scope, checkpoint);
      if (marker && mode === "checkpoint" && this.persisted) return;
      // Until verification only the checkpoint may change on the original record.
      const primary = held ?? record;
      const value =
        checkpoint && !marker ? { ...primary, checkpoint } : primary;
      this.writeRecord(storage, value, checkpoint, marker ?? null);
      if (!held) this.unsaved = false;
    } catch (error) {
      if (mode === "checkpoint") {
        if (outcome) this.unsaved = true;
      } else if (storage && !record.pending.length) {
        this.unsaved = outcome || this.hasRecord;
        try {
          if (outcome && this.persisted?.replayable) {
            storage.removeItem(this.key);
            this.commit(null);
          } else if (!outcome && this.hasRecord) {
            // If deletion fails, an empty queue still prevents stale replay.
            const value =
              this.inline && checkpoint ? { ...record, checkpoint } : record;
            this.writeRecord(storage, value, checkpoint);
          }
        } catch {}
      }
      this.report(error);
    }
  }
}

function parseRoundCheckpoint(
  value: unknown,
  key: string,
): ResultCheckpoint & { awaitingHistory?: true } {
  if (
    !onlyFields(value, [
      "version",
      "scope",
      "hostPlayerId",
      "guestPlayerId",
      "revision",
      "recovery",
      "awaitingHistory",
      "hostMoves",
      "guestMoves",
    ]) ||
    value.version !== 1 ||
    ("awaitingHistory" in value && value.awaitingHistory !== true) ||
    !validStoredScope(value.scope) ||
    moveDeliveryStorageKey(value.scope) !== key ||
    !isCanonicalLoginUid(value.hostPlayerId) ||
    !isCanonicalLoginUid(value.guestPlayerId) ||
    value.hostPlayerId === value.guestPlayerId ||
    (value.hostPlayerId !== value.scope.playerId &&
      value.guestPlayerId !== value.scope.playerId) ||
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0
  )
    throw new MoveDeliveryError(INVALID_CHECKPOINT);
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
    throw new MoveDeliveryError(INVALID_CHECKPOINT);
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

type StoredMoveFields = Partial<Record<keyof StoredMoves, unknown>>;

function hasPendingMoveRecords(
  value: StoredMoveFields,
): value is StoredMoveFields & { pending: PendingMove[] } {
  return Array.isArray(value.pending) && value.pending.every(isPendingMove);
}

function isPendingMove(move: unknown): move is PendingMove {
  return (
    isRecord(move) &&
    Object.keys(move).length === 2 &&
    typeof move.moveFen === "string" &&
    !!move.moveFen &&
    !move.moveFen.includes("-") &&
    isMoveFen(move.fen)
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

type MoveQueue = Pick<StoredMoves, "confirmed" | "pending">;

export function pendingCountAt(queue: MoveQueue, target: MoveDeliveryState) {
  if (!queue.pending.length) return 0;
  const count =
    countMoveHistory(target.flatMovesString) -
    countMoveHistory(queue.confirmed.flatMovesString);
  if (count <= 0 || count > queue.pending.length) return 0;
  const prefix = positionAfter(queue.confirmed, queue.pending.slice(0, count));
  return sameState(prefix, target) ? count : 0;
}

function movesAfter(queue: MoveQueue, confirmed: MoveDeliveryState) {
  if (sameState(queue.confirmed, confirmed)) return queue.pending;
  if (!extendsHistory(confirmed, queue.confirmed)) return null;
  const count = pendingCountAt(queue, confirmed);
  if (count) return queue.pending.slice(count);
  const last = positionAfter(queue.confirmed, queue.pending);
  return extendsHistory(confirmed, last) ? [] : null;
}

export function mergeMoveQueues(
  live: MoveQueue,
  saved: MoveQueue,
): MoveQueue | null {
  const [newer, older] = extendsHistory(saved.confirmed, live.confirmed)
    ? [saved, live]
    : [live, saved];
  const suffix = movesAfter(older, newer.confirmed);
  if (!suffix) return null;
  const shared = Math.min(suffix.length, newer.pending.length);
  for (let i = 0; i < shared; i++) {
    if (
      suffix[i]!.moveFen !== newer.pending[i]!.moveFen ||
      suffix[i]!.fen !== newer.pending[i]!.fen
    )
      return null;
  }
  return {
    confirmed: newer.confirmed,
    pending: newer.pending.length >= suffix.length ? newer.pending : suffix,
  };
}

function parseStoredMoves(text: string, key: string): StoredMoves {
  const value: unknown = JSON.parse(text);
  if (
    !onlyFields(value, [
      "version",
      "scope",
      "confirmed",
      "pending",
      "gameVariant",
      "finished",
      "rejected",
      "checkpoint",
    ]) ||
    value.version !== 1 ||
    !validStoredScope(value.scope) ||
    moveDeliveryStorageKey(value.scope) !== key ||
    !validState(value.confirmed) ||
    Object.keys(value.confirmed).length !== 2 ||
    !hasPendingMoveRecords(value) ||
    (Object.hasOwn(value, "gameVariant") &&
      typeof value.gameVariant !== "string") ||
    (Object.hasOwn(value, "finished") && value.finished !== true) ||
    (Object.hasOwn(value, "rejected") &&
      (!isRejection(value.rejected) ||
        value.finished ||
        value.pending.length !== 0))
  ) {
    throw new MoveDeliveryError(INVALID_JOURNAL);
  }
  if (!validState(positionAfter(value.confirmed, value.pending)))
    throw new MoveDeliveryError(INVALID_JOURNAL);
  if (Object.hasOwn(value, "checkpoint"))
    value.checkpoint = inlineCheckpoint(value.checkpoint, value.scope);
  return value as StoredMoves;
}
