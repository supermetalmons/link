import {
  MATCH_TIMER_DURATION_MS,
  MATCH_TIMER_DURATION_SECONDS,
  type MatchTimer,
  type RunningMatchTimer,
  matchTimersEqual,
  parseMatchTimer,
} from "@mons/shared/timers";
import {
  remainingTimerMs,
  type TimerInstant,
  type TimerTiming,
} from "./timerClock.ts";
import type { BoardViewMode } from "./gameControlsModel";

type TimerColor = "white" | "black";

const SERVER_GRACE_MS = 500;

export interface MatchTimerContext {
  isOnlineGame: boolean;
  isReconnect: boolean;
  didConnect: boolean;
  isWatchOnly: boolean;
  isGameOver: boolean;
  hasWinner: boolean;
  hasTimerWinner: boolean;
  isPlayerSideTurn: boolean;
  boardViewMode: BoardViewMode;
  turnNumber: number;
  activeColor: TimerColor | null;
  activeMatchId: string | null;
  fallbackMatchId: string | null;
}

interface MatchTimerRecord {
  color: TimerColor;
  timer: MatchTimer;
}

interface MatchTimerDependencies {
  getContext: () => MatchTimerContext;
  matchBelongsToCurrentInvite: (matchId: string) => boolean;
  now: () => number;
  monotonicNow: () => number;
  createSessionGuard: () => () => boolean;
  setTimeout: (
    callback: () => void,
    delay: number,
    guard?: () => boolean,
  ) => number;
  clearTimeout: (id: number) => void;
  showCountdown: (color: TimerColor, remainingSeconds: () => number) => void;
  hideCountdown: () => void;
  hideButtons: () => void;
  showProgress: (
    progress: number,
    duration: number,
    isActivationCooldown: boolean,
    timing: TimerTiming,
  ) => void;
  enableVictoryClaim: () => void;
  onTerminal: (onConnect: boolean, winnerColor: TimerColor) => void;
}

export const createMatchTimerController = (deps: MatchTimerDependencies) => {
  let matchId: string | null = null;
  let whiteStash: MatchTimer | null = null;
  let blackStash: MatchTimer | null = null;
  let pendingResolutionOnRestore: boolean | null = null;
  let cooldown: {
    matchId: string;
    turnNumber: number;
    startedAt: TimerInstant;
  } | null = null;
  let pendingClaim: { timeoutId: number; check(): void } | null = null;
  let countdown: {
    matchId: string | null;
    timer: RunningMatchTimer;
    deadline: TimerInstant;
  } | null = null;
  let commandGeneration = 0;

  const cancelVictoryClaim = () => {
    commandGeneration += 1;
    if (pendingClaim) deps.clearTimeout(pendingClaim.timeoutId);
    pendingClaim = null;
  };

  const clearCooldown = () => {
    cooldown = null;
    cancelVictoryClaim();
  };

  const reset = (nextMatchId: string | null) => {
    matchId = nextMatchId;
    whiteStash = null;
    blackStash = null;
    countdown = null;
    pendingResolutionOnRestore = null;
    clearCooldown();
  };

  const getMatchId = (preferredMatchId?: string | null): string | null => {
    if (preferredMatchId) {
      return preferredMatchId;
    }
    const context = deps.getContext();
    if (context.activeMatchId) {
      return context.activeMatchId;
    }
    if (matchId) {
      if (context.isOnlineGame && !deps.matchBelongsToCurrentInvite(matchId)) {
        return null;
      }
      return matchId;
    }
    return context.isOnlineGame ? null : context.fallbackMatchId;
  };

  function observeTimer(id: string | null, timer: RunningMatchTimer) {
    if (countdown?.matchId === id && matchTimersEqual(countdown.timer, timer))
      return countdown.deadline;

    const deadline = {
      wallMs: timer.deadlineAtMs,
      monotonicMs:
        deps.monotonicNow() + MATCH_TIMER_DURATION_MS + SERVER_GRACE_MS,
    };
    countdown = { matchId: id, timer, deadline };
    return deadline;
  }

  const setStash = (
    nextMatchId: string | null,
    color: TimerColor,
    timer: MatchTimer,
  ) => {
    if (matchId !== nextMatchId) {
      reset(nextMatchId);
    }
    if (
      timer.state === "running" &&
      timer.turnNumber === deps.getContext().turnNumber
    )
      observeTimer(nextMatchId, timer);
    if (color === "white") {
      whiteStash = timer;
    } else {
      blackStash = timer;
    }
  };

  const seed = (
    nextMatchId: string,
    records: readonly (MatchTimerRecord | null | undefined)[],
  ) => {
    if (matchId !== nextMatchId) {
      reset(nextMatchId);
    }
    for (const record of records) {
      if (record?.color === "white" && whiteStash === null) {
        setStash(nextMatchId, "white", record.timer);
      } else if (record?.color === "black" && blackStash === null) {
        setStash(nextMatchId, "black", record.timer);
      }
    }
  };

  const readClock = (): TimerInstant => ({
    wallMs: deps.now(),
    monotonicMs: deps.monotonicNow(),
  });

  const startCooldown = (nextMatchId: string) => {
    cooldown = {
      matchId: nextMatchId,
      turnNumber: deps.getContext().turnNumber,
      startedAt: readClock(),
    };
    return cooldown.startedAt;
  };

  const showCooldown = (startedAt: TimerInstant) =>
    deps.showProgress(0, MATCH_TIMER_DURATION_SECONDS, true, { startedAt });

  const restoreCooldown = (nextMatchId: string) => {
    showCooldown(
      cooldown?.matchId === nextMatchId &&
        cooldown.turnNumber === deps.getContext().turnNumber
        ? cooldown.startedAt
        : startCooldown(nextMatchId),
    );
  };

  const waitsForStashes = () => {
    const context = deps.getContext();
    return (
      (context.isWatchOnly || context.isReconnect) &&
      (blackStash === null || whiteStash === null)
    );
  };

  const syncTurnCooldown = (
    action: "clear" | "start" | "restore",
    preferredMatchId?: string,
  ) => {
    if (action === "clear") {
      clearCooldown();
      if (deps.getContext().boardViewMode === "activeLive") deps.hideButtons();
      return;
    }
    if (action === "restore" && waitsForStashes()) return;
    const id = getMatchId(preferredMatchId);
    if (id && action === "restore") {
      if (preferredMatchId) return restoreCooldown(id);
      return fallback(id, getStateFromStashes(id)?.timer);
    }
    const startedAt = id ? startCooldown(id) : readClock();
    if (deps.getContext().boardViewMode === "activeLive")
      showCooldown(startedAt);
  };

  const getStateFromStashes = (expectedMatchId: string | null) => {
    const context = deps.getContext();
    if (
      (context.isOnlineGame && !expectedMatchId) ||
      (expectedMatchId && matchId !== expectedMatchId) ||
      waitsForStashes()
    ) {
      return null;
    }
    if (!context.activeColor) return null;
    const white = { timer: whiteStash, color: "white" as const };
    const black = { timer: blackStash, color: "black" as const };
    const active = context.activeColor === "white" ? white : black;
    const inactive = context.activeColor === "white" ? black : white;
    return active.timer?.state === "finished" &&
      inactive.timer?.state === "idle"
      ? active
      : inactive;
  };

  const isLiveOpponentTurn = (id: string, turn: number) => {
    const context = deps.getContext();
    return (
      context.activeMatchId === id &&
      context.turnNumber === turn &&
      context.boardViewMode === "activeLive" &&
      context.isOnlineGame &&
      context.didConnect &&
      !context.isGameOver &&
      !context.hasWinner &&
      !context.hasTimerWinner &&
      !context.isWatchOnly &&
      !context.isPlayerSideTurn
    );
  };

  function scheduleVictoryClaim(
    id: string,
    turn: number,
    remainingMs: () => number,
  ) {
    const current = deps.createSessionGuard();
    const claim = {
      timeoutId: deps.setTimeout(check, remainingMs(), current),
      check,
    };
    pendingClaim = claim;
    function check() {
      if (pendingClaim !== claim) return;
      deps.clearTimeout(claim.timeoutId);
      pendingClaim = null;
      if (!current() || !isLiveOpponentTurn(id, turn)) return;
      const remaining = remainingMs();
      if (remaining <= 0) return deps.enableVictoryClaim();
      claim.timeoutId = deps.setTimeout(check, remaining, current);
      pendingClaim = claim;
    }
  }

  const showCountdown = (
    onConnect: boolean,
    timer: MatchTimer | null,
    color: TimerColor,
    duration?: number,
  ): boolean => {
    if (timer?.state === "finished") {
      clearCooldown();
      deps.onTerminal(onConnect, color);
      return true;
    }
    const context = deps.getContext();
    if (timer?.state !== "running" || context.isGameOver) {
      return false;
    }
    const parsedTimer = parseMatchTimer(timer);
    if (!parsedTimer || parsedTimer.turnNumber !== context.turnNumber) {
      return false;
    }
    clearCooldown();
    const claimMatchId = getMatchId();
    const deadline = observeTimer(claimMatchId, parsedTimer);
    const remainingMs = () => remainingTimerMs(deadline, readClock());
    const remainingSeconds = () =>
      Math.min(remainingMs(), duration ?? Infinity) / 1000;
    deps.showCountdown(color, remainingSeconds);
    const displayedContext = deps.getContext();
    if (!displayedContext.isWatchOnly && !displayedContext.isPlayerSideTurn) {
      deps.showProgress(
        Math.max(0, MATCH_TIMER_DURATION_SECONDS - remainingSeconds()),
        MATCH_TIMER_DURATION_SECONDS,
        false,
        { deadline },
      );
      if (claimMatchId !== null)
        scheduleVictoryClaim(claimMatchId, parsedTimer.turnNumber, remainingMs);
    }
    return true;
  };

  const restore = (): boolean => {
    const context = deps.getContext();
    if (context.boardViewMode !== "activeLive") {
      return false;
    }
    const state = getStateFromStashes(getMatchId());
    const restored = state
      ? showCountdown(
          pendingResolutionOnRestore ?? context.isReconnect,
          state.timer,
          state.color,
        )
      : false;
    pendingResolutionOnRestore = null;
    return restored;
  };

  const acceptStart = (
    id: string,
    color: TimerColor,
    timer: MatchTimer,
    duration: number,
  ) => {
    const stashed = color === "white" ? whiteStash : blackStash;
    if (id === matchId && stashed?.state === "finished") return;
    setStash(id, color, timer);
    if (deps.getContext().boardViewMode === "activeLive")
      showCountdown(false, timer, color, duration);
  };

  const hide = () => {
    clearCooldown();
    deps.hideButtons();
    deps.hideCountdown();
  };

  const fallback = (nextMatchId: string, timer: MatchTimer | null = null) => {
    const context = deps.getContext();
    if (
      context.isGameOver ||
      context.hasWinner ||
      context.hasTimerWinner ||
      context.isWatchOnly ||
      context.isPlayerSideTurn
    ) {
      hide();
      return;
    }
    if (timer !== null && timer.state !== "idle") {
      const previous = parseMatchTimer(timer);
      if (!previous || previous.turnNumber >= context.turnNumber) {
        hide();
        return;
      }
      cancelVictoryClaim();
      deps.hideCountdown();
    }
    restoreCooldown(nextMatchId);
  };

  const update = (
    onConnect: boolean,
    records: readonly MatchTimerRecord[],
    nextMatchId: string,
  ) => {
    commandGeneration += 1;
    for (const record of records) {
      setStash(nextMatchId, record.color, record.timer);
    }
    const context = deps.getContext();
    const state = getStateFromStashes(nextMatchId);
    if (!state) {
      if (context.boardViewMode === "activeLive" && !waitsForStashes()) {
        fallback(nextMatchId);
      }
      return false;
    }
    if (context.boardViewMode !== "activeLive") {
      if (state.timer?.state === "finished") {
        pendingResolutionOnRestore = onConnect;
        return true;
      }
      return false;
    }
    pendingResolutionOnRestore = null;
    if (!showCountdown(onConnect, state.timer, state.color)) {
      fallback(nextMatchId, state.timer);
    }
    return state.timer?.state === "finished";
  };

  const captureCommandRecovery = (id: string) => {
    const current = deps.createSessionGuard();
    const { turnNumber } = deps.getContext();
    const generation = ++commandGeneration;
    return () => {
      if (
        generation !== commandGeneration ||
        !current() ||
        !isLiveOpponentTurn(id, turnNumber)
      )
        return;
      update(false, [], id);
    };
  };

  return {
    acceptStart,
    captureCommandRecovery,
    recheckClaimDeadline: () => pendingClaim?.check(),
    reset,
    cancelVictoryClaim,
    clearCooldown,
    getMatchId,
    setStash,
    seed,
    syncTurnCooldown,
    startCooldown,
    restoreCooldown,
    waitsForStashes,
    showCountdown,
    restore,
    update,
  };
};
