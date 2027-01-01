import {
  assertWagerReservations,
  confirmedRelease,
  reservationIdsFor,
} from "./wagerReservationLineage.ts";
import {
  computeAcceptedReservation,
  computeAvailableCount,
  type MiningMaterialName,
  type MiningMaterials,
} from "@mons/shared/mining";
import {
  createOperationId,
  operationFingerprint,
  type FrozenOperationState,
  type ParsedFrozenOperation,
} from "./wagerFrozenRecords.ts";
import {
  WagerReservationLineageError,
  canRepairWagerHolds,
  createEmptyWager,
  hasUncertainWagerMarker,
  parseWagerRecord,
  readWagerProposal,
  readWagerRemovalReceipt,
  wagerReferencesReservationOperation,
  type WagerRecord,
  type WagerSettlement,
} from "./wagerModel.ts";
import {
  InvalidReservation,
  ReservationDeficit,
  applyExactFrozenDeltas,
  assertFrozenStake,
  invertFrozenDeltas,
  reservationReview,
} from "./wagerReservationOperations.ts";
import {
  acceptProposalDecision,
  completeSettlementDecision,
  removeProposalDecision,
  sendProposalDecision,
  type WagerKey,
} from "./wagerStateCommands.ts";

type RoundCommand = {
  playerUid: string;
  opponentUid: string;
  operationId: string;
  now: number;
};
export type ProposalInput =
  | { kind: "send"; material: MiningMaterialName; count: number }
  | { kind: "accept"; maxCount?: number };

export type StakeCommand = RoundCommand &
  ProposalInput & {
    loginUid: string;
    playerProfileId: string;
    opponentProfileId: string;
  };

export type ProposalCommand =
  | StakeCommand
  | (RoundCommand & { kind: "remove" | "cleanup" | "repair" })
  | (RoundCommand & {
      kind: "settle";
      settlement: WagerSettlement;
      insufficientMaterials: boolean;
    });

export type ProposalResult = WagerRecord | null | "insufficient-materials";

export async function proposalIds(key: WagerKey, command: ProposalCommand) {
  const { playerUid, opponentUid, operationId } = command;
  const ids = async (uid: string, adjustmentKind: string) => {
    const [{ send, accept }, proposedAdjustment] = await Promise.all([
      reservationIdsFor(key, uid),
      "loginUid" in command
        ? createOperationId(operationId, adjustmentKind)
        : null,
    ]);
    const adjustment =
      command.kind === "settle"
        ? (command.settlement.releases
            .find((entry) => entry.uid === uid)
            ?.reservationOperationIds.find(
              (id) => id !== accept && id !== send,
            ) ?? null)
        : proposedAdjustment;
    return { uid, send, accept, adjustment };
  };
  return Promise.all([
    ids(playerUid, "self-adjustment"),
    ids(opponentUid, "proposer-adjustment"),
  ]);
}

export type ReservationIds = Awaited<ReturnType<typeof proposalIds>>[number];

export type StakeAccount = {
  ids: ReservationIds;
  frozen: MiningMaterials;
  availableTotal: MiningMaterials;
  send: FrozenOperationState;
  accept: FrozenOperationState;
  adjustment: FrozenOperationState;
};

export type ReservationChange = {
  uid: string;
  frozen: MiningMaterials;
  operations: Map<string, FrozenOperationState>;
};

function outstandingStake(
  wager: WagerRecord | null,
  { ids, send, accept }: StakeAccount,
) {
  if (!wager) return null;
  const { agreed, agreementOperation } = wager;
  if (agreed && agreementOperation) {
    // Older payouts could commit before the hold backing either side was released.
    const backing = agreementOperation.accepterReservationOperationIds.includes(
      ids.accept,
    )
      ? accept
      : send;
    return backing.status === "active" ? agreed : null;
  }
  return !wager.settlement &&
    wager.proposals[ids.uid] &&
    send.status === "active" &&
    send.operation.kind === "send-reserve"
    ? send.operation
    : null;
}

function prepareAccount(
  account: StakeAccount,
  current: WagerRecord | null,
  terminal: boolean,
  settlement?: WagerSettlement,
) {
  const { ids, send, accept } = account;
  const proposal = readWagerProposal(current, ids.uid);
  const change: ReservationChange = {
    uid: ids.uid,
    frozen: account.frozen,
    operations: new Map(),
  };
  function release(id: string, operation: ParsedFrozenOperation) {
    change.frozen = applyExactFrozenDeltas(
      change.frozen,
      invertFrozenDeltas(operation),
    );
    change.operations.set(id, {
      status: terminal ? "consumed" : "absent",
    });
  }
  const offer = send.status === "active" ? send.operation : null;
  if (
    (offer && offer.kind !== "send-reserve") ||
    (accept.status === "active" && accept.operation.kind !== "accept-reserve")
  )
    throw new InvalidReservation();

  function unwind(id: string, state: FrozenOperationState, fence: boolean) {
    if (state.status === "malformed") throw new InvalidReservation();
    if (
      !settlement &&
      wagerReferencesReservationOperation(current, ids.uid, id)
    )
      return;
    if (state.status === "active") release(id, state.operation);
    else if (fence && state.status === "absent")
      change.operations.set(id, { status: "consumed" });
  }
  // Undo a material swap and any stake adjustment before releasing the original offer.
  unwind(ids.accept, accept, settlement?.kind === "proposals");
  if (settlement && ids.adjustment)
    unwind(ids.adjustment, account.adjustment, true);
  unwind(ids.send, send, terminal);
  const stake = !settlement && outstandingStake(current, account);
  if (stake) assertFrozenStake(change.frozen, stake);

  function hold(id: string, operation: ParsedFrozenOperation) {
    change.frozen = applyExactFrozenDeltas(change.frozen, operation.deltas);
    change.operations.set(id, { status: "active", operation });
  }
  return { account, ids, change, proposal, hold, release };
}

type PreparedAccount = ReturnType<typeof prepareAccount>;

async function validProposal(
  key: WagerKey,
  { account, ids, proposal }: PreparedAccount,
) {
  if (!proposal) return true;
  const send = account.send;
  return (
    send.status === "active" &&
    send.operation.kind === "send-reserve" &&
    proposal.reservationOperationId === ids.send &&
    proposal.material === send.operation.material &&
    proposal.count === send.operation.count &&
    proposal.operationId ===
      (await createOperationId(
        "send",
        key.inviteId,
        key.matchId,
        ids.uid,
        proposal.material,
        String(send.operation.requestedCount),
      ))
  );
}

type ProposalPlan = {
  wager: WagerRecord | null;
  resolutionMarker: boolean | null;
  changes: ReservationChange[];
  result: ProposalResult;
};

export function canApplyProposal(
  command: ProposalCommand,
  wager: WagerRecord | null,
  marker: boolean | null,
) {
  if (wager?.state === "blocked") return false;
  if (hasUncertainWagerMarker(wager, marker))
    throw new WagerReservationLineageError();
  if (command.kind === "settle")
    return (
      wager?.state === "settling" &&
      wager.settlement.operationId === command.operationId &&
      wager.settlement.fingerprint === command.settlement.fingerprint
    );
  if (command.kind === "repair") return canRepairWagerHolds(wager, marker);
  if (command.kind === "cleanup") return true;
  if (
    command.kind === "remove" &&
    readWagerRemovalReceipt(wager, command.operationId)
  )
    return true;
  return marker !== true && (!wager || wager.state === "proposed");
}

export async function planProposal(
  key: WagerKey,
  command: ProposalCommand,
  current: WagerRecord | null,
  accounts: readonly [StakeAccount, StakeAccount],
  resolutionMarker: boolean | null,
  transferFingerprint: string | null,
): Promise<ProposalPlan> {
  const release = confirmedRelease(
    current?.settlement ?? null,
    transferFingerprint,
  );
  if (
    command.kind === "settle" &&
    command.settlement.kind === "agreed" &&
    !release
  )
    throw new WagerReservationLineageError();
  if (current)
    await assertWagerReservations(
      key,
      current,
      {
        [accounts[0].ids.uid]: accounts[0].ids,
        [accounts[1].ids.uid]: accounts[1].ids,
      },
      {
        release,
        holds: (uid) =>
          accounts[0].ids.uid === uid ? accounts[0] : accounts[1],
      },
    );
  const terminal =
    command.kind === "repair" ||
    (current !== null && current.state !== "proposed") ||
    resolutionMarker === true;
  const { playerUid, opponentUid, operationId, now } = command;
  const settlement = command.kind === "settle" ? command.settlement : undefined;
  let player: PreparedAccount;
  let opponent: PreparedAccount;
  try {
    player = prepareAccount(accounts[0], current, terminal, settlement);
    opponent = prepareAccount(accounts[1], current, terminal, settlement);
  } catch (error) {
    const invalidCleanup =
      error instanceof InvalidReservation &&
      (command.kind === "settle" || command.kind === "repair");
    if (!(error instanceof ReservationDeficit) && !invalidCleanup) throw error;
    const wager = parseWagerRecord({
      ...(current ?? createEmptyWager()),
      state: "blocked",
      blocked: await reservationReview(
        operationId,
        now,
        [current, accounts],
        current?.resolved,
      ),
    });
    return { wager, result: wager, resolutionMarker, changes: [] };
  }
  const finish = (
    wager: WagerRecord | null = current,
    result: ProposalResult = wager,
  ): ProposalPlan => ({
    wager,
    resolutionMarker: command.kind === "settle" ? true : resolutionMarker,
    result,
    changes: [player.change, opponent.change].filter(
      (change) => change.operations.size > 0,
    ),
  });
  if (command.kind === "settle") {
    const decision = completeSettlementDecision(current, {
      settlement: command.settlement,
      insufficientMaterials: command.insufficientMaterials,
      completedAtMs: now,
    });
    if ("commit" in decision) throw new WagerReservationLineageError();
    return finish(decision.value);
  }
  const own = player.proposal;
  const other = opponent.proposal;
  if (
    current?.state === "proposed" &&
    own?.operationId === operationId &&
    !(await validProposal(key, player))
  )
    throw new WagerReservationLineageError();
  if (command.kind === "remove") {
    const decision = removeProposalDecision(current, {
      proposalUid: playerUid,
      expectedReservationOperationId: player.ids.send,
      operationId,
    });
    if ("commit" in decision) {
      if (decision.decision === "proposal-invalid")
        throw new Error("wager-removal-operation-invalid");
      return finish();
    }
    const { send } = player.account;
    if (!own || !(await validProposal(key, player)) || send.status !== "active")
      throw new Error("wager-removal-operation-invalid");
    player.release(player.ids.send, send.operation);
    return finish(decision.value);
  }
  if (command.kind !== "send" && command.kind !== "accept") return finish();
  if (command.kind === "send" && (own || current?.proposedBy[playerUid]))
    return finish();
  if (!player.ids.adjustment || !opponent.ids.adjustment)
    throw new WagerReservationLineageError();
  const material = command.kind === "send" ? command.material : other?.material;
  if (!material) return finish();
  const agreeing = other?.material === material;
  if (
    agreeing &&
    (!(await validProposal(key, opponent)) ||
      !(await validProposal(key, player)))
  )
    return finish();
  const { frozen } = player.change;
  const { availableTotal } = player.account;
  const insufficient = () => finish(current, "insufficient-materials");
  const opponentCovered =
    !agreeing ||
    opponent.change.frozen[material] <=
      opponent.account.availableTotal[material];
  let next: WagerRecord;
  if (command.kind === "send") {
    if (player.account.send.status === "consumed") return finish();
    const count = Math.min(
      command.count,
      computeAvailableCount(availableTotal, frozen, material),
    );
    if (!count) return insufficient();
    if (!opponentCovered) return finish();
    const decision = sendProposalDecision(current, {
      playerUid,
      opponentUid,
      operationId,
      now,
      material,
      reservedCount: count,
      reservationOperationId: player.ids.send,
      selfAdjustmentOperationId: player.ids.adjustment,
      opponentAdjustmentOperationId: opponent.ids.adjustment,
      opponentProposal: agreeing ? other : null,
    });
    if ("commit" in decision) return finish();
    next = decision.value!;
    player.hold(player.ids.send, {
      kind: "send-reserve",
      material,
      count,
      requestedCount: command.count,
      appliedAtMs: now,
      deltas: { [material]: count },
      fingerprint: operationFingerprint(
        "send-reserve",
        material,
        command.count,
      ),
    });
  } else {
    if (!other || player.account.accept.status === "consumed") return finish();
    const reservation = computeAcceptedReservation(
      frozen,
      material,
      Math.min(other.count, command.maxCount ?? other.count),
      own,
      availableTotal,
    );
    if (!reservation.materials || !reservation.appliedDelta)
      return insufficient();
    if (!opponentCovered) return finish();
    const ownMaterial = own?.material ?? null;
    const ownCount = own?.count ?? 0;
    const decision = acceptProposalDecision(current, {
      playerUid,
      opponentUid,
      operationId,
      now,
      material,
      proposedCount: other.count,
      opponentProposalOperationId: other.operationId,
      opponentReservationOperationId: opponent.ids.send,
      hasOwnProposal: Boolean(own),
      ownMaterial: ownMaterial ?? "",
      ownCount,
      ownProposalOperationId: own?.operationId ?? "",
      ownReservationOperationId: own ? player.ids.send : "",
      acceptedCount: reservation.acceptedCount,
      proposerAdjustmentOperationId: opponent.ids.adjustment,
      reservationOperationId: player.ids.accept,
    });
    if ("commit" in decision) return finish();
    next = decision.value!;
    // A legacy sender can reserve before checking for a closed agreement.
    if (!own && player.account.send.status !== "consumed")
      player.change.operations.set(player.ids.send, { status: "consumed" });
    player.hold(player.ids.accept, {
      kind: "accept-reserve",
      material,
      count: reservation.acceptedCount,
      requestedCount: other.count,
      ownMaterial,
      ownCount,
      appliedAtMs: now,
      deltas: reservation.appliedDelta,
      fingerprint: operationFingerprint(
        "accept-reserve",
        material + ":" + (ownMaterial ?? ""),
        other.count,
        ownMaterial ? { [ownMaterial]: ownCount } : {},
      ),
    });
  }
  const agreement = next.agreementOperation;
  if (agreement) {
    for (const adjustment of agreement.reservationAdjustments) {
      const target = adjustment.uid === playerUid ? player : opponent;
      if (
        target.account.adjustment.status !== "absent" ||
        adjustment.operationId !== target.ids.adjustment
      )
        throw new WagerReservationLineageError();
      const deltas = { [adjustment.material]: adjustment.delta };
      target.hold(adjustment.operationId, {
        kind: adjustment.kind,
        appliedAtMs: now,
        deltas,
        fingerprint: operationFingerprint(adjustment.kind, "", 0, deltas),
      });
    }
    next = parseWagerRecord({
      ...next,
      agreementOperation: { ...agreement, reservationLineageReady: true },
    });
  }
  return finish(next);
}
