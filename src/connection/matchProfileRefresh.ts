import { isAutoInviteId } from "@mons/shared/ids";
import type { MatchRatingStats } from "@mons/shared/ratings";
import {
  applyRating,
  captureRatingRead,
  getNewerRating,
  hasNewerCounters,
  isNewerRating,
  notifyRatingListeners,
  profileRatingSnapshot,
  rememberServerRating,
  subscribeToRatings,
} from "../utils/playerRatings";
import type { PlayerProfile } from "./connectionModels";
import type { LiveMatchBoard } from "./liveMatchBoard";
import type { LiveMatchTransport } from "./liveMatchTransport";

type RatingSession = {
  readonly transport: LiveMatchTransport;
  readonly board: Pick<LiveMatchBoard, "confirmOpponentProfile">;
};

const refreshDelays = [500, 1_500, 4_000];

type ProfileStats = Pick<PlayerProfile, keyof MatchRatingStats>;
type RatingUpdate = Required<MatchRatingStats>;

const ratingFields = ["rating", "nonce", "totalManaPoints", "win"] as const;

function hasConflictingStats(a: ProfileStats, b: ProfileStats) {
  return ratingFields.some(
    (key) => a[key] !== undefined && b[key] !== undefined && a[key] !== b[key],
  );
}

function needsRatingRetry(
  before: ProfileStats | undefined,
  after: PlayerProfile | undefined,
  confirmed: MatchRatingStats,
) {
  if (after?.id !== confirmed.id) return false;
  if (hasNewerCounters(after, confirmed)) return true;
  if (
    after.profileRevision !== undefined &&
    confirmed.profileRevision !== undefined
  )
    return after.profileRevision > confirmed.profileRevision;
  return (
    before?.id === confirmed.id &&
    before !== after &&
    !hasNewerCounters(confirmed, after) &&
    hasConflictingStats(before, after) &&
    hasConflictingStats(after, confirmed)
  );
}

export function refreshMatchProfiles(
  session: RatingSession,
  opponentUid: string,
  ratingProfile: () => PlayerProfile | undefined,
) {
  const { context, services } = session.transport;
  const { actorUid: uid, inviteId, matchId, loginUid } = context;
  if (!uid || !opponentUid || !isAutoInviteId(inviteId)) return;
  const isLinkedActor = uid !== loginUid;
  const { storage, sessionAuth, profilesForUids: profiles } = services;
  const user = sessionAuth.currentUser;
  const profileId = ratingProfile()?.id;
  if (!profileId) return "awaiting-profile" as const;
  const current = (owner = session, verified = ratingProfile) => {
    if (
      !owner.transport.isActive() ||
      sessionAuth.currentUser !== user ||
      verified()?.id !== profileId
    )
      return false;
    try {
      return storage.getProfileId("") === profileId;
    } catch {
      return false;
    }
  };

  let attempt = 0;
  let opponentId: string | undefined;
  let duringRead: { owner?: RatingUpdate; opponent?: RatingUpdate } | undefined;
  let unsubscribe: (() => void) | undefined;
  let dueAt: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const observer = {
    stop() {
      if (timer !== undefined) services.clearTimer(timer);
      timer = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
    },
  };

  const updateProfiles = (stats: MatchRatingStats, ...keys: string[]) => {
    for (const key of keys) {
      const profile = profiles[key];
      if (
        profile?.id === stats.id &&
        (profile.profileRevision !== stats.profileRevision ||
          ratingFields.some((field) => profile[field] !== stats[field]))
      )
        profiles[key] = applyRating(profile, stats);
    }
  };

  const updateOwner = (mine: MatchRatingStats, previousRating?: number) => {
    const rating = storage.getPlayerRating(1500);
    const nonce = storage.getPlayerNonce(-1);
    const mana = storage.getPlayerTotalManaPoints(0);
    const stored = storage.getPlayerRatingSnapshot();
    if (mine.nonce < nonce || mine.totalManaPoints < mana) return false;
    if (stored?.id === mine.id && mine.profileRevision !== undefined) {
      if (stored.profileRevision > mine.profileRevision) return false;
    } else if (
      previousRating !== undefined &&
      rating !== previousRating &&
      rating !== mine.rating &&
      mine.nonce === nonce &&
      mine.totalManaPoints === mana
    ) {
      return false;
    }

    updateProfiles(mine, uid, loginUid);
    try {
      const changedStats =
        rating !== mine.rating ||
        nonce !== mine.nonce ||
        mana !== mine.totalManaPoints;
      if (changedStats) {
        storage.setPlayerRating(mine.rating);
        storage.setPlayerNonce(mine.nonce);
        storage.setPlayerTotalManaPoints(mine.totalManaPoints);
      }
      if (changedStats || stored?.profileRevision !== mine.profileRevision)
        storage.setPlayerRatingSnapshot(profileRatingSnapshot(mine));
    } catch {}
    return true;
  };

  const displayRating = (stats: MatchRatingStats) => {
    if (stats.id === profileId) {
      if (
        isLinkedActor &&
        needsRatingRetry(undefined, profiles[loginUid], stats)
      )
        return;
      if (!updateOwner(stats)) return;
    } else updateProfiles(stats, opponentUid);
    services.refreshPlayerRatings(stats);
  };

  const onRating = (stats: RatingUpdate) => {
    const own = stats.id === profileId;
    const profile = profiles[own ? uid : opponentUid];
    if ((!own && stats.id !== (opponentId ?? profile?.id)) || !current())
      return;
    if (profile && !isNewerRating(stats, profile)) return;
    if (duringRead) duringRead[own ? "owner" : "opponent"] = stats;
    else displayRating(stats);
  };

  const read = async () => {
    if (!current()) return false;
    const initialActor = profiles[uid];
    const initialOpponent = profiles[opponentUid];
    if (initialOpponent?.id === profileId) return false;
    if (initialActor && initialActor.id !== profileId) return isLinkedActor;

    const initialAlias = profiles[loginUid];
    const rating = storage.getPlayerRating(1500);
    const poll = captureRatingRead(storage.getPlayerRatingSnapshot(), () =>
      ratingProfile(),
    );
    duringRead = {};
    const result = await services.readMatchRatingsViaApi(
      { inviteId, matchId, playerId: uid, opponentId: opponentUid },
      session.transport.tokenProvider(),
    );
    if (!current()) return false;
    if (result.state === "pending") return true;
    if (!result.player || !result.opponent) return false;
    const { value: mine, fromVerified } = poll.reconcile(
      result.player,
      storage.getPlayerRatingSnapshot(),
    );
    const { value: theirs } = poll.reconcile(result.opponent);
    const actor = profiles[uid];
    const opponent = profiles[opponentUid];
    const alias = profiles[loginUid];
    if (
      mine.id !== profileId ||
      theirs.id === mine.id ||
      (initialAlias !== alias && alias?.id !== profileId)
    )
      return false;
    if (actor && actor.id !== profileId) return isLinkedActor;

    if (needsRatingRetry(initialOpponent, opponent, theirs)) return true;
    const keepVerified = fromVerified && mine.profileRevision === undefined;
    if (!keepVerified) {
      if (
        needsRatingRetry(initialActor, actor, mine) ||
        (isLinkedActor && needsRatingRetry(initialAlias, alias, mine)) ||
        !updateOwner(mine, rating)
      )
        return true;
      rememberServerRating(result.player, mine, ratingProfile());
    }
    updateProfiles(theirs, opponentUid);
    opponentId = theirs.id;
    rememberServerRating(result.opponent, theirs);
    duringRead = undefined;
    if (keepVerified) services.refreshPlayerRatings(theirs);
    else services.refreshPlayerRatings(mine, theirs);
    session.board.confirmOpponentProfile(opponentUid, theirs.id, current);
    return false;
  };

  function refreshLatest(key: string, deferred?: RatingUpdate) {
    const own = key === uid;
    const profile = profiles[key] ?? (own ? ratingProfile() : undefined);
    if (!profile || (own ? profile.id !== profileId : profile.id === profileId))
      return;
    const saved = own ? storage.getPlayerRatingSnapshot() : null;
    const alias = profiles[loginUid];
    const syncOwner =
      own &&
      (saved?.profileRevision !== profile.profileRevision ||
        (alias?.id === profile.id &&
          alias.profileRevision !== profile.profileRevision));
    const latest =
      getNewerRating(profile, saved) ??
      (syncOwner ? profileRatingSnapshot(profile) : null);
    if (latest?.profileRevision !== undefined) {
      displayRating(latest);
      if (
        latest === saved &&
        saved.profileRevision !== deferred?.profileRevision
      )
        notifyRatingListeners(saved, onRating);
    } else if (
      deferred?.id === profile.id &&
      deferred.profileRevision === profile.profileRevision
    ) {
      displayRating(deferred);
    }
  }

  const finishRead = (retry: boolean) => {
    const updates = duringRead;
    duringRead = undefined;
    if (updates && current()) {
      const exhausted = attempt === refreshDelays.length;
      if (updates.owner || exhausted) refreshLatest(uid, updates.owner);
      if (updates.opponent || exhausted)
        refreshLatest(opponentUid, updates.opponent);
    }
    if (retry) schedule();
  };

  function arm(delay: number) {
    dueAt = Date.now() + delay;
    timer = services.setTimer(() => {
      timer = undefined;
      dueAt = undefined;
      void read().then(finishRead, () => finishRead(true));
    }, delay);
  }

  function schedule() {
    const delay = refreshDelays[attempt++];
    if (delay !== undefined && !opponentId && current()) arm(delay);
  }

  function attach(next: RatingSession, verified: typeof ratingProfile) {
    if (!current(next, verified) || !next.transport.track(observer))
      return false;
    if (next.board !== session.board) opponentId = undefined;
    session = next;
    ratingProfile = verified;
    unsubscribe = subscribeToRatings(onRating);
    if (dueAt !== undefined) arm(Math.max(0, dueAt - Date.now()));
    return true;
  }

  if (!attach(session, ratingProfile)) return;
  schedule();
  return { resume: attach, stop: () => session.transport.stop(observer) };
}
