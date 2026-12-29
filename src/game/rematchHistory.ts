import {
  MAX_MATCH_SCORE_BATCH,
  type ReadMatchScoresResponse,
} from "@mons/shared/game-sessions";
import type { HistoricalMatchPair } from "../connection/connectionModels";
import type { GameConnectionPort } from "./gameConnectionPort";

export const HISTORICAL_MATCH_RETRY_DELAY_MS = 250;
const MISS_COOLDOWN_MS = 3000;

export type RematchHistoryScore = Omit<
  ReadMatchScoresResponse["scores"][number],
  "matchId"
>;

export function rematchScoresDiffer(
  a: RematchHistoryScore | undefined,
  b: RematchHistoryScore | undefined,
): boolean {
  return (
    a?.white !== b?.white ||
    a?.black !== b?.black ||
    a?.hostColor !== b?.hostColor
  );
}

type Guard = () => boolean;
type Read<T> = { isCurrent: Guard; promise: Promise<T> };
type Round = {
  id: string;
  seed?: { pair: HistoricalMatchPair | null; score: RematchHistoryScore };
  confirmed?: {
    order: number;
    score: RematchHistoryScore;
    pair: HistoricalMatchPair | null;
  };
  historyDue: number;
  scoreDue: number;
  loading?: Read<HistoricalMatchPair | null>;
  pending?: Read<boolean>;
  batch?: { order: number; done: Promise<void> };
};

type RematchHistoryDependencies = {
  loadMatchPair: (matchId: string) => Promise<HistoricalMatchPair | null>;
  loadScores: GameConnectionPort["loadHistoricalMatchScores"];
  scoreFromPair: (pair: HistoricalMatchPair) => RematchHistoryScore | null;
  getSelectedScore: (matchId: string) => RematchHistoryScore | undefined;
  onArchiveScoreChanged: () => void;
  createSessionGuard: () => Guard;
  setTimeout: (callback: () => void, delay: number) => number;
  clearTimeout: (timeoutId: number) => void;
  now?: () => number;
};

type ArchiveRefreshOptions = {
  isCurrent: Guard;
  onRefresh: (pair: HistoricalMatchPair) => void;
  onError: (error: unknown) => void;
};

export function createRematchHistory(dependencies: RematchHistoryDependencies) {
  const now = dependencies.now ?? Date.now;
  const rounds = new Map<string, Round>();
  const refreshTimeouts = new Set<number>();
  const batches = new Set<Promise<void>>();
  let generation = 0;
  let sequence = 0;

  function getRound(id: string): Round {
    const existing = rounds.get(id);
    if (existing) return existing;
    const value = { id, historyDue: 0, scoreDue: 0 };
    rounds.set(id, value);
    return value;
  }

  function createGuard() {
    const expected = generation;
    const current = dependencies.createSessionGuard();
    return () => generation === expected && current();
  }

  function replay(pair: HistoricalMatchPair) {
    try {
      return dependencies.scoreFromPair(pair);
    } catch {
      return null;
    }
  }

  function confirm(
    round: Round,
    order: number,
    score: RematchHistoryScore,
    pair: HistoricalMatchPair | null,
  ) {
    const previous =
      round.confirmed?.score ??
      dependencies.getSelectedScore(round.id) ??
      round.seed?.score;
    round.confirmed = {
      order: Math.max(order, round.confirmed?.order ?? 0),
      score,
      pair,
    };
    round.historyDue = 0;
    delete round.pending;
    delete round.batch;
    if (pair) delete round.seed;
    return rematchScoresDiffer(previous, score);
  }

  function seedProvisional(
    id: string,
    source: HistoricalMatchPair | null,
    score: RematchHistoryScore,
  ) {
    const round = getRound(id);
    if (round.confirmed?.pair) return;
    const pair =
      source?.matchId === id && source.hostMatch && source.guestMatch
        ? source
        : null;
    const hostColor = score.hostColor ?? (pair && replay(pair)?.hostColor);
    round.seed = { pair, score: hostColor ? { ...score, hostColor } : score };
    round.scoreDue = 0;
    if (pair) round.historyDue = 0;
    delete round.pending;
    delete round.batch;
  }

  async function readArchive(round: Round, current: Guard) {
    const order = ++sequence;
    const before = round.confirmed;
    const pair = await dependencies.loadMatchPair(round.id).catch(() => null);
    // Only a batch dispatched after this request can supersede its result.
    if (pair && current() && round.batch && round.batch.order > order)
      await round.batch.done;
    if (!current()) return null;
    const latest = round.confirmed;
    if (latest && latest.order > order && latest.pair) return latest.pair;
    const score = pair && replay(pair);
    if (pair && score) {
      if (
        latest &&
        latest.order > order &&
        rematchScoresDiffer(latest.score, score)
      )
        return null;
      if (confirm(round, order, score, pair))
        dependencies.onArchiveScoreChanged();
      return pair;
    }
    if (latest?.pair) return latest.pair;
    if (before === latest) round.historyDue = now() + MISS_COOLDOWN_MS;
    return round.seed?.pair ?? null;
  }

  async function load(id: string, options?: { forceRefresh?: boolean }) {
    const round = getRound(id);
    const isCurrent = createGuard();
    if (options?.forceRefresh) return readArchive(round, isCurrent);
    if (round.confirmed?.pair) return round.confirmed.pair;
    if (round.historyDue > now()) return round.seed?.pair ?? null;
    if (round.seed?.pair) return readArchive(round, isCurrent);
    if (round.loading?.isCurrent()) return round.loading.promise;
    const promise = readArchive(round, isCurrent);
    round.loading = { isCurrent, promise };
    try {
      return await promise;
    } finally {
      if (round.loading?.promise === promise) delete round.loading;
    }
  }

  function refreshArchive(id: string, options: ArchiveRefreshOptions) {
    const round = getRound(id);
    if (!round.seed?.pair) return;
    const guard = createGuard();
    const current = () => guard() && options.isCurrent();
    function schedule(delay: number) {
      const timer = dependencies.setTimeout(async () => {
        refreshTimeouts.delete(timer);
        if (!current()) return;
        try {
          const pair = await readArchive(round, guard);
          if (!current()) return;
          if (round.seed?.pair) schedule(MISS_COOLDOWN_MS);
          else if (pair) options.onRefresh(pair);
        } catch (error) {
          options.onError(error);
        }
      }, delay);
      refreshTimeouts.add(timer);
    }
    schedule(HISTORICAL_MATCH_RETRY_DELAY_MS);
  }

  async function readBatch(
    group: Round[],
    job: Read<boolean>,
    onChange: () => void,
  ) {
    const order = ++sequence;
    const done = dependencies
      .loadScores(group.map((round) => round.id))
      .catch(() => [])
      .then((rows) => {
        if (!job.isCurrent()) return;
        const results = new Map(
          rows.map(({ matchId, ...score }) => [matchId, score]),
        );
        let changed = false;
        for (const round of group) {
          if (round.pending !== job) continue;
          delete round.pending;
          delete round.batch;
          const score = results.get(round.id);
          if (score) {
            if (confirm(round, order, score, null)) changed = true;
          } else {
            round.scoreDue = now() + MISS_COOLDOWN_MS;
          }
        }
        if (changed) onChange();
      });
    for (const round of group) round.batch = { order, done };
    batches.add(done);
    await done.finally(() => batches.delete(done));
  }

  function prefetchScores(
    activeId: string | null,
    ids: readonly string[],
    onScoreChanged: () => void,
  ) {
    const isCurrent = createGuard();
    if (!isCurrent()) return Promise.resolve(false);
    const requests = new Set<Promise<boolean>>();
    const queue: Round[] = [];
    for (const id of new Set(ids)) {
      if (!id || id === activeId) continue;
      const round = getRound(id);
      if (round.pending?.isCurrent()) requests.add(round.pending.promise);
      else if (!round.confirmed && round.scoreDue <= now()) queue.push(round);
    }
    if (queue.length) {
      let changed = false;
      let index = 0;
      const notify = () => {
        changed = true;
        onScoreChanged();
      };
      async function worker() {
        while (isCurrent() && index < queue.length) {
          if (batches.size >= 2) {
            await Promise.race(batches);
            continue;
          }
          const group: Round[] = [];
          while (index < queue.length && group.length < MAX_MATCH_SCORE_BATCH) {
            const round = queue[index++]!;
            if (round.pending === job) group.push(round);
          }
          if (group.length) await readBatch(group, job, notify);
        }
      }
      const job = { isCurrent, promise: Promise.resolve(false) };
      for (const round of queue) round.pending = job;
      job.promise = Promise.all([worker(), worker()]).then(
        () => isCurrent() && changed,
      );
      requests.add(job.promise);
    }
    if (requests.size === 1) return requests.values().next().value!;
    return Promise.all(requests).then(
      (results) => isCurrent() && results.some(Boolean),
    );
  }

  function scoreRetryDelay(ids: readonly string[]) {
    let due: number | null = null;
    for (const id of ids) {
      const round = rounds.get(id);
      if (round && !round.confirmed) due = Math.max(due ?? 0, round.scoreDue);
    }
    return due === null ? null : Math.max(0, due - now());
  }

  return {
    load,
    refreshArchive,
    seedProvisional,
    prefetchScores,
    scoreRetryDelay,
    getCachedPair: (id: string) =>
      rounds.get(id)?.confirmed?.pair ?? rounds.get(id)?.seed?.pair ?? null,
    isProvisional: (id: string) => !!rounds.get(id)?.seed?.pair,
    hasRecentMiss: (id: string) => (rounds.get(id)?.historyDue ?? 0) > now(),
    getScore: (id: string) =>
      rounds.get(id)?.confirmed?.score ?? rounds.get(id)?.seed?.score,
    getConfirmedScore: (id: string) => rounds.get(id)?.confirmed?.score,
    needsScoreRetry: (id: string) => !rounds.get(id)?.confirmed,
    setScore: (id: string, score: RematchHistoryScore) =>
      confirm(getRound(id), ++sequence, score, null),
    deleteScore: (id: string) => rounds.delete(id),
    reset() {
      generation++;
      rounds.clear();
      refreshTimeouts.forEach(dependencies.clearTimeout);
      refreshTimeouts.clear();
    },
  };
}
