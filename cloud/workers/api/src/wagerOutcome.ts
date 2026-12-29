import {
  assertWagerReservations,
  matchesPendingRelease,
  reservationIdsFor,
  type RoundReservations,
} from "./wagerReservationLineage.ts";
import {
  WagerReservationLineageError,
  canRepairWagerHolds,
  hasUncertainWagerMarker,
  wagerReferencesReservationOperation,
  type DecodedWager,
} from "./wagerModel.ts";
import { WAGER_CRITICAL_PHASE_TIMEOUT_MS } from "./wagerPublication.ts";
import { createOperationId } from "./wagerFrozenRecords.ts";
import {
  readUnlistedReservation,
  type WagerTransferRelease,
} from "./wagerReservationOperations.ts";
import type { WagerKey, WagerReadSnapshot } from "./wagerStateRepository.ts";
import {
  readStoredSettlement,
  WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON,
  type WagerSettlement,
  type SettlementRelease,
  type WagerSettlementResolution,
  type ClaimWagerSettlementCommand,
} from "./wagerStateCommands.ts";
import { resolveMatchOutcome } from "@mons/shared/match-protocol";
import { parseInviteMatchIndex } from "@mons/shared/rematches";
import {
  inviteMatchesParticipants,
  readInviteDocument,
} from "@mons/shared/invite-records";
import { isRegisteredMatch } from "./inviteMatchPolicy.ts";
import type {
  WagerOutcomeResolveRequest,
  WagerOutcomeResolveResponse,
} from "@mons/shared/wagers";
import type { GameSessionMatch } from "@mons/shared/game-sessions";
import { readMatchDocument } from "./matchRecordCodec.ts";
import { Game, resolveMatch } from "mons-rules";
import { AuthApiFailure } from "./authErrors.ts";
import {
  readSettlementMatchPair,
  type RoomSettlementDisposition,
} from "./gameplayMatchReads.ts";
import { enforceRateLimit } from "./rateLimit.ts";
import type { RequestIdentity } from "./requestIdentity.ts";
import type {
  GameplayRepository,
  WagerTransferResult,
  WagerWriteRepository,
} from "./gameplayRepository.ts";
import {
  ensureWagerAgreementLineageReady,
  resolveWagerParticipants,
} from "./wagerProposal.ts";

export { WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON } from "./wagerStateCommands.ts";
export const WAGER_SETTLEMENT_INITIAL_RETRY_DELAY_SECONDS = 60;

type MatchRecord = Pick<
  GameSessionMatch,
  "color" | "fen" | "flatMovesString" | "status" | "timer"
>;

export type WagerOutcomeDependencies = {
  assertMutationAllowed?: () => Promise<void>;
  now?: () => number;
  resolveResult?: (
    player: MatchRecord,
    opponent: MatchRecord,
  ) => "gg" | "none" | "win";
  scheduleRetry?: (task: WagerSettlementRetryTask) => Promise<void>;
  signal?: AbortSignal;
};

export type { WagerSettlementResolution } from "./wagerStateCommands.ts";

export type WagerSettlementRetryTask = {
  inviteId: string;
  kind: "wager-settlement";
  matchId: string;
  operationId: string;
  resolution?: WagerSettlementResolution;
};

export type WagerSettlementRetryState =
  "completed" | "pending" | "stale" | "unclaimed";

function parseMatchRecord(value: unknown): MatchRecord | null {
  if (value === null) return null;
  const match = readMatchDocument(value);
  if (!match)
    throw new AuthApiFailure(
      409,
      "failed-precondition",
      "match-result-unavailable",
    );
  return match;
}

export function resolveWagerMatchResult(
  player: MatchRecord,
  opponent: MatchRecord,
): "gg" | "none" | "win" {
  const { winner } = resolveMatchOutcome(player, opponent, {
    Game,
    resolveMatch,
  });
  if (!winner) return "none";
  return winner === "player" ? "win" : "gg";
}

async function readWagerMatchPair(
  { inviteId, matchId }: WagerKey,
  playerUid: string,
  opponentUid: string,
  repository: Pick<GameplayRepository, "readMatchPair">,
  forSettlement: boolean,
  signal?: AbortSignal,
) {
  const pair = await readSettlementMatchPair(
    repository,
    {
      inviteId,
      matchId,
      playerId: playerUid,
      opponentId: opponentUid,
      ...(forSettlement && { forSettlement: "wagers" }),
    },
    signal,
  );
  if (pair.kind === "quarantined")
    throw new AuthApiFailure(
      409,
      "failed-precondition",
      "match-result-unavailable",
    );
  return {
    ...pair,
    playerMatch: parseMatchRecord(pair.playerMatch),
    opponentMatch: parseMatchRecord(pair.opponentMatch),
  };
}

export async function buildWagerClaim(
  wagerKey: WagerKey,
  resolution: ClaimWagerSettlementCommand["resolution"],
  nowMs: number,
  existingId?: string,
): Promise<ClaimWagerSettlementCommand> {
  const [operationId, winner, loser] = await Promise.all([
    existingId ??
      createOperationId(
        "wager-settlement",
        wagerKey.inviteId,
        wagerKey.matchId,
      ),
    reservationIdsFor(wagerKey, resolution.winnerUid),
    reservationIdsFor(wagerKey, resolution.loserUid),
  ]);
  const reservationOperationIdsByUid = {
    [resolution.winnerUid]: winner,
    [resolution.loserUid]: loser,
  };
  return { resolution, operationId, now: nowMs, reservationOperationIdsByUid };
}

async function claimSettlement(
  wagerKey: WagerKey,
  command: ClaimWagerSettlementCommand,
  verified: DecodedWager | null,
  repository: WagerWriteRepository,
  signal?: AbortSignal,
  assertMutationAllowed?: () => Promise<void>,
): Promise<
  | "already-resolved"
  | "insufficient-materials"
  | "no-wager"
  | "manual-required"
  | "settlement-conflict"
  | WagerSettlement
> {
  let current: DecodedWager | null;
  await assertMutationAllowed?.();
  try {
    const transaction = await repository.wagerWriter.claimSettlement(
      wagerKey,
      command,
      signal,
    );
    if (transaction.decision === "manual-required") return "manual-required";
    if (transaction.decision === "no-wager") {
      return "no-wager";
    }
    current = transaction.value;
  } catch (error) {
    if (error instanceof WagerReservationLineageError) throw error;
    current = await repository.wagers.readWager(wagerKey, signal);
  }
  if (current?.state === "blocked") return "manual-required";
  const settlement = readStoredSettlement(current);
  if (!settlement) throw new Error("wager-settlement-unavailable");
  if (!matchesClaim(settlement, command)) return "settlement-conflict";
  if (current)
    await assertWagerReservations(
      wagerKey,
      current,
      command.reservationOperationIdsByUid,
      { reader: repository.wagers, operationId: command.operationId, verified },
    );
  if (settlement.state === "completed") {
    return settlement.failureReason ===
      WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON
      ? WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON
      : "already-resolved";
  }
  return settlement;
}

async function settlementRelease(
  repository: WagerWriteRepository,
  key: WagerKey,
  { uid, reservationOperationIds }: SettlementRelease,
  ids?: ClaimWagerSettlementCommand["reservationOperationIdsByUid"],
): Promise<WagerTransferRelease> {
  const unlisted = (kind: "accept" | "send") =>
    readUnlistedReservation(
      repository,
      key,
      uid,
      kind,
      reservationOperationIds,
      ids?.[uid]?.[kind],
    );
  const [accept, send] = await Promise.all([
    unlisted("accept"),
    unlisted("send"),
  ]);
  const operations = reservationOperationIds.map((id) => ({
    id,
    listed: true,
  }));
  if (accept) operations.unshift({ id: accept, listed: false });
  if (send) operations.push({ id: send, listed: false });
  return { uid, operations };
}

async function completeSettlement(
  inviteId: string,
  matchId: string,
  settlement: WagerSettlement,
  repository: WagerWriteRepository,
  now: () => number,
  signal?: AbortSignal,
  assertMutationAllowed?: () => Promise<void>,
  ids?: ClaimWagerSettlementCommand["reservationOperationIdsByUid"],
  beforeFirstTransfer?: () => Promise<void>,
): Promise<null | typeof WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON> {
  const wagerKey: WagerKey = { inviteId, matchId };
  let transfer: WagerTransferResult | undefined;
  if (settlement.kind === "agreed") {
    const releases = await Promise.all(
      settlement.releases.map((entry) =>
        settlementRelease(repository, wagerKey, entry, ids),
      ),
    );
    await assertMutationAllowed?.();
    transfer = await repository.transferWager(
      {
        ...wagerKey,
        operationId: settlement.operationId,
        fingerprint: settlement.fingerprint,
        winnerProfileId: settlement.winnerProfileId,
        loserProfileId: settlement.loserProfileId,
        material: settlement.material,
        count: settlement.count,
        appliedAtMs: now(),
      },
      releases,
      async () => {
        if (!matchesPendingRelease(settlement))
          throw new WagerReservationLineageError();
        await beforeFirstTransfer?.();
      },
    );
  }
  const insufficientMaterials = transfer === "insufficient-materials";
  const completedAtMs = now();
  await assertMutationAllowed?.();
  if (transfer === "applied") {
    await repository.wagerWriter.completeSettlement(
      wagerKey,
      { settlement, completedAtMs, insufficientMaterials },
      signal,
    );
  } else {
    // Older transfer receipts can predate the release of either player's reservations.
    const result = await repository.wagerWriter.applyProposal(
      wagerKey,
      {
        kind: "settle",
        playerUid: settlement.releases[0]!.uid,
        opponentUid: settlement.releases[1]!.uid,
        operationId: settlement.operationId,
        settlement,
        insufficientMaterials,
        now: completedAtMs,
      },
      signal ?? AbortSignal.timeout(WAGER_CRITICAL_PHASE_TIMEOUT_MS),
    );
    if (
      !result ||
      result === "insufficient-materials" ||
      result.state !== "settled" ||
      result.settlement?.operationId !== settlement.operationId ||
      result.settlement.fingerprint !== settlement.fingerprint
    )
      throw new WagerReservationLineageError();
  }
  return insufficientMaterials
    ? WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON
    : null;
}

type RepairSource = {
  operationId: string;
  resolution?: ClaimWagerSettlementCommand["resolution"];
  reservationOperationIdsByUid?: ClaimWagerSettlementCommand["reservationOperationIdsByUid"];
};
type WagerRetryReader = Pick<
  GameplayRepository,
  "wagers" | "readInviteMetadata"
>;

async function planSettlementRepair(
  key: WagerKey,
  wager: DecodedWager | null,
  repository: WagerRetryReader,
  source: RepairSource,
  signal?: AbortSignal,
) {
  const settlement = wager?.settlement;
  let players: string[];
  if (settlement?.state === "completed") {
    players = settlement.releases.map(({ uid }) => uid);
  } else if (source.resolution) {
    players = [source.resolution.winnerUid, source.resolution.loserUid];
  } else {
    const invite = await registeredInvite(key, repository);
    if (!invite?.guestId) return null;
    players = [invite.hostId, invite.guestId];
  }
  if (players.length !== 2 || players[0] === players[1]) return null;
  const candidates = await Promise.all(
    players.map(async (uid) => {
      const ids =
        source.reservationOperationIdsByUid?.[uid] ??
        (await reservationIdsFor(key, uid));
      return [ids.accept, ids.send].flatMap((operationId) =>
        wagerReferencesReservationOperation(wager, uid, operationId)
          ? []
          : [
              {
                uid,
                operationId,
                fenceMissing:
                  settlement?.state === "completed" && operationId === ids.send,
              },
            ],
      );
    }),
  );
  const unlisted = candidates.flat();
  if (
    !unlisted.length ||
    !(await repository.wagers.needsReservationRepair(unlisted, signal))
  )
    return null;
  return {
    kind: "repair" as const,
    playerUid: players[0]!,
    opponentUid: players[1]!,
    operationId: source.operationId,
  };
}

type SettlementRepair = NonNullable<
  Awaited<ReturnType<typeof planSettlementRepair>>
>;

async function repairLegacySettlement(
  key: WagerKey,
  repair: SettlementRepair,
  repository: WagerWriteRepository,
  now: () => number,
  assertMutationAllowed?: () => Promise<void>,
  signal?: AbortSignal,
) {
  await assertMutationAllowed?.();
  const result = await repository.wagerWriter.applyProposal(
    key,
    { ...repair, now: now() },
    signal ?? AbortSignal.timeout(WAGER_CRITICAL_PHASE_TIMEOUT_MS),
  );
  if (
    result &&
    result !== "insufficient-materials" &&
    result.state === "blocked"
  )
    throw new WagerReservationLineageError();
}

async function registeredInvite(
  { inviteId, matchId }: WagerKey,
  repository: Pick<GameplayRepository, "readInviteMetadata">,
) {
  const invite = readInviteDocument(
    await repository.readInviteMetadata(inviteId),
  );
  return invite && isRegisteredMatch(invite, inviteId, matchId) ? invite : null;
}

class StaleQueuedResult extends Error {}

function matchesClaim(
  settlement: WagerSettlement,
  claim: ClaimWagerSettlementCommand,
) {
  return (
    settlement.operationId === claim.operationId &&
    (settlement.kind !== "agreed" ||
      (settlement.winnerUid === claim.resolution.winnerUid &&
        settlement.loserUid === claim.resolution.loserUid))
  );
}

async function matchesQueuedResult(
  task: WagerSettlementRetryTask,
  repository: WagerWriteRepository,
  source?:
    | SettlementRepair
    | Extract<WagerSettlement, { kind: "proposals"; state: "pending" }>,
): Promise<boolean> {
  const { inviteId, matchId, resolution } = task;
  const refund = source?.kind === "proposals";
  const [playerUid, opponentUid] = refund
    ? source.releases.map(({ uid }) => uid)
    : [
        resolution?.winnerUid ?? source?.playerUid,
        resolution?.loserUid ?? source?.opponentUid,
      ];
  if (!playerUid || !opponentUid) return false;
  const invite = readInviteDocument(
    await repository.readInviteMetadata(inviteId),
  );
  if (!invite || !inviteMatchesParticipants(invite, playerUid, opponentUid))
    return false;
  const registered = isRegisteredMatch(invite, inviteId, matchId);
  if (
    !registered &&
    (!refund ||
      task.operationId !==
        (await createOperationId("wager-settlement", inviteId, matchId)) ||
      (resolution &&
        !inviteMatchesParticipants(
          invite,
          resolution.winnerUid,
          resolution.loserUid,
        )))
  )
    return false;
  try {
    const pair = await readWagerMatchPair(
      task,
      playerUid,
      opponentUid,
      repository,
      true,
    );
    if (
      pair.kind === "room" &&
      (registered || pair.disposition !== "unconfirmed")
    )
      return false;
    if (!pair.playerMatch || !pair.opponentMatch) return false;
    const result = resolveWagerMatchResult(
      pair.playerMatch,
      pair.opponentMatch,
    );
    return resolution && !refund ? result === "win" : result !== "none";
  } catch (error) {
    if (
      error instanceof AuthApiFailure &&
      error.status === 409 &&
      error.message === "match-result-unavailable"
    )
      return false;
    throw error;
  }
}

async function reservationsForRelease(
  key: WagerKey,
  players: readonly string[],
) {
  return Object.fromEntries(
    await Promise.all(
      players.map(
        async (uid) => [uid, await reservationIdsFor(key, uid)] as const,
      ),
    ),
  );
}

async function readWagerSettlementRetry(
  task: WagerSettlementRetryTask,
  repository: WagerRetryReader,
  now: () => number = Date.now,
): Promise<
  | { state: "completed" }
  | { state: "repair"; repair: SettlementRepair; verify: boolean }
  | { state: "stale" }
  | {
      state: "unclaimed";
      claim: ClaimWagerSettlementCommand;
      wager: DecodedWager | null;
    }
  | {
      settlement: Extract<WagerSettlement, { state: "pending" }>;
      state: "pending";
      ids: RoundReservations;
    }
> {
  if (
    parseInviteMatchIndex(task.inviteId, task.matchId) === null ||
    !/^[a-f0-9]{64}$/.test(task.operationId)
  ) {
    return { state: "stale" };
  }
  const { wager, resolutionMarker } = await repository.wagers.readWagerSnapshot(
    {
      inviteId: task.inviteId,
      matchId: task.matchId,
    },
  );
  if (
    wager?.state === "blocked" ||
    hasUncertainWagerMarker(wager, resolutionMarker)
  )
    return { state: "stale" };
  const settlement = readStoredSettlement(wager);
  if (settlement) {
    if (settlement.operationId !== task.operationId) return { state: "stale" };
    if (settlement.state === "pending" && wager) {
      const ids = await reservationsForRelease(
        task,
        settlement.releases.map(({ uid }) => uid),
      );
      await assertWagerReservations(task, wager, ids, {
        reader: repository.wagers,
        operationId: task.operationId,
      });
      return { settlement, state: "pending", ids };
    }
  } else if (
    (task.resolution &&
      task.resolution.winnerUid === task.resolution.loserUid) ||
    task.operationId !==
      (await createOperationId("wager-settlement", task.inviteId, task.matchId))
  ) {
    return { state: "stale" };
  }
  if (!canRepairWagerHolds(wager, resolutionMarker)) {
    if (!task.resolution) return { state: "stale" };
    const claim = await buildWagerClaim(
      task,
      task.resolution,
      now(),
      task.operationId,
    );
    if (wager)
      await assertWagerReservations(
        task,
        wager,
        claim.reservationOperationIdsByUid,
        { reader: repository.wagers, operationId: task.operationId },
      );
    return { state: "unclaimed", claim, wager };
  }
  const repair = await planSettlementRepair(task, wager, repository, task);
  if (repair) return { state: "repair", repair, verify: !settlement };
  return { state: wager || resolutionMarker ? "completed" : "stale" };
}

export async function classifyWagerSettlementRetry(
  task: WagerSettlementRetryTask,
  repository: WagerRetryReader,
): Promise<WagerSettlementRetryState> {
  try {
    const retry = await readWagerSettlementRetry(task, repository);
    if (retry.state === "repair") return "pending";
    return retry.state;
  } catch (error) {
    if (error instanceof WagerReservationLineageError) return "stale";
    throw error;
  }
}

export async function resumeWagerSettlement(
  task: WagerSettlementRetryTask,
  repository: WagerWriteRepository,
  now: () => number = Date.now,
  assertMutationAllowed?: () => Promise<void>,
): Promise<"completed" | "stale"> {
  try {
    const retry = await readWagerSettlementRetry(task, repository, now);
    let settlement: WagerSettlement;
    if (
      (retry.state === "unclaimed" ||
        (retry.state === "repair" && retry.verify)) &&
      !(await matchesQueuedResult(
        task,
        repository,
        retry.state === "repair" ? retry.repair : undefined,
      ))
    )
      return "stale";
    if (retry.state === "repair") {
      await repairLegacySettlement(
        task,
        retry.repair,
        repository,
        now,
        assertMutationAllowed,
      );
      return "completed";
    }
    if (retry.state === "unclaimed") {
      await ensureWagerAgreementLineageReady(
        repository,
        { inviteId: task.inviteId, matchId: task.matchId },
        now,
        assertMutationAllowed,
      );
      const claimed = await claimSettlement(
        { inviteId: task.inviteId, matchId: task.matchId },
        retry.claim,
        retry.wager,
        repository,
        undefined,
        assertMutationAllowed,
      );
      if (claimed === WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON) {
        return "completed";
      }
      if (typeof claimed === "string") return "stale";
      settlement = claimed;
    } else if (retry.state === "pending") {
      settlement = retry.settlement;
      if (
        settlement.kind === "proposals" &&
        !(await matchesQueuedResult(task, repository, settlement))
      )
        return "stale";
    } else {
      return retry.state;
    }
    const pending =
      retry.state === "pending" && settlement.kind === "agreed"
        ? settlement
        : null;
    await completeSettlement(
      task.inviteId,
      task.matchId,
      settlement,
      repository,
      now,
      undefined,
      assertMutationAllowed,
      retry.state === "unclaimed"
        ? retry.claim.reservationOperationIdsByUid
        : retry.ids,
      pending
        ? async () => {
            if (
              !(await matchesQueuedResult(
                { ...task, resolution: pending },
                repository,
              ))
            )
              throw new StaleQueuedResult();
            await assertMutationAllowed?.();
          }
        : undefined,
    );
    return "completed";
  } catch (error) {
    if (
      error instanceof StaleQueuedResult ||
      error instanceof WagerReservationLineageError
    )
      return "stale";
    throw error;
  }
}

export async function enforceWagerOutcomeRateLimit(
  rateLimiter: RateLimit,
  uid: string,
): Promise<void> {
  return enforceRateLimit(
    rateLimiter,
    `wager-resolve:${uid}`,
    "Too many wager resolution attempts.",
  );
}

function denyUnregisteredRound(): never {
  throw new AuthApiFailure(403, "permission-denied", "permission-denied");
}

function terminalWagerReason({ wager, resolutionMarker }: WagerReadSnapshot) {
  return (!wager && !resolutionMarker) ||
    wager?.settlement?.failureReason ===
      WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON
    ? "no-wager"
    : "already-resolved";
}

async function replayRoomWager(
  key: WagerKey,
  participants: {
    playerUid: string;
    opponentUid: string;
    playerProfileId: string;
    registered: boolean;
  },
  disposition: RoomSettlementDisposition,
  repository: WagerWriteRepository,
  { signal, assertMutationAllowed, now = Date.now }: WagerOutcomeDependencies,
  requireResult: () => void,
): Promise<WagerOutcomeResolveResponse> {
  if (disposition === "review")
    return { ok: false, reason: "manual-review-required" };
  if (participants.registered && disposition === "unconfirmed")
    throw new AuthApiFailure(
      409,
      "failed-precondition",
      "match-result-unavailable",
    );
  const snapshot = await repository.wagers.readWagerSnapshot(key, signal);
  const { wager, resolutionMarker } = snapshot;
  if (wager?.state === "blocked")
    return { ok: false, reason: "manual-review-required" };
  if (hasUncertainWagerMarker(wager, resolutionMarker))
    throw new AuthApiFailure(503, "unavailable", "wager-settlement-uncertain");
  if (!participants.registered && wager?.settlement?.state !== "completed")
    denyUnregisteredRound();
  if (
    !canRepairWagerHolds(wager, resolutionMarker) ||
    (!wager && !resolutionMarker && disposition === "waiting")
  ) {
    if (disposition === "done")
      return { ok: false, reason: "manual-review-required" };
    throw new AuthApiFailure(503, "unavailable", "wager-settlement-pending");
  }
  if (wager || disposition === "waiting") {
    const [ids, operationId] = await Promise.all([
      reservationsForRelease(key, [
        participants.playerUid,
        participants.opponentUid,
      ]),
      createOperationId("wager-settlement", key.inviteId, key.matchId),
    ]);
    if (wager) {
      try {
        await assertWagerReservations(key, wager, ids, {
          reader: repository.wagers,
          operationId,
        });
        if (!participants.registered) {
          requireResult();
          if (
            wager.settlement?.operationId !== operationId ||
            !wager.settlement.releases.every(({ uid }) =>
              Object.hasOwn(ids, uid),
            )
          )
            return { ok: false, reason: "manual-review-required" };
          const repair = await planSettlementRepair(
            key,
            wager,
            repository,
            { operationId, reservationOperationIdsByUid: ids },
            signal,
          );
          if (repair)
            await repairLegacySettlement(
              key,
              repair,
              repository,
              now,
              assertMutationAllowed,
              signal,
            );
        }
      } catch (error) {
        if (error instanceof WagerReservationLineageError)
          return { ok: false, reason: "manual-review-required" };
        throw error;
      }
    }
    if (disposition === "waiting") {
      const holds = Object.entries(ids).flatMap(([uid, { send, accept }]) => [
        { uid, operationId: send },
        { uid, operationId: accept },
      ]);
      if (await repository.wagers.needsReservationRepair(holds, signal))
        throw new AuthApiFailure(
          503,
          "unavailable",
          "wager-settlement-pending",
        );
    }
  }
  return {
    ok: true,
    reason: terminalWagerReason(snapshot),
    mining: await repository.getMiningSnapshot(participants.playerProfileId),
  };
}

export async function resolveWagerOutcome(
  identity: RequestIdentity,
  request: WagerOutcomeResolveRequest,
  repository: WagerWriteRepository,
  dependencies: WagerOutcomeDependencies = {},
): Promise<WagerOutcomeResolveResponse> {
  if (parseInviteMatchIndex(request.inviteId, request.matchId) === null)
    denyUnregisteredRound();
  const participants = await resolveWagerParticipants(
    identity,
    request,
    repository,
  );
  if ("ok" in participants) {
    return participants;
  }
  const pair = await readWagerMatchPair(
    request,
    participants.playerUid,
    participants.opponentUid,
    repository,
    participants.registered,
    dependencies.signal,
  );
  const { playerMatch, opponentMatch } = pair;
  if (!playerMatch || !opponentMatch) {
    return { ok: false, reason: "match-not-found" };
  }
  const requireResult = () => {
    const result = (dependencies.resolveResult || resolveWagerMatchResult)(
      playerMatch,
      opponentMatch,
    );
    if (result === "none")
      throw new AuthApiFailure(
        409,
        "failed-precondition",
        "match-result-unavailable",
      );
    return result;
  };
  if (pair.kind === "room")
    return replayRoomWager(
      request,
      participants,
      pair.disposition,
      repository,
      dependencies,
      requireResult,
    );
  const result = requireResult();
  await dependencies.assertMutationAllowed?.();

  const resolution: WagerSettlementResolution =
    result === "win"
      ? {
          winnerUid: participants.playerUid,
          winnerProfileId: participants.playerProfileId,
          loserUid: participants.opponentUid,
          loserProfileId: participants.opponentProfileId,
        }
      : {
          winnerUid: participants.opponentUid,
          winnerProfileId: participants.opponentProfileId,
          loserUid: participants.playerUid,
          loserProfileId: participants.playerProfileId,
        };

  const [claim, snapshot] = await Promise.all([
    buildWagerClaim(request, resolution, (dependencies.now ?? Date.now)()),
    repository.wagers.readWagerSnapshot(request, dependencies.signal),
  ]);
  const status = await settleVerifiedWager(
    request,
    claim,
    snapshot,
    repository,
    { ...dependencies, registered: participants.registered },
  ).catch((error: unknown) => {
    if (error instanceof WagerReservationLineageError)
      return "manual-review-required" as const;
    throw error;
  });
  if (status === "manual-review-required" || status === "settlement-conflict")
    return { ok: false, reason: "manual-review-required" };
  const mining = await repository.getMiningSnapshot(
    participants.playerProfileId,
  );
  return status ? { ok: true, reason: status, mining } : { ok: true, mining };
}

export async function settleVerifiedWager(
  key: WagerKey,
  claim: ClaimWagerSettlementCommand,
  snapshot: WagerReadSnapshot,
  repository: WagerWriteRepository,
  dependencies: Pick<
    WagerOutcomeDependencies,
    "now" | "signal" | "assertMutationAllowed" | "scheduleRetry"
  > & { registered: boolean },
): Promise<
  | "manual-review-required"
  | "settlement-conflict"
  | "no-wager"
  | "already-resolved"
  | null
> {
  const { wager, resolutionMarker } = snapshot;
  if (wager?.state === "blocked") return "manual-review-required";
  if (hasUncertainWagerMarker(wager, resolutionMarker))
    throw new AuthApiFailure(503, "unavailable", "wager-settlement-uncertain");
  const { inviteId, matchId } = key;
  const { operationId, resolution } = claim;
  const now = dependencies.now || Date.now;
  let settlement = readStoredSettlement(wager);
  if (!dependencies.registered && !settlement) denyUnregisteredRound();
  if (settlement?.state === "pending" && !matchesClaim(settlement, claim))
    return "settlement-conflict";
  if (wager)
    await assertWagerReservations(
      key,
      wager,
      claim.reservationOperationIdsByUid,
      { reader: repository.wagers, operationId },
    );
  const terminal = canRepairWagerHolds(wager, resolutionMarker);
  const repair = terminal
    ? await planSettlementRepair(
        key,
        wager,
        repository,
        claim,
        dependencies.signal,
      )
    : null;
  if (
    dependencies.registered &&
    dependencies.scheduleRetry &&
    (!terminal || (repair && !wager?.settlement))
  ) {
    if (!("winnerProfileId" in resolution))
      throw new Error("wager-settlement-profiles-required");
    await dependencies.scheduleRetry({
      kind: "wager-settlement",
      inviteId,
      matchId,
      operationId,
      resolution,
    });
  }
  if (terminal) {
    if (repair)
      await repairLegacySettlement(
        key,
        repair,
        repository,
        now,
        dependencies.assertMutationAllowed,
        dependencies.signal,
      );
    return terminalWagerReason(snapshot);
  }
  if (!settlement) {
    if (wager?.agreementOperation?.reservationLineageReady === false)
      await ensureWagerAgreementLineageReady(
        repository,
        key,
        now,
        dependencies.assertMutationAllowed,
      );
    const claimed = await claimSettlement(
      key,
      claim,
      wager,
      repository,
      dependencies.signal,
      dependencies.assertMutationAllowed,
    );
    if (claimed === "manual-required") return "manual-review-required";
    if (claimed === WAGER_SETTLEMENT_INSUFFICIENT_MATERIALS_REASON)
      return "no-wager";
    if (typeof claimed === "string") return claimed;
    settlement = claimed;
  }
  const completion = await completeSettlement(
    inviteId,
    matchId,
    settlement,
    repository,
    now,
    dependencies.signal,
    dependencies.assertMutationAllowed,
    claim.reservationOperationIdsByUid,
    dependencies.registered ? undefined : denyUnregisteredRound,
  );
  return completion ? "no-wager" : null;
}
