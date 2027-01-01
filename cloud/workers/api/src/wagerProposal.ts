import {
  readInviteDocument,
  inviteTrimmedParticipants,
  type InviteDocument,
} from "@mons/shared/invite-records";
import type { WagerKey } from "./wagerStateRepository.ts";
import {
  type WagerProposalAcceptRequest,
  type WagerProposalAcceptResponse,
  type WagerProposalRemovalRequest,
  type WagerProposalRemovalResponse,
  type WagerProposalSendRequest,
  type WagerProposalSendResponse,
} from "@mons/shared/wagers";
import {
  WagerReservationLineageError,
  hasUncertainWagerMarker,
  readWagerProposal,
  readWagerRemovalReceipt,
  wagerReferencesReservationOperation,
  type WagerRecord,
} from "./wagerModel.ts";
import { AuthApiFailure } from "./authErrors.ts";
import type { RequestIdentity } from "./requestIdentity.ts";
import { isSafeRecordKey } from "./recordKeys.ts";
import type { GameSessionMutationLockStore } from "./gameplayCoordinationD1.ts";
import type {
  GameplayRepository,
  WagerWriteRepository,
} from "./gameplayRepository.ts";
import { withGameSessionMutationLease } from "./gameSessionMutationRunner.ts";
import {
  canPublishStake,
  WAGER_CRITICAL_PHASE_TIMEOUT_MS,
} from "./wagerPublication.ts";
import { resolveInviteActor } from "./inviteAccess.ts";
import { isRegisteredMatch } from "./inviteMatchPolicy.ts";
import { ensureWagerAgreementLineageReady } from "./wagerAgreementLineage.ts";
import { observeProposalWrite } from "./wagerProposalWrite.ts";
import type { ProposalInput } from "./wagerProposalPlan.ts";
import {
  getLoginProfileId,
  requireProfileOwnershipSnapshot,
  type ProfileOwnershipSnapshot,
} from "./profileOwnership.ts";
import {
  consumeWagerReservationOperation,
  createOperationId,
  createWagerReservationOperationId,
  type WagerMutationContext,
} from "./wagerReservationOperations.ts";

export type WagerProposalAction = "cancel" | "decline";

export type WagerProposalDependencies = {
  assertMutationAllowed?: () => Promise<void>;
  createCriticalPhaseSignal?: () => AbortSignal;
  mutationLocks: GameSessionMutationLockStore;
  now?: () => number;
  onPlayerResolved?: (playerUid: string) => void;
  wait?: (milliseconds: number) => Promise<void>;
};

type WagerParticipantReader = Pick<
  GameplayRepository,
  "readInviteMetadata" | "readProfileOwnershipSnapshot"
>;

type WagerParticipants = {
  opponentProfileId: string;
  opponentUid: string;
  ownership: ProfileOwnershipSnapshot;
  playerProfileId: string;
  playerUid: string;
};

type WagerParticipantUids = Pick<
  WagerParticipants,
  "opponentUid" | "playerUid"
> & {
  ownership: ProfileOwnershipSnapshot | null;
};

type WagerParticipantFailure = {
  ok: false;
  reason: "invite-not-found" | "missing-opponent" | "profile-not-found";
};

function validOperationId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

async function readWagerParticipants(
  identity: RequestIdentity,
  inviteId: string,
  repository: WagerParticipantReader,
): Promise<
  | {
      invite: InviteDocument;
      participants: WagerParticipantUids | WagerParticipants;
    }
  | WagerParticipantFailure
> {
  const invite = readInviteDocument(
    await repository.readInviteMetadata(inviteId),
  );
  if (!invite) {
    return { ok: false, reason: "invite-not-found" };
  }
  const { hostId, guestId } = inviteTrimmedParticipants(invite);
  if (!hostId || !guestId) {
    return { ok: false, reason: "missing-opponent" };
  }
  if (!isSafeRecordKey(hostId) || !isSafeRecordKey(guestId)) {
    throw new Error("invalid-wager-participant");
  }
  const actor = await resolveInviteActor(identity, hostId, guestId, repository);
  const { ownership } = actor;
  const isHost = actor.role === "host";
  const participants = {
    playerUid: isHost ? hostId : guestId,
    opponentUid: isHost ? guestId : hostId,
    ownership,
  };
  if (ownership === null) return { invite, participants };
  const hostProfileId = getLoginProfileId(ownership, hostId);
  const guestProfileId = getLoginProfileId(ownership, guestId);
  if (actor.role === "watch") {
    if (!hostProfileId || !guestProfileId) {
      return { ok: false, reason: "profile-not-found" };
    }
    throw new AuthApiFailure(403, "permission-denied", "permission-denied");
  }
  if (!hostProfileId || !guestProfileId) return { invite, participants };
  return {
    invite,
    participants: {
      ...participants,
      ownership,
      playerProfileId: isHost ? hostProfileId : guestProfileId,
      opponentProfileId: isHost ? guestProfileId : hostProfileId,
    },
  };
}

export async function resolveWagerParticipantUids(
  identity: RequestIdentity,
  inviteId: string,
  repository: WagerParticipantReader,
): Promise<WagerParticipantUids | WagerParticipants | WagerParticipantFailure> {
  const result = await readWagerParticipants(identity, inviteId, repository);
  return "ok" in result ? result : result.participants;
}

export async function resolveWagerParticipantProfiles(
  participants: WagerParticipantUids | WagerParticipants,
  repository: Pick<GameplayRepository, "readProfileOwnershipSnapshot">,
): Promise<WagerParticipants | WagerParticipantFailure> {
  if ("playerProfileId" in participants) {
    return participants;
  }
  const ownership =
    participants.ownership ||
    (await requireProfileOwnershipSnapshot(repository, {
      loginUids: [participants.playerUid, participants.opponentUid],
      profileIds: [],
    }));
  const playerProfileId = getLoginProfileId(ownership, participants.playerUid);
  const opponentProfileId = getLoginProfileId(
    ownership,
    participants.opponentUid,
  );
  if (!playerProfileId || !opponentProfileId) {
    return { ok: false, reason: "profile-not-found" };
  }
  return { ...participants, ownership, playerProfileId, opponentProfileId };
}

async function resolveWagerParticipants(
  identity: RequestIdentity,
  { inviteId, matchId }: WagerKey,
  repository: WagerParticipantReader,
): Promise<
  (WagerParticipants & { registered: boolean }) | WagerParticipantFailure
> {
  const result = await readWagerParticipants(identity, inviteId, repository);
  if ("ok" in result) return result;
  const profiles = await resolveWagerParticipantProfiles(
    result.participants,
    repository,
  );
  if ("ok" in profiles) return profiles;
  return {
    ...profiles,
    registered: isRegisteredMatch(result.invite, inviteId, matchId),
  };
}

async function runWagerMutationWithLease<T>(
  identity: RequestIdentity,
  request: { inviteId: string; matchId: string },
  kind: string,
  dependencies: WagerProposalDependencies,
  work: (mutation: WagerMutationContext) => Promise<T>,
): Promise<T | { ok: false; reason: "manual-review-required" }> {
  const operationId = await createOperationId(
    "wager-mutation",
    kind,
    request.inviteId,
    request.matchId,
    identity.uid,
  );
  const wait =
    dependencies.wait ||
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await withGameSessionMutationLease(
        request.inviteId,
        operationId,
        dependencies.mutationLocks,
        (refreshLease) => {
          const guardedRefreshLease = async () => {
            await dependencies.assertMutationAllowed?.();
            await refreshLease();
          };
          return work({
            createCriticalPhaseSignal:
              dependencies.createCriticalPhaseSignal ||
              (() => AbortSignal.timeout(WAGER_CRITICAL_PHASE_TIMEOUT_MS)),
            refreshLease: guardedRefreshLease,
          });
        },
        dependencies.now === undefined ? {} : { now: dependencies.now },
      );
    } catch (error) {
      if (error instanceof WagerReservationLineageError)
        return { ok: false, reason: "manual-review-required" };
      if (
        attempt === 2 ||
        !(error instanceof AuthApiFailure) ||
        error.message !== "invite-busy"
      ) {
        throw error;
      }
      await wait(25 * 2 ** attempt);
    }
  }
  throw new Error("wager-mutation-unavailable");
}

async function placeProposal(
  identity: RequestIdentity,
  key: WagerKey,
  input: ProposalInput,
  repository: WagerWriteRepository,
  dependencies: WagerProposalDependencies,
): Promise<WagerProposalSendResponse | WagerProposalAcceptResponse> {
  const authorization = await resolveWagerParticipantUids(
    identity,
    key.inviteId,
    repository,
  );
  if ("ok" in authorization) return authorization;
  return runWagerMutationWithLease(
    identity,
    key,
    input.kind,
    dependencies,
    async (mutation) => {
      const participants = await resolveWagerParticipants(
        identity,
        key,
        repository,
      );
      if ("ok" in participants) return participants;
      const { playerUid, opponentUid, playerProfileId, opponentProfileId } =
        participants;
      dependencies.onPlayerResolved?.(playerUid);
      const now = dependencies.now || Date.now;
      const [operationId, snapshot] = await Promise.all([
        createOperationId(
          input.kind,
          key.inviteId,
          key.matchId,
          playerUid,
          ...(input.kind === "send"
            ? [input.material, String(input.count)]
            : []),
        ),
        repository.wagers.readWagerSnapshot(key),
      ]);
      const { wager, resolutionMarker } = snapshot;
      if (
        wager?.state === "blocked" ||
        hasUncertainWagerMarker(wager, resolutionMarker)
      )
        return { ok: false, reason: "manual-review-required" };
      function observed(value: WagerRecord | null) {
        const agreement = value?.agreementOperation;
        if (
          value?.agreed &&
          (agreement?.id === operationId ||
            (input.kind === "send" &&
              agreement?.proposerOperationId === operationId))
        ) {
          return {
            ok: true as const,
            count: value.agreed.count,
            ...(input.kind === "send" && { agreed: value.agreed }),
          };
        }
        const proposal = readWagerProposal(value, playerUid);
        if (
          input.kind === "send" &&
          value?.state === "proposed" &&
          proposal?.operationId === operationId
        )
          return { ok: true as const, count: proposal.count };
        return null;
      }
      const sameProfile = playerProfileId === opponentProfileId;
      const reconcileReplay = async () => {
        await mutation.refreshLease();
        const checked = await repository.wagerWriter.applyProposal(
          key,
          {
            kind: "cleanup",
            playerUid,
            opponentUid,
            operationId,
            now: now(),
          },
          mutation.createCriticalPhaseSignal(),
        );
        if (checked === "insufficient-materials") return null;
        if (checked?.state === "blocked")
          throw new WagerReservationLineageError();
        if (sameProfile && input.kind === "send") return null;
        const receipt = observed(checked);
        if (
          receipt &&
          checked?.state === "agreed" &&
          !checked.agreementOperation?.reservationLineageReady
        )
          await ensureWagerAgreementLineageReady(
            repository,
            key,
            now,
            dependencies.assertMutationAllowed,
          );
        return receipt;
      };
      const replay = observed(wager);
      if (!participants.registered && !replay)
        return { ok: false, reason: "proposal-unavailable" };
      const missing =
        input.kind === "accept" && !readWagerProposal(wager, opponentUid);
      const closed =
        resolutionMarker === true || (wager && wager.state !== "proposed");
      if (sameProfile || missing || closed || replay) {
        const receipt = await reconcileReplay();
        if (receipt) return receipt;
        return {
          ok: false,
          reason:
            sameProfile || input.kind === "send"
              ? "proposal-unavailable"
              : "proposal-missing",
        };
      }
      const pair = await repository.readMatchPair({
        ...key,
        playerId: playerUid,
        opponentId: opponentUid,
      });
      if (!canPublishStake(pair, key, participants))
        return { ok: false, reason: "proposal-unavailable" };
      await mutation.refreshLease();
      let result;
      try {
        result = await repository.publishWagerStake(
          {
            key,
            epoch: pair.epoch,
            command: {
              ...input,
              playerUid,
              opponentUid,
              playerProfileId,
              opponentProfileId,
              loginUid: identity.uid,
              operationId,
              now: now(),
            },
          },
          mutation.createCriticalPhaseSignal(),
        );
      } catch (error) {
        if (error instanceof WagerReservationLineageError) throw error;
        const receipt = await reconcileReplay();
        if (!receipt) throw error;
        return receipt;
      }
      if (result === "insufficient-materials")
        return { ok: false, reason: result };
      if (result?.state === "blocked")
        return { ok: false, reason: "manual-review-required" };
      return observed(result) ?? { ok: false, reason: "proposal-unavailable" };
    },
  );
}

export async function sendWagerProposal(
  identity: RequestIdentity,
  { inviteId, matchId, material, count }: WagerProposalSendRequest,
  repository: WagerWriteRepository,
  dependencies: WagerProposalDependencies,
): Promise<WagerProposalSendResponse> {
  const result = await placeProposal(
    identity,
    { inviteId, matchId },
    { kind: "send", material, count },
    repository,
    dependencies,
  );
  if (result.ok) return result;
  return {
    ok: false,
    reason:
      result.reason === "proposal-missing"
        ? "proposal-unavailable"
        : result.reason,
  };
}

export async function acceptWagerProposal(
  identity: RequestIdentity,
  { inviteId, matchId, maxCount }: WagerProposalAcceptRequest,
  repository: WagerWriteRepository,
  dependencies: WagerProposalDependencies,
): Promise<WagerProposalAcceptResponse> {
  const result = await placeProposal(
    identity,
    { inviteId, matchId },
    { kind: "accept", ...(maxCount !== undefined && { maxCount }) },
    repository,
    dependencies,
  );
  // Another tab may have accepted a larger amount first.
  if (result.ok && maxCount !== undefined && result.count > maxCount)
    return { ok: false, reason: "proposal-unavailable" };
  return result;
}

export async function removeWagerProposal(
  identity: RequestIdentity,
  request: WagerProposalRemovalRequest,
  action: WagerProposalAction,
  repository: WagerWriteRepository,
  dependencies: WagerProposalDependencies,
): Promise<WagerProposalRemovalResponse> {
  const authorization = await resolveWagerParticipantUids(
    identity,
    request.inviteId,
    repository,
  );
  if ("ok" in authorization) return authorization;
  return runWagerMutationWithLease(
    identity,
    request,
    action,
    dependencies,
    (mutation) =>
      removeWagerProposalUnlocked(
        identity,
        request,
        action,
        repository,
        dependencies,
        mutation,
      ),
  );
}

async function removeWagerProposalUnlocked(
  identity: RequestIdentity,
  request: WagerProposalRemovalRequest,
  action: WagerProposalAction,
  repository: WagerWriteRepository,
  dependencies: WagerProposalDependencies,
  mutation: WagerMutationContext,
): Promise<WagerProposalRemovalResponse> {
  const participants = await resolveWagerParticipantUids(
    identity,
    request.inviteId,
    repository,
  );
  if ("ok" in participants) {
    return participants;
  }
  dependencies.onPlayerResolved?.(participants.playerUid);
  const proposalUid =
    action === "cancel" ? participants.playerUid : participants.opponentUid;
  const opponentUid =
    action === "cancel" ? participants.opponentUid : participants.playerUid;
  const [operationId, expectedReservation] = await Promise.all([
    createOperationId(action, request.inviteId, request.matchId, proposalUid),
    createWagerReservationOperationId(
      "send",
      request.inviteId,
      request.matchId,
      proposalUid,
    ),
  ]);
  const apply = async (kind: "remove" | "cleanup") => {
    const result = await repository.wagerWriter.applyProposal(
      request,
      {
        kind,
        playerUid: proposalUid,
        opponentUid,
        operationId,
        now: (dependencies.now ?? Date.now)(),
      },
      mutation.createCriticalPhaseSignal(),
    );
    if (result === "insufficient-materials")
      throw new Error("wager-removal-unavailable");
    if (result?.state === "blocked") throw new WagerReservationLineageError();
    return result;
  };
  const observation = await observeProposalWrite({
    refreshLease: mutation.refreshLease,
    command: () => apply("remove"),
    readback: () => repository.wagers.readWager(request),
  });
  if (observation.wager?.state === "blocked")
    return { ok: false, reason: "manual-review-required" };
  const receipt = readWagerRemovalReceipt(observation.wager, operationId);
  if (!receipt) {
    if (observation.source === "readback")
      throw new Error("wager-removal-unavailable");
    return { ok: false, reason: "proposal-missing" };
  }
  if (
    receipt.reservationOperationId !== expectedReservation ||
    !validOperationId(receipt.proposalOperationId)
  )
    throw new Error("wager-removal-operation-invalid");
  if (
    observation.source === "readback" &&
    !wagerReferencesReservationOperation(
      observation.wager,
      proposalUid,
      expectedReservation,
    )
  ) {
    await mutation.refreshLease();
    await apply("cleanup");
  }
  return { ok: true };
}

export {
  consumeWagerReservationOperation,
  createWagerReservationOperationId,
  ensureWagerAgreementLineageReady,
  resolveWagerParticipants,
};
