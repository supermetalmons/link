export type RematchSeries = { state: "open" | "ended"; indices: number[] };
export interface RematchInviteData {
  hostRematches: RematchSeries;
  guestRematches: RematchSeries;
}
export function isRematchSeries(value: unknown): value is RematchSeries {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const row: Record<string, unknown> = Object.fromEntries(
    Object.entries(value),
  );
  if (
    Object.keys(row).length !== 2 ||
    !Object.hasOwn(row, "state") ||
    !Object.hasOwn(row, "indices") ||
    (row.state !== "open" && row.state !== "ended") ||
    !Array.isArray(row.indices)
  )
    return false;
  const indices: unknown[] = row.indices;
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

const normalizeString = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

const parseCanonicalRematchIndex = (value: unknown) => {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const checkedIndices = (
  value: RematchSeries | null | undefined,
): readonly number[] => {
  if (value === null || value === undefined) return [];
  if (!isRematchSeries(value)) throw new TypeError("invalid-rematch-series");
  return value.indices;
};

const parseRematchIndices = (
  value: RematchSeries | null | undefined,
): number[] => [...checkedIndices(value)];

const rematchSeriesEnded = (
  inviteData: RematchInviteData | null | undefined,
): boolean =>
  inviteData?.hostRematches.state === "ended" ||
  inviteData?.guestRematches.state === "ended";

const inviteMatchesPlayers = (
  inviteData: { hostId: string; guestId: string | null } | null | undefined,
  playerId: string,
  opponentId: string,
): boolean =>
  inviteData !== null &&
  inviteData !== undefined &&
  ((inviteData.hostId === playerId && inviteData.guestId === opponentId) ||
    (inviteData.hostId === opponentId && inviteData.guestId === playerId));

const createInviteCandidatesFromMatchId = (matchId: string): string[] => {
  const candidates: string[] = [];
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

const parseInviteMatchIndex = (
  inviteId: unknown,
  matchId: unknown,
): number | null => {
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

export function registeredInviteMatchIndex(
  inviteId: string,
  matchId: string,
  rematches: Readonly<RematchInviteData>,
): number | null {
  const index = parseInviteMatchIndex(inviteId, matchId);
  if (index === null || index === 0) return index;
  return checkedIndices(rematches.hostRematches).includes(index) ||
    checkedIndices(rematches.guestRematches).includes(index)
    ? index
    : null;
}

const getHintMatchIndex = (
  inviteId: unknown,
  latestMatchIdHint: unknown,
): number => {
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

const getLatestRematchIndex = (
  inviteData: RematchInviteData | null | undefined,
  minimumIndex: number = 0,
): number => {
  const host = checkedIndices(inviteData?.hostRematches);
  const guest = checkedIndices(inviteData?.guestRematches);
  const minimum =
    Number.isFinite(minimumIndex) && minimumIndex > 0
      ? Math.floor(minimumIndex)
      : 0;
  return Math.max(host.at(-1) ?? 0, guest.at(-1) ?? 0, minimum);
};

function approvedPrefix(invite: RematchInviteData | null | undefined) {
  const host = checkedIndices(invite?.hostRematches);
  const guest = checkedIndices(invite?.guestRematches);
  let count = 0;
  while (count < host.length && host[count] === guest[count]) count++;
  return { host, guest, count };
}

const getApprovedRematchIndices = (
  inviteData: RematchInviteData | null | undefined,
): number[] => {
  const { host, count } = approvedPrefix(inviteData);
  return host.slice(0, count);
};

const getLatestApprovedRematchIndex = (
  inviteData: RematchInviteData | null | undefined,
): number => {
  const { host, count } = approvedPrefix(inviteData);
  return host[count - 1] ?? 0;
};

function nextProposalIndex(
  own: readonly number[],
  other: readonly number[],
  approved: number,
): number | null {
  if (own.length !== approved) return null;
  const next = (own[approved - 1] ?? 0) + 1;
  if (!Number.isSafeInteger(next)) return null;
  if (other.length === approved) return next;
  return other.length === approved + 1 && other[approved] === next
    ? next
    : null;
}

const getNextRematchProposalIndex = (
  inviteData: RematchInviteData,
  role: "guest" | "host",
): number | null => {
  if (rematchSeriesEnded(inviteData)) return null;
  const { host, guest, count } = approvedPrefix(inviteData);
  return role === "host"
    ? nextProposalIndex(host, guest, count)
    : nextProposalIndex(guest, host, count);
};

export function isPendingRematchForActor(
  invite: RematchInviteData & { hostId: string; guestId: string | null },
  actorUid: string,
  inviteId: string,
  matchId: string,
): boolean {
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

const selectInviteMatch = (
  inviteId: string,
  inviteData: RematchInviteData & { hostId: string; guestId: string | null },
  actorUid: string | null,
  options: { preferApproved?: boolean } = {},
): { matchId: string; hasPendingProposal: boolean } => {
  const { host, guest, count } = approvedPrefix(inviteData);
  let pending: number | null = null;
  if (!options.preferApproved && !rematchSeriesEnded(inviteData) && actorUid) {
    if (inviteData?.hostId === actorUid && host.length > count)
      pending = nextProposalIndex(guest, host, count);
    else if (inviteData?.guestId === actorUid && guest.length > count)
      pending = nextProposalIndex(host, guest, count);
  }
  const index = pending ?? host[count - 1] ?? 0;
  return {
    matchId: index > 0 ? `${inviteId}${index}` : inviteId,
    hasPendingProposal: pending !== null,
  };
};

const deriveLatestMatchId = (
  inviteId: string,
  inviteData: RematchInviteData | null | undefined,
  latestMatchIdHint?: unknown,
): string => {
  const hintedIndex = getHintMatchIndex(inviteId, latestMatchIdHint);
  const maxIndex = getLatestRematchIndex(inviteData, hintedIndex);
  return maxIndex > 0 ? `${inviteId}${maxIndex}` : inviteId;
};

export {
  parseRematchIndices,
  rematchSeriesEnded,
  inviteMatchesPlayers,
  createInviteCandidatesFromMatchId,
  parseInviteMatchIndex,
  getHintMatchIndex,
  getLatestRematchIndex,
  getApprovedRematchIndices,
  getLatestApprovedRematchIndex,
  getNextRematchProposalIndex,
  selectInviteMatch,
  deriveLatestMatchId,
};
