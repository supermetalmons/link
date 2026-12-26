import {
  createOperationId,
  createWagerReservationOperationId,
  type FrozenOperationState,
} from "./wagerFrozenRecords.ts";
import {
  lineageFingerprint,
  WagerReservationLineageError,
  type WagerRecord,
  type WagerSettlement,
} from "./wagerModel.ts";
import type { WagerReader } from "./wagerStateRepository.ts";
import type { WagerKey } from "./wagerStateCommands.ts";
import { canonicalReceiptJson } from "./canonicalJson.ts";

export type RoundReservations = Readonly<
  Record<string, { accept: string; send: string }>
>;

type StakeHolds = { send: FrozenOperationState; accept: FrozenOperationState };

export async function reservationIdsFor(
  { inviteId, matchId }: WagerKey,
  uid: string,
) {
  const [accept, send] = await Promise.all([
    createWagerReservationOperationId("accept", inviteId, matchId, uid),
    createWagerReservationOperationId("send", inviteId, matchId, uid),
  ]);
  return { accept, send };
}

function requireValid(valid: unknown): asserts valid {
  if (!valid) throw new WagerReservationLineageError();
}

export function confirmedRelease(
  settlement: WagerSettlement | null,
  transferFingerprint: string | null,
) {
  if (transferFingerprint === null)
    return settlement?.state === "completed" ? settlement : null;
  requireValid(
    settlement?.kind === "agreed" &&
      settlement.fingerprint === transferFingerprint,
  );
  return settlement;
}

function sameIds(actual: readonly string[], expected: readonly string[]) {
  return (
    actual.length === expected.length &&
    actual.every((id, i) => id === expected[i])
  );
}

export function matchesPendingRelease(settlement: WagerSettlement | null) {
  if (settlement?.kind !== "agreed" || settlement.state !== "pending")
    return false;
  const { fingerprint, failureReason: _reason, ...claim } = settlement;
  if (JSON.stringify(claim) === fingerprint) return true;
  // A stored record may have been reserialized with a different key order.
  const invalid = (): never => {
    throw new WagerReservationLineageError();
  };
  try {
    return (
      canonicalReceiptJson(JSON.parse(fingerprint), invalid) ===
      canonicalReceiptJson(claim, invalid)
    );
  } catch {
    return false;
  }
}

function actor(ids: RoundReservations, uid: string) {
  requireValid(Object.hasOwn(ids, uid));
  return ids[uid]!;
}

export function assertProposalReservations(
  wager: WagerRecord,
  ids: RoundReservations,
) {
  for (const [uid, proposal] of Object.entries(wager.proposals))
    requireValid(proposal.reservationOperationId === actor(ids, uid).send);
}

export async function assertWagerReservations(
  key: WagerKey,
  wager: WagerRecord,
  ids: RoundReservations,
  source:
    | { holds: (uid: string) => StakeHolds; release: WagerSettlement | null }
    | {
        reader: WagerReader;
        operationId: string;
        verified?: WagerRecord | null;
      },
) {
  assertProposalReservations(wager, ids);
  const { agreed, agreementOperation: operation, settlement } = wager;
  if (settlement?.kind === "proposals") {
    requireValid(!agreed && !operation);
    for (const { uid, reservationOperationIds } of settlement.releases) {
      const { accept, send } = actor(ids, uid);
      // Older proposal settlements omitted sends that had not been published.
      requireValid(
        sameIds(reservationOperationIds, [accept, send]) ||
          (!wager.proposals[uid] && sameIds(reservationOperationIds, [accept])),
      );
    }
    return;
  }
  if (!operation || !agreed) {
    requireValid(!settlement || settlement.state === "completed");
    return;
  }
  const terms = await agreementTerms(key, ids, agreed, operation, settlement);
  if ("holds" in source) {
    const accepter = source.holds(agreed.accepterId);
    return assertStakeFunding(
      terms,
      {
        offer: source.holds(agreed.proposerId).send,
        send: accepter.send,
        accept: accepter.accept,
      },
      source.release,
    );
  }
  if (settlement?.state === "completed") return;
  const { offered, accepted } = terms;
  const { reader, operationId, verified } = source;
  if (
    verified?.state === "agreed" &&
    verified.agreementOperation?.reservationLineageReady &&
    lineageFingerprint(verified) === lineageFingerprint(wager)
  )
    return;
  const funding = await reader.readAgreementFunding(operationId, [
    ...offered.map((id) => ({ uid: agreed.proposerId, operationId: id })),
    ...accepted.map((id) => ({ uid: agreed.accepterId, operationId: id })),
  ]);
  // Another settler can finish between the wager snapshot and the funding read.
  const claim =
    !settlement && funding.transferFingerprint !== null
      ? ((await reader.readWager(key))?.settlement ?? null)
      : settlement;
  const paid = confirmedRelease(claim, funding.transferFingerprint);
  if (paid) requireValid(paid.operationId === operationId);
  const { operations } = funding;
  await assertStakeFunding(
    terms,
    {
      offer: operations.get(terms.proposer.send),
      send: operations.get(terms.accepter.send),
      accept: operations.get(terms.accepter.accept),
    },
    paid,
  );
  if (!paid) assertFundingAdjustments(terms, operations);
}

async function agreementTerms(
  key: WagerKey,
  ids: RoundReservations,
  agreed: NonNullable<WagerRecord["agreed"]>,
  operation: NonNullable<WagerRecord["agreementOperation"]>,
  settlement: WagerSettlement | null,
) {
  const proposer = actor(ids, agreed.proposerId);
  const accepter = actor(ids, agreed.accepterId);
  const [adjustment, selfAdjustment, acceptOperation] = await Promise.all([
    createOperationId(operation.id, "proposer-adjustment"),
    createOperationId(operation.id, "self-adjustment"),
    createOperationId("accept", key.inviteId, key.matchId, agreed.accepterId),
  ]);
  const explicit = operation.id === acceptOperation;
  const offered = operation.proposerReservationOperationIds;
  const accepted = operation.accepterReservationOperationIds;
  requireValid(sameIds(offered, [adjustment, proposer.send]));
  requireValid(
    explicit
      ? sameIds(accepted, [accepter.accept]) ||
          sameIds(accepted, [accepter.accept, accepter.send])
      : sameIds(accepted, [selfAdjustment, accepter.send]),
  );
  const [entry] = operation.reservationAdjustments;
  requireValid(operation.reservationAdjustments.length <= 1);
  if (entry) requireValid(entry.material === agreed.material);
  const self = entry?.kind === "send-self-adjustment";
  if (self)
    requireValid(
      !explicit &&
        entry.uid === agreed.accepterId &&
        entry.operationId === selfAdjustment,
    );
  else if (entry)
    requireValid(
      entry.uid === agreed.proposerId &&
        entry.operationId === adjustment &&
        entry.kind ===
          (explicit
            ? "accept-proposer-adjustment"
            : "send-proposer-adjustment"),
    );
  requireValid(
    agreed.count ===
      operation.proposerReservedCount + (entry && !self ? entry.delta : 0),
  );
  if (settlement) {
    requireValid(settlement.kind === "agreed");
    requireValid(
      settlement.material === agreed.material &&
        settlement.count === agreed.count,
    );
    for (const { uid, reservationOperationIds } of settlement.releases) {
      requireValid(uid === agreed.proposerId || uid === agreed.accepterId);
      requireValid(
        sameIds(
          reservationOperationIds,
          uid === agreed.proposerId ? offered : accepted,
        ),
      );
    }
  }
  const sendId = (uid: string, count: number) =>
    createOperationId(
      "send",
      key.inviteId,
      key.matchId,
      uid,
      agreed.material,
      String(count),
    );
  const reserved = agreed.count - (self ? entry.delta : 0);
  return {
    agreed,
    operation,
    proposer,
    accepter,
    offered,
    accepted,
    explicit,
    entry,
    reserved,
    adjustment,
    selfAdjustment,
    sendId,
  };
}

async function assertStakeFunding(
  terms: Awaited<ReturnType<typeof agreementTerms>>,
  holds: {
    offer: FrozenOperationState | undefined;
    send: FrozenOperationState | undefined;
    accept: FrozenOperationState | undefined;
  },
  releasing: WagerSettlement | null = null,
) {
  const { agreed, operation, accepted, explicit, reserved, sendId } = terms;
  const active = (state: FrozenOperationState | undefined) => {
    if (releasing && state?.status === "consumed") return null;
    if (releasing?.state === "completed" && state?.status === "absent")
      return null;
    requireValid(state?.status === "active");
    return state.operation;
  };
  const offer = active(holds.offer);
  if (offer)
    requireValid(
      offer.kind === "send-reserve" &&
        offer.material === agreed.material &&
        offer.count === operation.proposerReservedCount &&
        operation.proposerOperationId ===
          (await sendId(agreed.proposerId, offer.requestedCount)),
    );
  if (explicit) {
    const acceptance = active(holds.accept);
    if (!acceptance) return;
    requireValid(
      acceptance.kind === "accept-reserve" &&
        acceptance.material === agreed.material &&
        acceptance.requestedCount === operation.proposerReservedCount &&
        acceptance.count === agreed.count,
    );
    if (acceptance.ownMaterial === null) requireValid(accepted.length === 1);
    else {
      const own = active(holds.send);
      requireValid(
        accepted.length === 2 &&
          own?.kind === "send-reserve" &&
          own.material === acceptance.ownMaterial &&
          own.count === acceptance.ownCount,
      );
    }
  } else {
    const sent = active(holds.send);
    if (!sent) {
      if (
        releasing?.state === "pending" &&
        operation.id !== (await sendId(agreed.accepterId, reserved))
      )
        requireValid(matchesPendingRelease(releasing));
      return;
    }
    requireValid(
      sent.kind === "send-reserve" &&
        sent.material === agreed.material &&
        sent.count === reserved &&
        operation.id === (await sendId(agreed.accepterId, sent.requestedCount)),
    );
  }
}

function assertFundingAdjustments(
  terms: Awaited<ReturnType<typeof agreementTerms>>,
  operations: ReadonlyMap<string, FrozenOperationState>,
) {
  const { agreed, operation, explicit, adjustment, selfAdjustment, entry } =
    terms;
  for (const id of explicit ? [adjustment] : [adjustment, selfAdjustment]) {
    const state = operations.get(id);
    if (entry?.operationId !== id) requireValid(state?.status === "absent");
    else if (operation.reservationLineageReady || state?.status !== "absent") {
      requireValid(
        state?.status === "active" &&
          state.operation.kind === entry.kind &&
          state.operation.deltas[agreed.material] === entry.delta,
      );
    }
  }
}
