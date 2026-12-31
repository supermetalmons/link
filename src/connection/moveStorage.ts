import type { MatchSyncSnapshot } from "@mons/shared/match-sync";
import {
  MOVE_CONFLICT,
  MOVE_FINISHED,
  MoveDeliveryError,
} from "./moveFailure.ts";
import {
  coversMovePosition,
  pendingCountAt,
  sameState,
  positionAfter,
  type JournalRead,
  type MoveDeliveryScope,
  type MoveDeliveryState,
  type RejectedMove,
  type ResultCheckpoint,
  type StoredMoves,
} from "./moveJournal.ts";
import {
  keepJournal,
  reduceMoves,
  rejectionOf,
  type MoveState,
} from "./moveState.ts";
import {
  reconcileJournal,
  sameRoundPlayers,
  type InMemoryJournal,
} from "./roundReconciliation.ts";

export type JournalSource =
  "initial" | "attach" | "outcome" | MatchSyncSnapshot;
export type StorageWait = "moves" | "finish" | "end" | "pair";
export type EndStorage = "unread" | "closing" | "ready";
export type RejectedQueue = "local" | "stored" | "both";

export type JournalEvent = {
  type: "journal";
  origin: JournalSource;
  observedRevision: number;
  read: JournalRead | null;
  end: EndStorage;
  rejectedTargets: readonly RejectedMove[] | undefined;
  sending: boolean;
  flushing: boolean;
  currentBoard: boolean;
};

export type JournalEffect =
  | { type: "bind"; read: JournalRead }
  | {
      type: "cancelDelivery" | "retireAttempts" | "saveCheckpoint" | "save";
    }
  | ({ type: "archive"; reason: "finished" | "conflict" } & (
      | { local: MoveState; stored?: StoredMoves }
      | { local?: never; stored: StoredMoves }
    ))
  | { type: "rejectBarriers"; error: Error; preserveReadmission?: boolean }
  | {
      type: "rejectMoves";
      source: RejectedQueue;
      checkpoint: ResultCheckpoint | null;
    }
  | { type: "retarget"; target: MoveDeliveryState };

type Binding =
  | { kind: "unread"; wait: StorageWait | null }
  | { kind: "blocked"; wait: StorageWait }
  | { kind: "bound"; moves: MoveState; effects: JournalEffect[] }
  | {
      kind: "superseded";
      position: MoveDeliveryState;
      variant: string;
      effects: JournalEffect[];
    };

export function savedCheckpoint({ checkpoint, requirement }: MoveState) {
  return (
    checkpoint && {
      ...checkpoint,
      ...(requirement?.kind === "finished" && { recovery: "finish" as const }),
      ...(requirement?.kind === "pair" && { awaitingHistory: true as const }),
    }
  );
}

export function storedMoves(
  scope: MoveDeliveryScope,
  moves: MoveState,
  inline: boolean,
): StoredMoves {
  const checkpoint = inline && savedCheckpoint(moves);
  const rejected = rejectionOf(moves);
  return {
    version: 1,
    scope,
    confirmed: moves.confirmed,
    pending: moves.pending,
    ...(moves.variant ? { gameVariant: moves.variant } : {}),
    ...(moves.requirement?.kind === "finished" ? { finished: true } : {}),
    ...(rejected && { rejected }),
    ...(checkpoint && { checkpoint }),
  };
}

function journalState(moves: MoveState): InMemoryJournal {
  return {
    confirmed: moves.confirmed,
    pending: moves.pending,
    rejected:
      rejectionOf(moves) ??
      (moves.requirement?.kind === "pair" ? "invalid" : undefined),
    checkpoint: moves.checkpoint,
    finished: moves.requirement?.kind === "finished",
  };
}

function restoreOutcome(
  stored: StoredMoves,
  { outcome, checkpoint }: JournalRead,
  targets: JournalEvent["rejectedTargets"],
): StoredMoves {
  if (outcome === "finished") return { ...stored, pending: [], finished: true };
  if (outcome) return { ...stored, pending: [], rejected: outcome };
  const rejected =
    checkpoint &&
    targets?.some(
      ({ players, base, target }) =>
        sameRoundPlayers(players, checkpoint) &&
        (sameState(stored.confirmed, base) || pendingCountAt(stored, base)) &&
        pendingCountAt(stored, target),
    );
  return rejected ? { ...stored, pending: [] } : stored;
}

function restoreQueue(
  moves: MoveState,
  event: JournalEvent,
  plan: InMemoryJournal,
  stored: StoredMoves,
  effects: JournalEffect[],
) {
  const initial = event.origin === "initial";
  const { confirmed, pending, finished, rejected } = plan;
  const changed =
    !initial && (confirmed !== moves.confirmed || pending !== moves.pending);
  const next = reduceMoves(moves, { type: "restore", plan, stored, initial });
  const displaced =
    changed &&
    moves.pending.length > 0 &&
    !coversMovePosition(next.latest, moves.latest);
  const displacedSaved =
    changed &&
    stored.pending.length > 0 &&
    !coversMovePosition(
      next.latest,
      positionAfter(stored.confirmed, stored.pending),
    );
  if (displaced)
    effects.push({
      type: "archive",
      reason: "conflict",
      local: moves,
      ...(displacedSaved && { stored }),
    });
  else if (displacedSaved)
    effects.push({ type: "archive", reason: "conflict", stored });
  const cancel =
    !initial &&
    !!(stored.rejected || finished || displaced) &&
    (!!moves.pending.length || event.flushing);
  if (
    !initial &&
    (rejected || finished || changed) &&
    (cancel || plan.checkpoint?.recovery || !event.sending)
  ) {
    // A detached read can supply the very snapshot that unblocks its next send.
    effects.push(
      typeof event.origin === "object" && !event.currentBoard
        ? { type: "retireAttempts" }
        : { type: "cancelDelivery" },
    );
  }
  if (cancel) {
    const reason = finished && plan.checkpoint ? MOVE_FINISHED : MOVE_CONFLICT;
    effects.push(
      { type: "rejectBarriers", error: new MoveDeliveryError(reason) },
      { type: "rejectMoves", source: "local", checkpoint: moves.checkpoint },
    );
  } else if (changed && event.flushing)
    effects.push({ type: "retarget", target: next.latest });
  return next;
}

export function bindJournal(
  moves: MoveState,
  wait: StorageWait | null,
  event: JournalEvent,
): Binding {
  const { origin, read, end } = event;
  if (!read) {
    if (wait === "pair" || (!wait && end === "closing")) wait = "moves";
    return { kind: "unread", wait };
  }
  const { stored, checkpoint } = read;
  if (!read.storage || (end === "unread" && origin !== "outcome")) {
    wait = stored?.finished
      ? "finish"
      : stored || moves.pending.length || moves.requirement
        ? "moves"
        : "end";
    return { kind: "blocked", wait };
  }

  const effects: JournalEffect[] = [{ type: "bind", read }];
  if (!stored) {
    if (keepJournal(moves)) effects.push({ type: "save" });
    return { kind: "bound", moves, effects };
  }
  // A cached position predating a live send cannot resolve competing queues.
  const snapshot =
    typeof origin === "object" &&
    !(event.sending && origin.revision === moves.checkpoint?.revision)
      ? origin
      : undefined;
  const live = origin === "initial" ? null : journalState(moves);
  const saved = restoreOutcome(stored, read, event.rejectedTargets);
  const plan =
    snapshot && snapshot.revision < event.observedRevision
      ? "wait"
      : reconcileJournal(live, saved, checkpoint, snapshot);
  if (plan === "wait") return { kind: "blocked", wait: "pair" };

  if (saved !== stored)
    effects.push({
      type: "archive",
      reason: saved.finished ? "finished" : "conflict",
      stored,
    });
  if (plan === "superseded") {
    if (saved.pending.length)
      effects.push({ type: "archive", reason: "conflict", stored: saved });
    const actor =
      snapshot &&
      (snapshot.hostPlayerId === stored.scope.playerId
        ? snapshot.hostMatch
        : snapshot.guestMatch);
    if (actor && !moves.checkpoint && !moves.pending.length)
      return {
        kind: "superseded",
        position: actor,
        variant: actor.gameVariant,
        effects,
      };
    effects.push({ type: "save" });
    return { kind: "bound", moves, effects };
  }
  if (!saved.finished && (saved !== stored || stored.rejected))
    effects.push({
      type: "rejectMoves",
      source: "stored",
      checkpoint: checkpoint ?? null,
    });
  const next = restoreQueue(moves, event, plan, saved, effects);
  if (saved !== stored || (live && (!stored.finished || live.finished))) {
    if (next.requirement?.kind !== "pair" || !next.requirement.held)
      effects.push({ type: "save" });
    else if (live?.checkpoint?.recovery || live?.rejected)
      effects.push({ type: "saveCheckpoint" });
  }
  return { kind: "bound", moves: next, effects };
}
