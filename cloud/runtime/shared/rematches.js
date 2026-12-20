// Generated from src/shared/rematches.ts. Run npm run generate:runtime.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.deriveLatestMatchId =
  exports.selectInviteMatch =
  exports.getNextRematchProposalIndex =
  exports.getLatestApprovedRematchIndex =
  exports.getApprovedRematchIndices =
  exports.getLatestRematchIndex =
  exports.getHintMatchIndex =
  exports.parseInviteMatchIndex =
  exports.createInviteCandidatesFromMatchId =
  exports.inviteMatchesPlayers =
  exports.rematchSeriesEnded =
  exports.parseRematchIndices =
    void 0;
exports.isRematchSeries = isRematchSeries;
exports.registeredInviteMatchIndex = registeredInviteMatchIndex;
exports.isPendingRematchForActor = isPendingRematchForActor;
function isRematchSeries(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const row = Object.fromEntries(Object.entries(value));
  if (
    Object.keys(row).length !== 2 ||
    !Object.hasOwn(row, "state") ||
    !Object.hasOwn(row, "indices") ||
    (row.state !== "open" && row.state !== "ended") ||
    !Array.isArray(row.indices)
  )
    return false;
  const indices = row.indices;
  let previous = 0;
  for (const index of indices) {
    if (
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index <= previous
    )
      return false;
    previous = index;
  }
  return true;
}
const normalizeString = (value) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;
const parseCanonicalRematchIndex = (value) => {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};
const parseRematchIndices = (value) => {
  if (value === null || value === undefined) return [];
  if (!isRematchSeries(value)) throw new TypeError("invalid-rematch-series");
  return [...value.indices];
};
exports.parseRematchIndices = parseRematchIndices;
const rematchSeriesEnded = (inviteData) =>
  inviteData?.hostRematches.state === "ended" ||
  inviteData?.guestRematches.state === "ended";
exports.rematchSeriesEnded = rematchSeriesEnded;
const inviteMatchesPlayers = (inviteData, playerId, opponentId) =>
  inviteData !== null &&
  inviteData !== undefined &&
  ((inviteData.hostId === playerId && inviteData.guestId === opponentId) ||
    (inviteData.hostId === opponentId && inviteData.guestId === playerId));
exports.inviteMatchesPlayers = inviteMatchesPlayers;
const createInviteCandidatesFromMatchId = (matchId) => {
  const candidates = [];
  for (let splitIndex = matchId.length - 1; splitIndex > 0; splitIndex -= 1) {
    const suffix = matchId.slice(splitIndex);
    if (parseCanonicalRematchIndex(suffix) === null) {
      continue;
    }
    const prefix = matchId.slice(0, splitIndex);
    if (!candidates.includes(prefix)) {
      candidates.push(prefix);
    }
  }
  return candidates;
};
exports.createInviteCandidatesFromMatchId = createInviteCandidatesFromMatchId;
const parseInviteMatchIndex = (inviteId, matchId) => {
  if (
    typeof inviteId !== "string" ||
    inviteId === "" ||
    typeof matchId !== "string" ||
    matchId === ""
  ) {
    return null;
  }
  if (matchId === inviteId) {
    return 0;
  }
  if (!matchId.startsWith(inviteId)) {
    return null;
  }
  const suffix = matchId.slice(inviteId.length);
  return parseCanonicalRematchIndex(suffix);
};
exports.parseInviteMatchIndex = parseInviteMatchIndex;
function registeredInviteMatchIndex(inviteId, matchId, rematches) {
  const index = parseInviteMatchIndex(inviteId, matchId);
  if (index === null || index === 0) return index;
  return parseRematchIndices(rematches.hostRematches).includes(index) ||
    parseRematchIndices(rematches.guestRematches).includes(index)
    ? index
    : null;
}
const getHintMatchIndex = (inviteId, latestMatchIdHint) => {
  const rawIndex = parseInviteMatchIndex(inviteId, latestMatchIdHint);
  if (rawIndex !== null) {
    return rawIndex;
  }
  const normalizedInviteId = normalizeString(inviteId);
  const normalizedHint = normalizeString(latestMatchIdHint);
  if (!normalizedInviteId || !normalizedHint) {
    return 0;
  }
  return parseInviteMatchIndex(normalizedInviteId, normalizedHint) || 0;
};
exports.getHintMatchIndex = getHintMatchIndex;
const getLatestRematchIndex = (inviteData, minimumIndex = 0) => {
  const hostIndices = parseRematchIndices(
    inviteData ? inviteData.hostRematches : null,
  );
  const guestIndices = parseRematchIndices(
    inviteData ? inviteData.guestRematches : null,
  );
  let maxIndex =
    Number.isFinite(minimumIndex) && minimumIndex > 0
      ? Math.floor(minimumIndex)
      : 0;
  hostIndices.forEach((index) => {
    if (index > maxIndex) {
      maxIndex = index;
    }
  });
  guestIndices.forEach((index) => {
    if (index > maxIndex) {
      maxIndex = index;
    }
  });
  return maxIndex;
};
exports.getLatestRematchIndex = getLatestRematchIndex;
const getApprovedRematchIndices = (inviteData) => {
  const hostIndices = parseRematchIndices(
    inviteData ? inviteData.hostRematches : null,
  );
  const guestIndices = parseRematchIndices(
    inviteData ? inviteData.guestRematches : null,
  );
  const approved = [];
  for (const index of hostIndices) {
    if (guestIndices[approved.length] !== index) break;
    approved.push(index);
  }
  return approved;
};
exports.getApprovedRematchIndices = getApprovedRematchIndices;
const getLatestApprovedRematchIndex = (inviteData) =>
  getApprovedRematchIndices(inviteData).at(-1) || 0;
exports.getLatestApprovedRematchIndex = getLatestApprovedRematchIndex;
const getNextRematchProposalIndex = (inviteData, role) => {
  if (rematchSeriesEnded(inviteData)) return null;
  const approved = getApprovedRematchIndices(inviteData);
  const host = inviteData.hostRematches.indices;
  const guest = inviteData.guestRematches.indices;
  const own = role === "host" ? host : guest;
  const other = role === "host" ? guest : host;
  if (own.length !== approved.length) return null;
  const next = (approved.at(-1) ?? 0) + 1;
  if (!Number.isSafeInteger(next)) return null;
  if (other.length === approved.length) return next;
  return other.length === approved.length + 1 && other.at(-1) === next
    ? next
    : null;
};
exports.getNextRematchProposalIndex = getNextRematchProposalIndex;
function isPendingRematchForActor(invite, actorUid, inviteId, matchId) {
  const index = parseInviteMatchIndex(inviteId, matchId);
  if (!index || !invite.guestId) return false;
  const host = actorUid === invite.hostId;
  if (!host && actorUid !== invite.guestId) return false;
  const own = host ? invite.hostRematches : invite.guestRematches;
  return (
    own.indices.at(-1) === index &&
    getNextRematchProposalIndex(invite, host ? "guest" : "host") === index
  );
}
const selectInviteMatch = (inviteId, inviteData, actorUid, options = {}) => {
  const hostIndices = parseRematchIndices(inviteData?.hostRematches);
  const guestIndices = parseRematchIndices(inviteData?.guestRematches);
  let index = getLatestApprovedRematchIndex(inviteData);
  const hasPendingProposal = Boolean(
    !options.preferApproved &&
    !rematchSeriesEnded(inviteData) &&
    actorUid &&
    ((inviteData?.hostId === actorUid &&
      hostIndices.length > guestIndices.length) ||
      (inviteData?.guestId === actorUid &&
        guestIndices.length > hostIndices.length)),
  );
  if (hasPendingProposal) index += 1;
  return {
    matchId: index > 0 ? `${inviteId}${index}` : inviteId,
    hasPendingProposal,
  };
};
exports.selectInviteMatch = selectInviteMatch;
const deriveLatestMatchId = (inviteId, inviteData, latestMatchIdHint) => {
  const hintedIndex = getHintMatchIndex(inviteId, latestMatchIdHint);
  const maxIndex = getLatestRematchIndex(inviteData, hintedIndex);
  return maxIndex > 0 ? `${inviteId}${maxIndex}` : inviteId;
};
exports.deriveLatestMatchId = deriveLatestMatchId;
