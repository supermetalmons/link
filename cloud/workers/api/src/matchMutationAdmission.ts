import { matchRegistration } from "./inviteMatchPolicy.ts";
import { AuthApiFailure } from "./authErrors.ts";
import { decodeCanonicalInviteParticipants } from "./canonicalInviteParticipants.ts";
import type { InviteAccessRepository } from "./gameplayContracts.ts";
import {
  authorizeMatchPlayer,
  withMatchAdmission,
  type MatchAdmissionDependencies,
} from "./matchAdmission.ts";
import type { RequestIdentity } from "./requestIdentity.ts";

export type MatchMutationRepository = InviteAccessRepository;

export type MatchMutationAdmissionDependencies = MatchAdmissionDependencies;

type MatchMutationTarget = {
  inviteId: string;
  matchId: string;
  playerId: string;
};

export function authorizeMatchMutation(
  identity: RequestIdentity,
  request: MatchMutationTarget,
  repository: MatchMutationRepository,
  dependencies: MatchMutationAdmissionDependencies,
) {
  return withMatchAdmission(dependencies, async (signal) => {
    const inviteValue = await repository.readInviteMetadata(
      request.inviteId,
      signal,
    );
    const participants = decodeCanonicalInviteParticipants(inviteValue);
    if (participants.status === "missing") {
      throw new AuthApiFailure(404, "not-found", "invite-not-found");
    }
    if (participants.status === "invalid") {
      throw new AuthApiFailure(409, "failed-precondition", "invite-invalid");
    }
    const { source, hostId, guestId } = participants;
    if (request.playerId !== hostId && request.playerId !== guestId) {
      throw new AuthApiFailure(403, "permission-denied", "permission-denied");
    }
    await authorizeMatchPlayer(identity, request.playerId, repository);
    const registration = matchRegistration(
      request.inviteId,
      request.matchId,
      source,
    );
    if (registration === null) {
      throw new AuthApiFailure(404, "not-found", "match-not-found");
    }
    const opponentId = request.playerId === hostId ? guestId : hostId;
    return { opponentId: registration === "approved" ? opponentId : null };
  });
}
