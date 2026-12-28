import type { ProfileAppearance } from "@mons/shared/appearance";
import type { MatchRatingStats } from "@mons/shared/ratings";
import type { PlayerProfile } from "../connection/connectionModels";

type Profile = Pick<PlayerProfile, keyof MatchRatingStats>;
type Snapshot = Required<MatchRatingStats>;
type RatingListener = (stats: Snapshot) => void;
type Read = {
  order: number;
  knownRevision: number;
  presentationOrder?: number;
  presentationRevision?: number;
};

const ratings = new Map<string, MatchRatingStats>();
const listeners = new Set<RatingListener>();
let reads = new WeakMap<Profile, Read>();
let sequence = 0;

export function resetRatings() {
  ratings.clear();
  reads = new WeakMap();
}

export function subscribeToRatings(listener: RatingListener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function hasNewerCounters(a: Profile, b: Profile) {
  return (
    (a.nonce ?? -1) > (b.nonce ?? -1) ||
    (a.totalManaPoints ?? 0) > (b.totalManaPoints ?? 0)
  );
}

function statsOf(
  profile: Profile,
  win = profile.win,
): MatchRatingStats | undefined {
  const { id, rating, nonce, totalManaPoints, profileRevision } = profile;
  if (
    rating === undefined ||
    nonce === undefined ||
    totalManaPoints === undefined ||
    win === undefined
  )
    return;
  return {
    id,
    rating,
    nonce,
    totalManaPoints,
    win,
    ...(profileRevision !== undefined && { profileRevision }),
  };
}

export function profileRatingSnapshot(profile: Profile): Snapshot | null {
  const stats = statsOf(profile);
  return stats?.profileRevision === undefined
    ? null
    : { ...stats, profileRevision: stats.profileRevision };
}

function order(profile: Profile) {
  return reads.get(profile)?.order ?? 0;
}

export function nextProfileOrder() {
  return ++sequence;
}

export function presentationOrder(profile: Profile) {
  const read = reads.get(profile);
  return read?.presentationOrder ?? read?.order ?? 0;
}

// A rating overlay can replace profileRevision without changing the appearance.
export function presentationRevision(profile: Profile) {
  return (
    reads.get(profile)?.presentationRevision ?? profile.profileRevision ?? 0
  );
}

// A cosmetic acknowledgement advances appearance without certifying rating data.
export function recordPresentationWrite(
  profile: PlayerProfile,
  revision?: number,
) {
  const read = reads.get(profile);
  reads.set(profile, {
    order: read?.order ?? 0,
    knownRevision: read?.knownRevision ?? 0,
    presentationOrder: nextProfileOrder(),
    presentationRevision: revision ?? presentationRevision(profile),
  });
}

export function hasNewerPresentation(next: Profile, current: Profile) {
  if (next.id !== current.id) return false;
  const incoming = presentationRevision(next);
  const existing = presentationRevision(current);
  const nextOrder = presentationOrder(next);
  const currentOrder = presentationOrder(current);
  // Only legacy responses need the order in which reads began.
  if ((!incoming || !existing) && (nextOrder || currentOrder))
    return nextOrder > currentOrder;
  return incoming > existing;
}

export function profilePresentation(
  source: PlayerProfile,
): ProfileAppearance & Pick<PlayerProfile, "username"> {
  return {
    username: source.username,
    emoji: source.emoji,
    aura: source.aura,
    cardBackgroundId: source.cardBackgroundId,
    cardSubtitleId: source.cardSubtitleId,
    cardStickers: source.cardStickers,
    profileCounter: source.profileCounter,
    profileMons: source.profileMons,
  };
}

export function mergeProfilePresentation<T extends PlayerProfile>(
  profile: T,
  source: PlayerProfile = profile,
): T {
  const merged =
    source === profile
      ? { ...profile }
      : { ...profile, ...profilePresentation(source) };
  const read = reads.get(profile);
  const nextOrder = presentationOrder(source);
  if (read || nextOrder || presentationRevision(source))
    reads.set(merged, {
      order: read?.order ?? 0,
      knownRevision: read?.knownRevision ?? 0,
      presentationOrder: nextOrder,
      presentationRevision: presentationRevision(source),
    });
  return merged;
}

function confirmsRating(next: Profile, cached: Profile) {
  return (
    next.profileRevision !== undefined &&
    cached.profileRevision !== undefined &&
    next.rating === cached.rating &&
    next.nonce === cached.nonce &&
    next.totalManaPoints === cached.totalManaPoints &&
    next.win === cached.win
  );
}

export function isNewerRating(next: Profile, current: Profile) {
  if (next.id !== current.id || hasNewerCounters(current, next)) return false;
  const incoming = next.profileRevision;
  const existing = current.profileRevision;
  if (incoming !== undefined && existing !== undefined)
    return (
      incoming > existing ||
      (incoming === existing &&
        current.win === undefined &&
        next.win !== undefined)
    );
  if (hasNewerCounters(next, current)) return true;
  // An unversioned response supersedes revisions already seen when its request began.
  if (
    existing !== undefined &&
    existing <= (reads.get(next)?.knownRevision ?? 0)
  )
    return true;
  if (
    incoming !== undefined &&
    incoming <= (reads.get(current)?.knownRevision ?? 0)
  )
    return false;
  return order(next) > order(current);
}

export function observeLocalRating<T extends Profile>(
  stats: T,
  source?: Profile,
): T {
  if (!reads.has(stats))
    reads.set(
      stats,
      (source && reads.get(source)) ?? { order: ++sequence, knownRevision: 0 },
    );
  return stats;
}

export function getServerRating(id: string) {
  return ratings.get(id);
}

export function getNewerRating(profile: Profile, saved?: Snapshot | null) {
  const server = getServerRating(profile.id);
  const latest = server && isNewerRating(server, profile) ? server : profile;
  if (saved?.id === profile.id && !hasNewerCounters(latest, saved)) {
    const known =
      latest.profileRevision ?? reads.get(latest)?.knownRevision ?? 0;
    if (
      hasNewerCounters(saved, latest) ||
      (saved.profileRevision > known &&
        server?.profileRevision !== saved.profileRevision)
    )
      return saved;
  }
  return latest === profile ? undefined : server;
}

export function applyRating<T extends Profile>(
  profile: T,
  stats: MatchRatingStats,
): T {
  const result = { ...profile, ...statsOf(stats) };
  if (stats.profileRevision === undefined) delete result.profileRevision;
  const read = reads.get(profile);
  if (read) reads.set(result, read);
  return result;
}

export function withLatestRatings<T extends Profile>(
  profile: T,
  saved?: Snapshot | null,
): T {
  if (profile.profileRevision === undefined && !reads.has(profile))
    return profile;
  const latest = getNewerRating(profile, saved);
  return latest ? applyRating(profile, latest) : profile;
}

export function rememberServerRating(
  received: MatchRatingStats,
  shown: MatchRatingStats = received,
  verified?: Profile,
) {
  if (
    received.profileRevision !== undefined &&
    shown.profileRevision === undefined
  )
    return;
  const stats = statsOf(received);
  if (!stats || stats.id !== shown.id) return;
  const previous = ratings.get(stats.id);
  const request = reads.get(received) ?? {
    order: ++sequence,
    knownRevision: 0,
  };
  const read =
    previous?.profileRevision !== undefined &&
    stats.profileRevision !== undefined &&
    stats.profileRevision > previous.profileRevision
      ? { ...request, order: Math.max(request.order, order(previous)) }
      : request;
  reads.set(stats, read);
  let displayed: Profile | undefined = previous;
  if (!previous || isNewerRating(stats, previous)) ratings.set(stats.id, stats);
  else if (order(previous) < read.order && confirmsRating(stats, previous)) {
    if (verified && isNewerRating(verified, previous)) displayed = verified;
    reads.set(previous, read);
  }

  const update = profileRatingSnapshot(shown);
  if (!update) return;
  reads.set(update, read);
  if (displayed && !isNewerRating(update, displayed)) return;
  notifyRatingListeners(update);
}

export function notifyRatingListeners(
  update: Snapshot,
  source?: RatingListener,
) {
  for (const listener of listeners) {
    if (listener === source) continue;
    try {
      listener(update);
    } catch (error) {
      console.error("Failed to display a rating update:", error);
    }
  }
}

export function captureRatingRead(
  saved?: Snapshot | null,
  verified?: () => Profile | undefined,
) {
  const startedAt = nextProfileOrder();
  const knownRatings = new Map(ratings);
  function reconcile<T extends Profile>(profile: T, stored?: Snapshot | null) {
    if (order(profile) > startedAt)
      return { value: withLatestRatings(profile, stored), fromVerified: false };
    const previous = knownRatings.get(profile.id);
    const knownRevision = Math.max(
      saved?.id === profile.id ? saved.profileRevision : 0,
      previous && !hasNewerCounters(profile, previous)
        ? (previous.profileRevision ?? 0)
        : 0,
    );
    const revision = presentationRevision(profile);
    reads.set(profile, {
      order: startedAt,
      knownRevision,
      presentationRevision: revision,
    });
    const owner = verified?.();
    const cached = owner?.id === profile.id && getNewerRating(profile);
    const candidate =
      cached && !confirmsRating(profile, cached) ? cached : profile;
    const local =
      owner &&
      isNewerRating(owner, candidate) &&
      statsOf(owner, owner.win ?? candidate.win);
    let current = profile;
    if (local) {
      current = applyRating(profile, local);
      const read = reads.get(owner);
      if (read)
        reads.set(current, {
          ...read,
          presentationOrder: startedAt,
          presentationRevision: revision,
        });
    }
    const latest = getNewerRating(current, stored);
    if (
      profile.profileRevision !== undefined &&
      latest?.profileRevision !== undefined &&
      isNewerRating(profile, latest)
    )
      return { value: profile, fromVerified: false };
    if (local && owner.win === undefined) delete current.profileRevision;
    return {
      value: latest ? applyRating(current, latest) : current,
      fromVerified: !!local && !latest,
    };
  }
  return {
    predatesPresentation: (identity: Profile) =>
      presentationOrder(identity) > startedAt,
    reconcile,
    publish<T extends MatchRatingStats>(profile: T, stored?: Snapshot | null) {
      const { value } = reconcile(profile, stored);
      rememberServerRating(profile, value, verified?.());
      return value;
    },
  };
}
