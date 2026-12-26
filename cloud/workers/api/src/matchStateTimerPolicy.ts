import { writeMatchTimer, type MatchDocument } from "./matchRecordCodec.ts";
import {
  MATCH_TIMER_DURATION_MS,
  MATCH_TIMER_TERMINAL,
  formatMatchTimer,
  parseStrictMatchTimer,
  matchTimersEqual,
  type RunningMatchTimer,
} from "@mons/shared/timers";
import { AuthApiFailure } from "./authErrors.ts";
import type { MatchTimerStartCandidate } from "./matchTimerRecords.ts";
import type { MatchTimerGameState, MatchTimerRecord } from "./matchTimer.ts";
import { canonicalMatchStateJson } from "./matchStateLogic.ts";
import {
  createClaimedTimerDocument,
  pendingTimerClaim,
  readCommittedTimerClaim,
  timerClaimStatus,
  timerClaimIdentityMatches,
  type ClaimedTimerWrite,
  type RetainedTimerClaim,
} from "./matchClaimCodec.ts";
import type {
  MatchStateClaimTimerRequest,
  MatchStatePair,
} from "./matchStateTypes.ts";

export type TimerPair = {
  pair: MatchStatePair & {
    playerMatch: MatchDocument;
    opponentMatch: MatchDocument;
  };
  player: MatchTimerRecord;
  opponent: MatchTimerRecord;
  game: MatchTimerGameState;
};

export type MatchStateTimerStartPreparation = {
  turnNumber: number;
  existingTimer: RunningMatchTimer | null;
};

function fail(message: string): never {
  throw new AuthApiFailure(409, "failed-precondition", message);
}

function timerTerminal(pair: TimerPair): boolean {
  return (
    pair.player.status === "surrendered" ||
    pair.opponent.status === "surrendered" ||
    pair.player.timer.state === "finished" ||
    pair.opponent.timer.state === "finished" ||
    pair.game.winner !== undefined
  );
}

function assertTimerTurn(pair: TimerPair, claim = false): void {
  if (timerTerminal(pair)) fail("game is already over.");
  if (!pair.game.historyValid) fail("something is wrong with the moves.");
  if (pair.game.activeColor !== pair.opponent.color) {
    fail(
      claim
        ? "can't claim timer victory on your own turn."
        : "can't start a timer on your own turn.",
    );
  }
}

export function prepareMatchStateTimerStart(
  pair: TimerPair,
): MatchStateTimerStartPreparation {
  assertTimerTurn(pair);
  const stored = parseStrictMatchTimer(pair.player.timer);
  if (stored && stored.turnNumber > pair.game.turnNumber)
    fail("game state changed.");
  return {
    turnNumber: pair.game.turnNumber,
    existingTimer: stored?.turnNumber === pair.game.turnNumber ? stored : null,
  };
}

export function buildMatchStateTimerStartCandidate(
  prepared: MatchStateTimerStartPreparation,
  nowMs: number,
): MatchTimerStartCandidate {
  return {
    timer:
      prepared.existingTimer ??
      formatMatchTimer(
        prepared.turnNumber,
        nowMs + MATCH_TIMER_DURATION_MS + 500,
      ),
    turnNumber: prepared.turnNumber,
  };
}

export function decideMatchStateTimerStartCommit(
  current: TimerPair,
  marker: MatchTimerStartCandidate,
): { changed: boolean; playerMatch: MatchDocument; timer: RunningMatchTimer } {
  assertTimerTurn(current);
  if (marker.turnNumber > current.game.turnNumber) fail("game state changed.");
  const parsedMarker = parseStrictMatchTimer(marker.timer);
  if (
    marker.turnNumber !== current.game.turnNumber ||
    parsedMarker?.turnNumber !== marker.turnNumber
  ) {
    throw new AuthApiFailure(
      503,
      "unavailable",
      "gameplay-service-unavailable",
    );
  }
  const currentTimer = parseStrictMatchTimer(current.player.timer);
  if (currentTimer && currentTimer.turnNumber > current.game.turnNumber)
    fail("game state changed.");
  return {
    changed: !matchTimersEqual(current.player.timer, marker.timer),
    playerMatch: writeMatchTimer(current.pair.playerMatch, marker.timer),
    timer: marker.timer,
  };
}

export function validateEventTimer(
  player: MatchTimerRecord,
  opponent: MatchTimerRecord,
  game: MatchTimerGameState,
  marker: RunningMatchTimer | null,
  claim: RetainedTimerClaim | undefined,
  nowMs: number,
  opponentMarker?: RunningMatchTimer,
  source: "local" | "event" = "event",
): RunningMatchTimer | null {
  const active = parseStrictMatchTimer(player.timer);
  const claimed = parseStrictMatchTimer(claim?.timer);
  const timer = active ?? marker ?? claimed;
  const claimedAtMs = claim?.claimedAtMs ?? nowMs;
  // A migrated idle opponent can retain a marker for the adjudicated turn.
  const copiedMarker =
    source === "local" &&
    opponent.timer.state === "idle" &&
    opponentMarker?.turnNumber === game.turnNumber &&
    claim?.status === "claimed" &&
    claimed &&
    marker &&
    matchTimersEqual(claimed, marker);
  if (
    player.color === opponent.color ||
    !game.historyValid ||
    game.winner !== undefined ||
    game.activeColor !== opponent.color ||
    player.timer.state === "idle" ||
    (!timer && (opponentMarker || opponent.timer.state === "running")) ||
    opponent.timer.state === "finished" ||
    (opponent.timer.state === "running" &&
      opponent.timer.turnNumber >= game.turnNumber) ||
    (opponentMarker &&
      opponentMarker.turnNumber >= game.turnNumber &&
      !copiedMarker) ||
    (claim && claim.turnNumber !== game.turnNumber) ||
    claimedAtMs > nowMs ||
    (timer &&
      (timer.turnNumber !== game.turnNumber ||
        timer.deadlineAtMs > claimedAtMs ||
        (marker && !matchTimersEqual(timer, marker)) ||
        (claimed && !matchTimersEqual(timer, claimed))))
  )
    fail("match-state-event-claim-conflict");
  return timer;
}

export function timerEvidence(
  retained: RetainedTimerClaim,
  {
    inviteId,
    playerId,
    opponentId,
  }: { inviteId: string; playerId: string; opponentId: string | undefined },
  timer: MatchTimerRecord["timer"],
  nowMs: number,
  starts: readonly {
    playerId: string;
    opponentId: string;
    timer: RunningMatchTimer;
  }[] = [],
) {
  let marker = null;
  let opponentMarker;
  for (const start of starts) {
    if (start.playerId === playerId && start.opponentId === opponentId)
      marker = start.timer;
    else if (start.playerId === opponentId && start.opponentId === playerId)
      opponentMarker = start.timer;
    else fail("match-state-event-claim-conflict");
  }
  // A terminal document may retain its running clock only in local storage.
  const clock =
    timer.state === "finished" ? marker : parseStrictMatchTimer(timer);
  const superseded =
    retained?.status === "pending" &&
    retained.expiresAtMs <= nowMs &&
    clock &&
    retained.turnNumber < clock.turnNumber &&
    opponentId &&
    (timerClaimIdentityMatches(retained, playerId, opponentId, inviteId) ||
      timerClaimIdentityMatches(retained, opponentId, playerId, inviteId));
  return { claim: superseded ? null : retained, marker, opponentMarker };
}

export function timerClaimToAttach(
  existing: RetainedTimerClaim,
  incoming: ClaimedTimerWrite,
  nowMs: number,
): ClaimedTimerWrite | null {
  if (!existing) return incoming;
  // Terminal-only event retries omit the clock that established the deadline.
  const claim =
    incoming.timer.state === "finished"
      ? { ...incoming, timer: existing.timer }
      : incoming;
  if (existing.status === "claimed") {
    if (canonicalMatchStateJson(existing) !== canonicalMatchStateJson(claim))
      fail("match-state-event-claim-conflict");
    return null;
  }
  if (
    existing.expiresAtMs > nowMs ||
    !timerClaimIdentityMatches(
      existing,
      claim.playerId,
      claim.opponentId,
      claim.inviteId,
    ) ||
    existing.turnNumber !== claim.turnNumber ||
    !matchTimersEqual(existing.timer, claim.timer)
  )
    fail("match-state-event-claim-conflict");
  return claim;
}

export function decideMatchStateTimerClaim(
  current: TimerPair,
  input: MatchStateClaimTimerRequest,
  nowMs: number,
  sealedAtMs: number | null = null,
  evidence = timerEvidence(
    current.pair.claim,
    input,
    current.player.timer,
    nowMs,
  ),
): {
  changed: boolean;
  playerMatch: MatchDocument;
  claim: ClaimedTimerWrite;
  claimedAtMs: number;
} {
  const { claim: existing, marker } = evidence;
  const replay = current.player.timer.state === "finished";
  if (replay) {
    if (
      current.player.status === "surrendered" ||
      current.opponent.timer.state === "finished" ||
      (marker && marker.turnNumber !== current.game.turnNumber) ||
      (existing && existing.turnNumber !== current.game.turnNumber)
    )
      fail("match-state-event-claim-conflict");
  } else {
    assertTimerTurn(current, true);
    if (current.player.timer.state === "idle")
      fail("could not find an existing timer.");
    const timer = parseStrictMatchTimer(current.player.timer);
    if (!timer) fail("wrong timer format.");
    if (timer.turnNumber !== current.game.turnNumber)
      fail("can't claim this timer anymore, it's turn is over.");
    if (timer.deadlineAtMs > nowMs)
      fail(`can't claim yet, ${timer.deadlineAtMs - nowMs} ms remaining`);
    if (timerClaimStatus(existing) === "claimed") {
      const committed = readCommittedTimerClaim(existing, input.inviteId);
      if (
        !committed ||
        committed.playerId !== input.playerId ||
        committed.opponentId !== input.opponentId ||
        !matchTimersEqual(committed.timer, current.player.timer) ||
        committed.turnNumber !== current.game.turnNumber
      )
        fail("game state changed.");
    } else {
      const pending = pendingTimerClaim(existing);
      if (pending && pending.expiresAtMs > nowMs) fail("game state changed.");
    }
  }
  const claimedAtMs = existing?.claimedAtMs ?? sealedAtMs ?? nowMs;
  const timer = replay
    ? (existing?.timer ?? marker ?? current.player.timer)
    : current.player.timer;
  if (timer.state === "idle") fail("could not find an existing timer.");
  const claim = createClaimedTimerDocument({
    schemaVersion: 1,
    status: "claimed",
    playerId: input.playerId,
    opponentId: input.opponentId,
    inviteId: input.inviteId,
    timer,
    turnNumber: current.game.turnNumber,
    claimedAtMs,
    expiresAtMs: null,
  });
  const attach = timerClaimToAttach(existing, claim, nowMs);
  return {
    changed: !replay || attach !== null,
    playerMatch: replay
      ? current.pair.playerMatch
      : writeMatchTimer(current.pair.playerMatch, MATCH_TIMER_TERMINAL),
    claim,
    claimedAtMs,
  };
}
