import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { createEmptyMaterials } from "@mons/shared/mining";
import type { MatchRatingStats } from "@mons/shared/ratings";
import type { PlayerProfile } from "../connection/connectionModels";
import { flushDeferredProfilePresentation } from "../connection/deferredProfilePresentation";
import {
  getOwnProfilePresentation,
  subscribeOwnProfilePresentation,
} from "../connection/ownProfileStore";
import { resolveENS } from "../utils/ensResolver";
import { getStashedPlayerProfile } from "../utils/playerMetadata";
import {
  getNewerRating,
  observeLocalRating,
  subscribeToRatings,
} from "../utils/playerRatings";
import { storage } from "../utils/storage";
import {
  leaderboardCache,
  type LeaderboardEntry,
  type LeaderboardType,
} from "./leaderboardCache";
import {
  createLeaderboardEntry,
  profilesToLeaderboardEntries,
} from "./leaderboardModels";
import type { ProfileClient } from "../connection/profileClient";

export type LeaderboardProps = {
  profileClient: Pick<ProfileClient, "getLeaderboard">;
  show: boolean;
  leaderboardType: LeaderboardType;
};

function localStats(
  id: string,
  source?: PlayerProfile | MatchRatingStats,
): MatchRatingStats {
  return {
    id,
    ...(source?.profileRevision !== undefined && {
      profileRevision: source.profileRevision,
    }),
    nonce: source?.nonce ?? storage.getPlayerNonce(-1),
    rating: source?.rating ?? storage.getPlayerRating(1500),
    win: source?.win ?? true,
    totalManaPoints:
      source?.totalManaPoints ?? storage.getPlayerTotalManaPoints(0),
  };
}

function localEntry(
  profile: PlayerProfile | undefined,
  stats: MatchRatingStats,
  cached?: LeaderboardEntry,
): LeaderboardEntry {
  const row = createLeaderboardEntry({
    ...stats,
    ...(getOwnProfilePresentation(stats.id) ?? {
      eth: profile?.eth ?? (storage.getEthAddress("") || null),
      sol: profile?.sol ?? (storage.getSolAddress("") || null),
      emoji: profile?.emoji ?? storage.getPlayerEmojiId(1),
      aura: profile?.aura ?? storage.getPlayerEmojiAura("none"),
      cardBackgroundId:
        profile?.cardBackgroundId ?? storage.getCardBackgroundId(30),
      cardSubtitleId: profile?.cardSubtitleId ?? storage.getCardSubtitleId(0),
      profileCounter:
        profile?.profileCounter ?? storage.getProfileCounter("gp"),
      profileMons: profile ? profile.profileMons : storage.getProfileMons(null),
      cardStickers: profile?.cardStickers ?? storage.getCardStickers({}),
      username: profile?.username ?? (storage.getUsername("") || null),
    }),
    ...(profile?.completedProblemIds === undefined
      ? {}
      : { completedProblemIds: profile.completedProblemIds }),
    ...(profile?.isTutorialCompleted === undefined
      ? {}
      : { isTutorialCompleted: profile.isTutorialCompleted }),
    mining: profile?.mining ?? {
      lastRockDate: storage.getMiningLastRockDate(null),
      materials: storage.getMiningMaterials(createEmptyMaterials()),
    },
  });
  row.isLocalFallback = true;
  if (row.eth && row.eth === cached?.eth) row.ensName = cached.ensName ?? null;
  return row;
}

export const useLeaderboard = ({
  profileClient,
  show,
  leaderboardType,
}: LeaderboardProps) => {
  const [data, setData] = useState<LeaderboardEntry[] | null>(
    () => leaderboardCache.get(leaderboardType) ?? null,
  );
  const [failedType, setFailedType] = useState<LeaderboardType | null>(null);
  const [attempt, retry] = useReducer((value: number) => value + 1, 0);
  const currentProfileId = storage.getProfileId("");
  const currentLoginId = storage.getLoginId("");
  const localRating = useRef<{
    profile: PlayerProfile | undefined;
    stats: MatchRatingStats;
  } | null>(null);

  const isCurrentPlayer = useCallback(
    (id: string) => {
      try {
        return (
          !!currentProfileId &&
          id === currentProfileId &&
          storage.getProfileId("") === id &&
          storage.getLoginId("") === currentLoginId
        );
      } catch {
        return false;
      }
    },
    [currentProfileId, currentLoginId],
  );

  const readLocalPlayer = useCallback(() => {
    const stashed = getStashedPlayerProfile(currentLoginId);
    const profile = stashed?.id === currentProfileId ? stashed : undefined;
    const saved = storage.getPlayerRatingSnapshot();
    const stats = localStats(currentProfileId, profile ?? saved ?? undefined);
    const previous = localRating.current;
    if (
      previous &&
      previous.profile === profile &&
      previous.stats.id === stats.id &&
      previous.stats.profileRevision === stats.profileRevision &&
      previous.stats.rating === stats.rating &&
      previous.stats.win === stats.win &&
      previous.stats.nonce === stats.nonce &&
      previous.stats.totalManaPoints === stats.totalManaPoints
    )
      return { ...previous, saved };
    localRating.current = {
      profile,
      stats: observeLocalRating(stats, profile),
    };
    return { ...localRating.current, saved };
  }, [currentLoginId, currentProfileId]);

  const currentEntry = useCallback(
    (cached?: LeaderboardEntry) => {
      if (!isCurrentPlayer(cached?.id ?? currentProfileId)) return null;
      flushDeferredProfilePresentation();
      const { profile, stats, saved } = readLocalPlayer();
      return localEntry(profile, getNewerRating(stats, saved) ?? stats, cached);
    },
    [currentProfileId, isCurrentPlayer, readLocalPlayer],
  );

  const refreshEntry = useCallback(
    (row: LeaderboardEntry) => {
      if (row.isLocalFallback) return currentEntry(row);
      const stats = getNewerRating(
        row.profile,
        isCurrentPlayer(row.id) ? storage.getPlayerRatingSnapshot() : null,
      );
      if (!stats) return row;
      const { profileRevision: _revision, ...profile } = row.profile;
      return {
        ...createLeaderboardEntry({ ...profile, ...stats }),
        ensName: row.ensName ?? null,
      };
    },
    [currentEntry, isCurrentPlayer],
  );

  const publish = useCallback(
    (rows: LeaderboardEntry[]) => {
      leaderboardCache.set(leaderboardType, rows);
      setData(rows);
    },
    [leaderboardType],
  );

  const refreshPlayer = useCallback(
    (id: string) => {
      const rows = leaderboardCache.get(leaderboardType);
      const cached = rows?.find((row) => row.id === id);
      if (!rows || !cached) return null;
      const next = refreshEntry(cached);
      if (next && next !== cached)
        publish(rows.map((row) => (row === cached ? next : row)));
      return next;
    },
    [leaderboardType, publish, refreshEntry],
  );

  useLayoutEffect(() => {
    localRating.current = null;
  }, [currentLoginId, currentProfileId]);

  useLayoutEffect(() => {
    const cached = leaderboardCache.get(leaderboardType);
    if (show && cached) publish(cached.map((row) => refreshEntry(row) ?? row));
    else setData(cached ?? null);
    if (!show) return;
    const stopRatings = subscribeToRatings(({ id }) => refreshPlayer(id));
    const stopProfile = subscribeOwnProfilePresentation((next) => {
      if (next?.id === currentProfileId) refreshPlayer(next.id);
    });
    return () => {
      stopRatings();
      stopProfile();
    };
  }, [
    show,
    leaderboardType,
    currentProfileId,
    refreshEntry,
    refreshPlayer,
    publish,
  ]);

  useEffect(() => {
    setFailedType(null);
    if (!show) return;
    let active = true;
    if (isCurrentPlayer(currentProfileId)) readLocalPlayer();

    profileClient
      .getLeaderboard(leaderboardType)
      .then((profiles) => {
        if (!active) return;
        const rows = profilesToLeaderboardEntries(profiles).map(
          (row) => refreshEntry(row) ?? row,
        );
        const own = currentEntry(
          leaderboardCache
            .get(leaderboardType)
            ?.find((row) => row.id === currentProfileId),
        );
        if (own && !rows.some((row) => row.id === own.id)) rows.push(own);
        publish(rows);

        rows.forEach((entry, index) => {
          if (!entry.eth || entry.username) return;
          void resolveENS(entry.eth).then((ensName) => {
            if (!active || !ensName) return;
            setData((previous) => {
              const row = previous?.[index];
              if (
                !active ||
                !previous ||
                row?.id !== entry.id ||
                row.eth !== entry.eth
              )
                return previous;
              const updated = [...previous];
              updated[index] = { ...row, ensName };
              leaderboardCache.set(leaderboardType, updated);
              return updated;
            });
          });
        });
      })
      .catch((error) => {
        if (!active) return;
        setFailedType(leaderboardType);
        console.error("Failed to fetch leaderboard data:", error);
      });
    return () => {
      active = false;
    };
  }, [
    show,
    leaderboardType,
    currentProfileId,
    currentEntry,
    isCurrentPlayer,
    readLocalPlayer,
    refreshEntry,
    publish,
    profileClient,
    attempt,
  ]);

  return {
    data,
    resolveCardEntry: (row: LeaderboardEntry) => refreshPlayer(row.id),
    currentProfileId,
    currentLoginId,
    retry: show && !data && failedType === leaderboardType ? retry : null,
  };
};
