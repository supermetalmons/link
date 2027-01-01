import type {
  InviteMetadataSnapshot,
  InviteMetadataViewer,
} from "./invite-metadata.ts";
import type { MatchWireSnapshot } from "./match-sync.ts";
import {
  INVITE_METADATA_MAX_MESSAGE_BYTES,
  isReadInviteMetadataResponse,
} from "./invite-metadata.ts";
import {
  MATCH_SYNC_MAX_MESSAGE_BYTES,
  isMatchWireSnapshot,
} from "./match-sync.ts";
import {
  getLatestApprovedRematchIndex,
  rematchSeriesEnded,
  selectInviteMatch,
} from "./rematches.ts";

export type ReadGameBootstrapResponse = {
  ok: true;
  schemaVersion: 1;
  metadata: InviteMetadataSnapshot;
  viewer: InviteMetadataViewer;
  match: MatchWireSnapshot;
  hasPendingProposal: boolean;
};

const GAME_BOOTSTRAP_MAX_RESPONSE_BYTES: number =
  INVITE_METADATA_MAX_MESSAGE_BYTES + MATCH_SYNC_MAX_MESSAGE_BYTES + 4096;

function isGameBootstrapEnvelope(
  value: unknown,
): value is ReadGameBootstrapResponse {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(value).length !== 6 ||
    !Object.keys(value).every((key) =>
      [
        "ok",
        "schemaVersion",
        "metadata",
        "viewer",
        "match",
        "hasPendingProposal",
      ].includes(key),
    ) ||
    record.ok !== true ||
    record.schemaVersion !== 1 ||
    typeof record.hasPendingProposal !== "boolean" ||
    !isReadInviteMetadataResponse({
      ok: true,
      snapshot: record.metadata,
      viewer: record.viewer,
    }) ||
    !isMatchWireSnapshot(record.match) ||
    record.match.inviteId !==
      (record.metadata as InviteMetadataSnapshot).inviteId ||
    record.match.hostPlayerId !==
      (record.metadata as InviteMetadataSnapshot).hostId ||
    record.match.guestPlayerId !==
      (record.metadata as InviteMetadataSnapshot).guestId
  ) {
    return false;
  }
  return true;
}

function isReadGameBootstrapResponse(
  response: unknown,
): response is ReadGameBootstrapResponse {
  if (!isGameBootstrapEnvelope(response)) return false;
  const selection = selectInviteMatch(
    response.metadata.inviteId,
    response.metadata,
    response.viewer.actorUid,
    { preferApproved: !response.hasPendingProposal },
  );
  return (
    selection.matchId === response.match.matchId &&
    selection.hasPendingProposal === response.hasPendingProposal
  );
}

export function isLegacyPendingBootstrap(
  value: unknown,
  inviteId: string,
): boolean {
  if (!isGameBootstrapEnvelope(value) || !value.hasPendingProposal)
    return false;
  const { metadata, viewer, match } = value;
  if (
    metadata.inviteId !== inviteId ||
    !metadata.guestId ||
    !viewer.actorUid ||
    rematchSeriesEnded(metadata)
  )
    return false;
  // Older Workers guessed the next index whenever the viewer had more entries.
  const host = metadata.hostRematches.indices.length;
  const guest = metadata.guestRematches.indices.length;
  if (viewer.role === "host" ? host <= guest : guest <= host) return false;
  return (
    !selectInviteMatch(inviteId, metadata, viewer.actorUid)
      .hasPendingProposal &&
    match.matchId === inviteId + (getLatestApprovedRematchIndex(metadata) + 1)
  );
}

export { GAME_BOOTSTRAP_MAX_RESPONSE_BYTES, isReadGameBootstrapResponse };
