import type { Aura } from "@mons/shared/appearance";
import {
  readInviteDocument,
  inviteMutationParticipants,
  inviteRematchState,
  inviteIsEventOwned,
  createManualInviteDocument,
  type InviteDocument,
} from "@mons/shared/invite-records";
import { type AutomatchEntryFields } from "../../../runtime/automatchRecords.js";
import {
  isCreateInviteResponse,
  isEndRematchResponse,
  isEnsureMatchResponse,
  isJoinInviteResponse,
  isProposeRematchResponse,
  normalizeHistoricalMatchRecord,
  type CreateInviteRequest,
  type CreateInviteResponse,
  type EndRematchRequest,
  type EndRematchResponse,
  type EnsureMatchRequest,
  type EnsureMatchResponse,
  type GameSessionMatch,
  type JoinInviteRequest,
  type JoinInviteResponse,
  type ProposeRematchRequest,
  type ProposeRematchResponse,
} from "@mons/shared/game-sessions";
import { createGameVariantHelpers } from "@mons/shared/game-variants";
import { isAutoInviteId, pickHostColor } from "@mons/shared/ids";
import {
  CONTROLLER_VERSION,
  buildFreshMatchRecord,
} from "@mons/shared/match-protocol";
import {
  getLatestRematchIndex,
  parseInviteMatchIndex,
} from "@mons/shared/rematches";
import * as monsRules from "mons-rules";
import {
  TELEGRAM_AUTOMATCH_VERSION,
  buildAutomatchTelegramProjectionChanges,
  buildMatchedAutomatchTelegramChanges,
} from "../../../runtime/telegram/automatchSource.js";
import { getDisplayNameFromAddress } from "../../../runtime/telegramDisplay.js";
import { AuthApiFailure } from "./authErrors.ts";
import type { RequestIdentity } from "./requestIdentity.ts";
import {
  SESSION_TIMESTAMP,
  sessionIncrement,
} from "./sessionValueOperations.ts";
import { isSafeRecordKey } from "./recordKeys.ts";
import type { GameplayProfile } from "./gameplayRepository.ts";
import { preserveRematchClock } from "./matchCompletion.ts";
import type { GameSessionRepository } from "./gameplayContracts.ts";
import { resolveInviteParticipant } from "./inviteAccess.ts";
import type { GameSessionChange } from "./gameSessionContracts.ts";
import {
  runGameSessionMutation,
  type GameSessionMutationRunnerDependencies,
} from "./gameSessionMutationRunner.ts";
import {
  finalizeRematchProposal,
  inspectRematchProposal,
  planRematchEnd,
  type RematchPlan,
} from "./gameSessionRematchPolicy.ts";
import {
  getLoginProfileId,
  getOwnershipProfile,
  loginsShareProfile,
  requireProfileOwnershipSnapshot,
  type ProfileOwnershipSnapshot,
} from "./profileOwnership.ts";

const END_REMATCH_LEASE_RETRY_TIMEOUT_MS = 5_000;
const gameVariantHelpers = createGameVariantHelpers(monsRules);

type GameSessionMutationDependencies = GameSessionMutationRunnerDependencies & {
  random?: () => number;
};

function readStoredString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function failedPrecondition(message: string): AuthApiFailure {
  return new AuthApiFailure(409, "failed-precondition", message);
}

function secureRandom(): number {
  const values = new Uint32Array(1);
  crypto.getRandomValues(values);
  return values[0]! / 0x1_0000_0000;
}

function normalizeMatch(value: unknown): GameSessionMatch | null {
  const match = normalizeHistoricalMatchRecord(value);
  return match?.fen ? match : null;
}

function buildJoiningMatch(
  source: GameSessionMatch,
  emojiId: number,
  aura: Aura,
): GameSessionMatch {
  return buildFreshMatchRecord({
    color: source.color === "white" ? "black" : "white",
    emojiId,
    aura,
    seed: source,
  });
}

function ensureMutableInvite(invite: InviteDocument): void {
  if (inviteIsEventOwned(invite)) {
    throw failedPrecondition("event-owned-invite");
  }
}

export async function createManualInvite(
  identity: RequestIdentity,
  request: CreateInviteRequest,
  repository: GameSessionRepository,
  dependencies: GameSessionMutationDependencies,
): Promise<CreateInviteResponse> {
  return runGameSessionMutation(
    "invite-create",
    identity.uid,
    request,
    repository,
    isCreateInviteResponse,
    async () => {
      if (await repository.readInviteMetadata(request.inviteId)) {
        throw failedPrecondition("invite-already-exists");
      }
      const random = dependencies.random || secureRandom;
      const hostColor = pickHostColor(random);
      const match = buildFreshMatchRecord({
        color: hostColor,
        emojiId: request.emojiId,
        aura: request.aura,
        seed: gameVariantHelpers.buildRandomGameSeed(random),
      });
      const response: CreateInviteResponse = {
        ok: true,
        inviteId: request.inviteId,
        hostId: identity.uid,
        matchId: request.inviteId,
      };
      return {
        response,
        projectReason: "manual-invite-created",
        changes: [
          {
            kind: "invite-merge",
            inviteId: request.inviteId,
            value: createManualInviteDocument({
              version: CONTROLLER_VERSION,
              hostId: identity.uid,
              hostColor,
              guestId: null,
            }),
          },
          {
            kind: "match-create",
            playerId: identity.uid,
            matchId: request.inviteId,
            value: match,
          },
        ],
      };
    },
    dependencies,
  );
}

function emptyGameplayProfile(request: JoinInviteRequest): GameplayProfile {
  return {
    aura: request.aura,
    emoji: request.emojiId,
    eth: "",
    profileId: "",
    rating: 0,
    sol: "",
    username: "",
  };
}

function joiningProfile(
  identity: RequestIdentity,
  request: JoinInviteRequest,
  ownership: ProfileOwnershipSnapshot,
): GameplayProfile {
  const profileId = getLoginProfileId(ownership, identity.uid);
  return (
    (profileId && getOwnershipProfile(ownership, profileId)?.profile) ||
    emptyGameplayProfile(request)
  );
}

function automatchJoinChanges(
  inviteId: string,
  operationId: string,
  automatch: AutomatchEntryFields | null,
  profile: GameplayProfile,
): GameSessionChange[] {
  if (
    !automatch ||
    automatch.telegramDeliveryVersion !== TELEGRAM_AUTOMATCH_VERSION
  ) {
    return [{ kind: "automatch-entry", inviteId, value: null }];
  }
  const existingName = getDisplayNameFromAddress(
    automatch.username,
    automatch.ethAddress,
    automatch.solAddress,
    automatch.rating,
    automatch.emojiId,
  );
  const joiningName = getDisplayNameFromAddress(
    profile.username,
    profile.eth,
    profile.sol,
    profile.rating,
    profile.emoji,
  );
  return [
    { kind: "automatch-entry", inviteId, value: null },
    ...buildMatchedAutomatchTelegramChanges({
      inviteId,
      matchedText: `${existingName} vs. ${joiningName} https://mons.link/${inviteId}`,
      timestamp: SESSION_TIMESTAMP,
      generation: sessionIncrement(1),
    }),
    ...buildAutomatchTelegramProjectionChanges({
      inviteId,
      requestId: operationId,
      timestamp: SESSION_TIMESTAMP,
    }),
  ];
}

export async function joinInvite(
  identity: RequestIdentity,
  request: JoinInviteRequest,
  repository: GameSessionRepository,
  dependencies: GameSessionMutationDependencies,
): Promise<JoinInviteResponse> {
  return runGameSessionMutation(
    "invite-join",
    identity.uid,
    request,
    repository,
    isJoinInviteResponse,
    async () => {
      const invite = readInviteDocument(
        await repository.readInviteMetadata(request.inviteId),
      );
      if (!invite) {
        throw new AuthApiFailure(404, "not-found", "invite-not-found");
      }
      ensureMutableInvite(invite);
      const inviteParticipants = inviteMutationParticipants(invite);
      const hostUid = inviteParticipants.hostId;
      if (!isSafeRecordKey(hostUid)) {
        throw failedPrecondition("invite-invalid");
      }
      const currentGuestUid = inviteParticipants.guestId;
      if (currentGuestUid && !isSafeRecordKey(currentGuestUid)) {
        throw failedPrecondition("invite-invalid");
      }
      let ownership: ProfileOwnershipSnapshot | null = null;
      const readOwnership = async () => {
        ownership ||= await requireProfileOwnershipSnapshot(repository, {
          loginUids: [
            identity.uid,
            hostUid,
            ...(currentGuestUid ? [currentGuestUid] : []),
          ],
          profileIds: [],
        });
        return ownership;
      };
      let joinedExisting =
        currentGuestUid !== "" && currentGuestUid === identity.uid;
      if (currentGuestUid && !joinedExisting) {
        joinedExisting = loginsShareProfile(
          await readOwnership(),
          identity.uid,
          currentGuestUid,
        );
      }
      if (currentGuestUid && !joinedExisting) {
        return {
          response: {
            ok: true,
            inviteId: request.inviteId,
            guestId: currentGuestUid,
            joined: false,
            matchId: null,
          },
        };
      }
      const joiningHost =
        !currentGuestUid &&
        (identity.uid === hostUid ||
          loginsShareProfile(await readOwnership(), identity.uid, hostUid));
      if (joiningHost) {
        return {
          response: {
            ok: true,
            inviteId: request.inviteId,
            guestId: null,
            joined: false,
            matchId: null,
          },
        };
      }
      let pendingAutomatch: AutomatchEntryFields | null = null;
      if (isAutoInviteId(request.inviteId) && !currentGuestUid) {
        pendingAutomatch = await repository.readAutomatchEntry(
          request.inviteId,
        );
        if (readStoredString(pendingAutomatch?.uid) !== hostUid) {
          throw failedPrecondition("automatch-not-pending");
        }
      }
      const guestUid = currentGuestUid || identity.uid;
      const guestKey = { playerId: guestUid, matchId: request.inviteId };
      const hostKey = { playerId: hostUid, matchId: request.inviteId };
      const [guestRecord, hostRecord] = joinedExisting
        ? [await repository.readMatchRecord(guestKey)]
        : await repository.readMatchRecords([guestKey, hostKey]);
      const existingMatch = normalizeMatch(guestRecord);
      if (joinedExisting && existingMatch) {
        return {
          response: {
            ok: true,
            inviteId: request.inviteId,
            guestId: guestUid,
            joined: true,
            matchId: request.inviteId,
          },
        };
      }
      const hostMatch = normalizeMatch(
        joinedExisting ? await repository.readMatchRecord(hostKey) : hostRecord,
      );
      if (!hostMatch) {
        throw failedPrecondition("host-match-not-found");
      }
      const match = buildJoiningMatch(hostMatch, request.emojiId, request.aura);
      const changes: GameSessionChange[] = [
        {
          kind: "invite-fields",
          inviteId: request.inviteId,
          value: { guestId: guestUid },
        },
        {
          kind: "match-create",
          playerId: guestUid,
          matchId: request.inviteId,
          value: match,
        },
      ];
      if (isAutoInviteId(request.inviteId)) {
        const automatch =
          pendingAutomatch ||
          (await repository.readAutomatchEntry(request.inviteId));
        const profile = joiningProfile(
          identity,
          request,
          await readOwnership(),
        );
        changes.push(
          ...automatchJoinChanges(
            request.inviteId,
            request.operationId,
            automatch,
            profile,
          ),
          {
            kind: "invite-fields",
            inviteId: request.inviteId,
            value: {
              automatchStateHint: "matched",
              automatchCanceledAt: null,
            },
          },
        );
      }
      return {
        response: {
          ok: true,
          inviteId: request.inviteId,
          guestId: guestUid,
          joined: true,
          matchId: request.inviteId,
        },
        projectReason: "manual-invite-joined",
        changes,
      };
    },
    dependencies,
  );
}

function completeRematchOutcome<
  Response extends ProposeRematchResponse | EndRematchResponse,
>(plan: RematchPlan<Response>, now: () => number) {
  const { history, ...outcome } = plan;
  if (!history) return outcome;
  return {
    ...outcome,
    historicalMatches: [
      {
        finalizedAtMs: now(),
        guestPlayerId: history.guestPlayerId,
        hostPlayerId: history.hostPlayerId,
        matchId: history.matchId,
        source: history.source,
      },
    ],
  };
}

export async function proposeRematch(
  identity: RequestIdentity,
  request: ProposeRematchRequest,
  repository: GameSessionRepository,
  dependencies: GameSessionMutationDependencies,
): Promise<ProposeRematchResponse> {
  return runGameSessionMutation(
    "rematch-propose",
    identity.uid,
    request,
    repository,
    isProposeRematchResponse,
    async () => {
      const invite = readInviteDocument(
        await repository.readInviteMetadata(request.inviteId),
      );
      if (!invite) {
        throw new AuthApiFailure(404, "not-found", "invite-not-found");
      }
      ensureMutableInvite(invite);
      const participant = await resolveInviteParticipant(
        identity,
        invite,
        repository,
      );
      const ownership =
        participant.ownership ||
        (await requireProfileOwnershipSnapshot(repository, {
          loginUids: [participant.actorUid, participant.opponentUid],
          profileIds: [],
        }));
      if (
        loginsShareProfile(
          ownership,
          participant.actorUid,
          participant.opponentUid,
        )
      ) {
        throw failedPrecondition("rematch-unavailable");
      }
      const inspection = inspectRematchProposal({
        invite,
        inviteId: request.inviteId,
        role: participant.role,
      });
      const { matchId } = inspection;
      if (request.matchId !== undefined && request.matchId !== matchId) {
        throw failedPrecondition("rematch-target-changed");
      }
      const [storedMatch, storedOpponent] = await repository.readMatchRecords(
        [
          { playerId: participant.actorUid, matchId },
          { playerId: participant.opponentUid, matchId },
        ],
        undefined,
        request.inviteId,
      );
      const existingApproval = !inspection.firstProposal && !!storedMatch;
      const finalize = (retainedResult: boolean) =>
        finalizeRematchProposal(
          {
            invite,
            request,
            actor: participant,
            inspection,
            retainedResult,
            storedMatch,
            storedOpponent,
          },
          {
            normalizeMatch,
            buildDeterministicGameSeed: (seedValue) =>
              gameVariantHelpers.buildDeterministicGameSeed(seedValue),
          },
        );
      let plan;
      try {
        plan = finalize(false);
      } catch (error) {
        if (
          !existingApproval ||
          storedMatch.timer?.state !== "running" ||
          !(error instanceof AuthApiFailure) ||
          error.message !== "rematch-match-invalid"
        )
          throw error;
        // A legacy result can survive separately from boards that no longer replay.
        const pair = await repository.readMatchPair({
          inviteId: request.inviteId,
          matchId,
          playerId: participant.actorUid,
          opponentId: participant.opponentUid,
        });
        if (
          pair.claim?.status !== "claimed" &&
          !pair.outcomeUnderReview &&
          !preserveRematchClock(pair.playerMatch, pair.opponentMatch)
        )
          throw error;
        plan = finalize(true);
      }
      return {
        ...completeRematchOutcome(plan, () => (dependencies.now || Date.now)()),
        readCommittedReceipt: existingApproval,
      };
    },
    dependencies,
  );
}

export async function endRematchSeries(
  identity: RequestIdentity,
  request: EndRematchRequest,
  repository: GameSessionRepository,
  dependencies: GameSessionMutationDependencies,
): Promise<EndRematchResponse> {
  return runGameSessionMutation(
    "rematch-end",
    identity.uid,
    request,
    repository,
    isEndRematchResponse,
    async () => {
      const invite = readInviteDocument(
        await repository.readInviteMetadata(request.inviteId),
      );
      if (!invite) {
        throw new AuthApiFailure(404, "not-found", "invite-not-found");
      }
      ensureMutableInvite(invite);
      const participant = await resolveInviteParticipant(
        identity,
        invite,
        repository,
      );
      const plan = planRematchEnd({
        invite,
        inviteId: request.inviteId,
        actor: participant,
        ...(request.pendingMatchId !== undefined && {
          pendingMatchId: request.pendingMatchId,
        }),
      });
      return completeRematchOutcome(plan, () =>
        (dependencies.now || Date.now)(),
      );
    },
    dependencies,
    { acquireRetryTimeoutMs: END_REMATCH_LEASE_RETRY_TIMEOUT_MS },
  );
}

export async function ensureParticipantMatch(
  identity: RequestIdentity,
  request: EnsureMatchRequest,
  repository: GameSessionRepository,
  dependencies: GameSessionMutationDependencies,
): Promise<EnsureMatchResponse> {
  return runGameSessionMutation(
    "match-ensure",
    identity.uid,
    request,
    repository,
    isEnsureMatchResponse,
    async () => {
      const invite = readInviteDocument(
        await repository.readInviteMetadata(request.inviteId),
      );
      if (!invite) {
        throw new AuthApiFailure(404, "not-found", "invite-not-found");
      }
      ensureMutableInvite(invite);
      const index = parseInviteMatchIndex(request.inviteId, request.matchId);
      if (
        index === null ||
        index > getLatestRematchIndex(inviteRematchState(invite))
      ) {
        throw failedPrecondition("match-not-current");
      }
      const participant = await resolveInviteParticipant(
        identity,
        invite,
        repository,
      );
      const existing = normalizeMatch(
        await repository.readMatchRecord({
          playerId: participant.actorUid,
          matchId: request.matchId,
        }),
      );
      if (existing) {
        return {
          response: {
            ok: true,
            inviteId: request.inviteId,
            actorUid: participant.actorUid,
            matchId: request.matchId,
            created: false,
            match: existing,
          },
        };
      }
      const opponent = normalizeMatch(
        await repository.readMatchRecord({
          playerId: participant.opponentUid,
          matchId: request.matchId,
        }),
      );
      if (!opponent) {
        throw failedPrecondition("opponent-match-not-found");
      }
      const match = buildJoiningMatch(opponent, request.emojiId, request.aura);
      return {
        response: {
          ok: true,
          inviteId: request.inviteId,
          actorUid: participant.actorUid,
          matchId: request.matchId,
          created: true,
          match,
        },
        projectReason: "manual-match-created",
        changes: [
          {
            kind: "match-create",
            playerId: participant.actorUid,
            matchId: request.matchId,
            value: match,
          },
        ],
      };
    },
    dependencies,
  );
}

export {
  GameSessionMutationLeaseReleaseFailure,
  sweepGameSessionMutationReceipts,
} from "./gameSessionMutationRunner.ts";
export type { GameSessionMutationDependencies };
