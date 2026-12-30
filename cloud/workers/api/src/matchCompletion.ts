import {
  inviteMatchesParticipants,
  type InviteDocument,
} from "@mons/shared/invite-records";
import {
  resolveMatchOutcome,
  resolveSurrenderOrTimer,
  type MatchWinnerResolution,
} from "@mons/shared/match-protocol";
import { isRegisteredMatch } from "./inviteMatchPolicy.ts";
import { Game, resolveMatch } from "mons-rules";
import type { MatchDocument } from "./matchRecordCodec.ts";
import type {
  MatchStatePair,
  MatchStatePairRequest,
} from "./matchStateTypes.ts";
import type { CompletionReceipt } from "./matchCompletionOutbox.ts";
import { CompletionReviewRequired } from "./matchCompletionReview.ts";
import { requireActiveMatchControl } from "./matchStateAuthority.ts";
import { readMatchStateRouteSnapshot } from "./matchStateD1.ts";
import { assertProfileBackgroundMutationsEnabled } from "./profileCanonicalActivation.ts";

export type MatchCompletion = {
  inviteId: string;
  matchId: string;
  winnerUid: string;
  loserUid: string;
  hostId: string;
  guestId: string;
  hostMatch: MatchDocument;
  guestMatch: MatchDocument;
  invite: InviteDocument;
  completedAtMs: number;
};

export function completionVerdict(
  player: MatchDocument,
  opponent: MatchDocument,
): MatchWinnerResolution {
  return resolveMatchOutcome(player, opponent, { Game, resolveMatch });
}

export function hasTerminalResult(
  player: MatchDocument,
  opponent: MatchDocument,
) {
  const result = completionVerdict(player, opponent);
  return result.winner !== null || result.reason === "conflicting-results";
}

export function preserveRematchClock(
  player: MatchDocument | null,
  opponent: MatchDocument | null,
) {
  if (resolveSurrenderOrTimer(player, opponent)) return true;
  return !!player && !!opponent && hasTerminalResult(player, opponent);
}

export function createCompletionReader(
  env: Env,
  readInvite: (inviteId: string) => Promise<InviteDocument | null>,
  readPair: (request: MatchStatePairRequest) => MatchStatePair,
) {
  return async (receipt: CompletionReceipt): Promise<MatchCompletion> => {
    const {
      inviteId,
      matchId,
      epoch,
      revision,
      winnerUid,
      loserUid,
      completedAtMs,
    } = receipt;
    const players = [winnerUid, loserUid];
    const [invite, { control, routes }] = await Promise.all([
      readInvite(inviteId),
      readMatchStateRouteSnapshot(
        env.PROFILE_GAMES_DB,
        players.map((playerId) => ({ playerId, matchId })),
      ),
      assertProfileBackgroundMutationsEnabled(env),
    ]);
    requireActiveMatchControl(control, epoch);
    if (!invite?.guestId)
      throw new Error("match-completion-invite-unavailable");
    if (!isRegisteredMatch(invite, inviteId, matchId))
      throw new CompletionReviewRequired("unregistered-match");
    if (!inviteMatchesParticipants(invite, winnerUid, loserUid))
      throw new CompletionReviewRequired(
        "state-conflict",
        "match-completion-invite-conflict",
      );
    if (
      routes.some(
        (route, index) =>
          route?.kind !== "durable" ||
          route.inviteId !== inviteId ||
          route.actorUid !== players[index] ||
          route.matchId !== matchId ||
          route.epoch !== epoch,
      )
    )
      throw new Error("match-completion-route-unavailable");
    const { hostId, guestId } = invite;
    const pair = readPair({
      inviteId,
      matchId,
      epoch,
      playerId: hostId,
      opponentId: guestId,
    });
    const { playerMatch: hostMatch, opponentMatch: guestMatch } = pair;
    if (
      pair.revision !== revision ||
      !hostMatch ||
      !guestMatch ||
      completionVerdict(hostMatch, guestMatch).winner !==
        (winnerUid === hostId ? "player" : "opponent")
    )
      throw new CompletionReviewRequired(
        "state-conflict",
        "match-completion-state-conflict",
      );
    return {
      inviteId,
      matchId,
      winnerUid,
      loserUid,
      hostId,
      guestId,
      hostMatch,
      guestMatch,
      invite,
      completedAtMs,
    };
  };
}
