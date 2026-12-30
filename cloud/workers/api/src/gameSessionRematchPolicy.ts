import {
  inviteHistoricalParticipants,
  inviteRematchState,
  type InviteDocument,
} from "@mons/shared/invite-records";
import type {
  EndRematchResponse,
  GameSessionMatch,
  ProposeRematchRequest,
  ProposeRematchResponse,
} from "@mons/shared/game-sessions";
import type { GameSeed } from "@mons/shared/game-variants";
import {
  buildFreshMatchRecord,
  resolveSurrenderOrTimer,
  resolveMatchOutcome,
} from "@mons/shared/match-protocol";
import { Game, resolveMatch } from "mons-rules";
import { replaySavedPositions } from "./matchRound.ts";
import {
  getLatestApprovedRematchIndex,
  getLatestRematchIndex,
  getNextRematchProposalIndex,
  isPendingRematchForActor,
  rematchSeriesEnded,
  type RematchSeries,
} from "@mons/shared/rematches";
import { AuthApiFailure } from "./authErrors.ts";
import type { GameSessionChange } from "./gameSessionContracts.ts";
import type { HistoricalMatchDescriptor } from "./historicalMatches.ts";

type RematchRole = "host" | "guest";

type RematchActor = Readonly<{
  actorUid: string;
  role: RematchRole;
}>;

export type RematchProposalInspection = Readonly<{
  index: number;
  matchId: string;
  firstProposal: boolean;
}>;

type RematchResponse = ProposeRematchResponse | EndRematchResponse;

type RematchHistoryDraft = Pick<
  HistoricalMatchDescriptor,
  "guestPlayerId" | "hostPlayerId" | "matchId"
> & {
  source: "transition";
};

export type RematchPlan<Response extends RematchResponse> = {
  response: Response;
  changes?: GameSessionChange[];
  projectReason?: string;
  history?: RematchHistoryDraft;
};

function failedPrecondition(message: string): AuthApiFailure {
  return new AuthApiFailure(409, "failed-precondition", message);
}

function rematchColor(
  invite: InviteDocument,
  role: "guest" | "host",
  index: number,
  opponent: GameSessionMatch | null,
): "black" | "white" {
  if (opponent) return opponent.color === "white" ? "black" : "white";
  const hostColor = inviteRematchState(invite).hostColor;
  const guestColor = hostColor === "white" ? "black" : "white";
  if (index % 2 === 0) {
    return role === "host" ? hostColor : guestColor;
  }
  return role === "host" ? guestColor : hostColor;
}

function checkRematchPositions(
  actor: GameSessionMatch,
  opponent: GameSessionMatch | null,
) {
  if (resolveSurrenderOrTimer(actor, opponent)) return;
  // A missing seat will be seeded from the survivor by /matches/ensure.
  const other = opponent ?? { fen: actor.fen, flatMovesString: "" };
  try {
    if (actor.color === "white") replaySavedPositions(actor, other);
    else replaySavedPositions(other, actor);
  } catch (error) {
    if (!(error instanceof AuthApiFailure) || error.message !== "match-invalid")
      throw error;
    if (
      opponent &&
      resolveMatchOutcome(actor, opponent, { Game, resolveMatch }).winner
    )
      return;
    throw failedPrecondition("rematch-match-invalid");
  }
}

function rematchHistoryDraft(
  invite: InviteDocument,
  matchId: string,
): RematchHistoryDraft {
  const guestPlayerId = inviteHistoricalParticipants(invite).guestId;
  if (!guestPlayerId) throw failedPrecondition("missing-opponent");
  return {
    guestPlayerId,
    hostPlayerId: inviteHistoricalParticipants(invite).hostId,
    matchId,
    source: "transition",
  };
}

export function inspectRematchProposal({
  invite,
  inviteId,
  role,
}: {
  invite: InviteDocument;
  inviteId: string;
  role: RematchRole;
}): RematchProposalInspection {
  const state = inviteRematchState(invite);
  const index = getNextRematchProposalIndex(state, role);
  if (!index) {
    throw failedPrecondition("rematch-unavailable");
  }
  const other = role === "host" ? state.guestRematches : state.hostRematches;
  return {
    index,
    matchId: `${inviteId}${index}`,
    firstProposal: other.indices.at(-1) !== index,
  };
}

export function finalizeRematchProposal(
  {
    invite,
    request,
    actor,
    inspection: { index, matchId, firstProposal },
    retainedResult,
    storedMatch,
    storedOpponent,
  }: {
    invite: InviteDocument;
    request: Pick<ProposeRematchRequest, "inviteId" | "emojiId" | "aura">;
    actor: RematchActor;
    inspection: RematchProposalInspection;
    retainedResult?: boolean;
    storedMatch: unknown;
    storedOpponent: unknown;
  },
  {
    normalizeMatch,
    buildDeterministicGameSeed,
  }: {
    normalizeMatch: (value: unknown) => GameSessionMatch | null;
    buildDeterministicGameSeed: (seedValue: string) => GameSeed;
  },
): RematchPlan<ProposeRematchResponse> {
  const existingMatch = normalizeMatch(storedMatch);
  if (storedMatch !== null && storedMatch !== undefined && !existingMatch) {
    throw failedPrecondition("rematch-match-invalid");
  }
  const opponentMatch = normalizeMatch(storedOpponent);
  const color = rematchColor(invite, actor.role, index, opponentMatch);
  const missingProposer =
    !firstProposal && (storedOpponent === null || storedOpponent === undefined);
  if (
    (!firstProposal && !missingProposer && !opponentMatch) ||
    (existingMatch && !missingProposer && existingMatch.color !== color)
  ) {
    throw failedPrecondition("rematch-match-invalid");
  }
  const seed = opponentMatch
    ? {
        gameVariant: opponentMatch.gameVariant,
        fen: opponentMatch.fen,
      }
    : buildDeterministicGameSeed(`rematch:${matchId}`);
  const match: GameSessionMatch = existingMatch || {
    ...buildFreshMatchRecord({
      color,
      emojiId: request.emojiId,
      aura: request.aura,
      seed,
    }),
    color,
  };
  if (
    !retainedResult &&
    ((existingMatch && opponentMatch) ||
      (!firstProposal && (existingMatch || opponentMatch)))
  )
    checkRematchPositions(match, opponentMatch);
  const field = actor.role === "host" ? "hostRematches" : "guestRematches";
  const current = inviteRematchState(invite)[field];
  const rematches: RematchSeries = {
    state: "open",
    indices: [...current.indices, index],
  };
  return {
    response: {
      ok: true,
      inviteId: request.inviteId,
      actorUid: actor.actorUid,
      matchId,
      rematches,
      match:
        !firstProposal && !retainedResult && match.timer.state === "running"
          ? { ...match, timer: { state: "idle" } }
          : match,
    },
    projectReason: `manual-${field}-updated`,
    ...(firstProposal
      ? {
          history: rematchHistoryDraft(
            invite,
            index === 1 ? request.inviteId : `${request.inviteId}${index - 1}`,
          ),
        }
      : {}),
    changes: [
      {
        kind: "invite-rematches",
        inviteId: request.inviteId,
        role: actor.role,
        value: rematches,
      },
      ...(existingMatch
        ? []
        : [
            {
              kind: "match-create" as const,
              playerId: actor.actorUid,
              matchId,
              value: match,
            },
          ]),
    ],
  };
}

export function planRematchEnd({
  invite,
  inviteId,
  actor,
  pendingMatchId,
}: {
  invite: InviteDocument;
  inviteId: string;
  actor: RematchActor;
  pendingMatchId?: string;
}): RematchPlan<EndRematchResponse> {
  const field = actor.role === "host" ? "hostRematches" : "guestRematches";
  const current = inviteRematchState(invite)[field];
  if (rematchSeriesEnded(inviteRematchState(invite))) {
    return {
      response: {
        ok: true,
        inviteId,
        actorUid: actor.actorUid,
        rematches: { ...current, state: "ended" },
      },
    };
  }
  if (
    pendingMatchId !== undefined &&
    !isPendingRematchForActor(invite, actor.actorUid, inviteId, pendingMatchId)
  ) {
    throw failedPrecondition("rematch-no-longer-pending");
  }
  const rematches: RematchSeries = { ...current, state: "ended" };
  const latestApprovedIndex = getLatestApprovedRematchIndex(
    inviteRematchState(invite),
  );
  const latestProposedIndex = getLatestRematchIndex(inviteRematchState(invite));
  const matchId =
    latestApprovedIndex === 0 ? inviteId : `${inviteId}${latestApprovedIndex}`;
  return {
    response: {
      ok: true,
      inviteId,
      actorUid: actor.actorUid,
      rematches,
    },
    projectReason: `manual-${field}-ended`,
    ...(latestApprovedIndex === latestProposedIndex
      ? { history: rematchHistoryDraft(invite, matchId) }
      : {}),
    changes: [
      {
        kind: "invite-rematches",
        inviteId,
        role: actor.role,
        value: rematches,
      },
    ],
  };
}
