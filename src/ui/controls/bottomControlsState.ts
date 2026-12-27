import {
  elapsedTimerMs,
  type TimerInstant,
  type TimerTiming,
} from "../../game/timerClock";
import { getTimerEnableDelayMs } from "./controlTiming";
import { PrimaryActionType, type PrimaryAction } from "./primaryAction";

export type TimerConfig = TimerTiming & {
  duration: number;
  progress: number;
};

type GameControlsConfirmation = "none" | "resign" | "timer" | "claim";

export type GameControlsState = {
  undo: { visible: boolean; enabled: boolean };
  automove: { visible: boolean; enabled: boolean };
  resignVisible: boolean;
  primaryAction: PrimaryAction;
  timer: {
    mode: "hidden" | "progressing" | "claim";
    config: TimerConfig;
    enableAfterMs: number | null;
    startEnabled: boolean;
    claimEnabled: boolean;
  };
  confirmation: GameControlsConfirmation;
};

export type GameControlsAction =
  | {
      type: "showTimerProgress";
      config: TimerConfig;
      enableWhenTargetReached: boolean;
    }
  | { type: "checkTimerDeadline"; now: TimerInstant }
  | { type: "disableTimer" }
  | { type: "showVictoryClaim" }
  | { type: "disableVictoryClaim" }
  | { type: "hideTimers" }
  | { type: "setConfirmation"; confirmation: GameControlsConfirmation };

export const createGameControlsState = (
  timerConfig: TimerConfig,
): GameControlsState => ({
  undo: { visible: false, enabled: false },
  automove: { visible: false, enabled: true },
  resignVisible: false,
  primaryAction: PrimaryActionType.None,
  timer: {
    mode: "hidden",
    config: { ...timerConfig },
    enableAfterMs: null,
    startEnabled: false,
    claimEnabled: true,
  },
  confirmation: "none",
});

const dismissTimerConfirmation = (
  confirmation: GameControlsConfirmation,
): GameControlsConfirmation => (confirmation === "resign" ? "resign" : "none");

export const gameControlsReducer = (
  state: GameControlsState,
  action: GameControlsAction,
): GameControlsState => {
  switch (action.type) {
    case "showTimerProgress": {
      const { duration, progress } = action.config;
      const delay =
        action.enableWhenTargetReached && "startedAt" in action.config
          ? getTimerEnableDelayMs(progress, duration)
          : null;
      return {
        ...state,
        undo: { ...state.undo, visible: false },
        automove: { ...state.automove, visible: false },
        timer: {
          ...state.timer,
          mode: "progressing",
          config: { ...action.config },
          enableAfterMs: delay === 0 ? null : delay,
          startEnabled: delay === 0,
        },
        confirmation: dismissTimerConfirmation(state.confirmation),
      };
    }
    case "checkTimerDeadline":
      return state.timer.mode === "progressing" &&
        state.timer.enableAfterMs !== null &&
        "startedAt" in state.timer.config &&
        elapsedTimerMs(state.timer.config.startedAt, action.now) >=
          state.timer.enableAfterMs
        ? {
            ...state,
            timer: { ...state.timer, enableAfterMs: null, startEnabled: true },
          }
        : state;
    case "disableTimer":
      return state.timer.startEnabled || state.timer.enableAfterMs !== null
        ? {
            ...state,
            timer: { ...state.timer, enableAfterMs: null, startEnabled: false },
          }
        : state;
    case "showVictoryClaim":
      if (
        !state.undo.visible &&
        !state.automove.visible &&
        state.timer.mode === "claim" &&
        state.timer.claimEnabled &&
        state.confirmation === dismissTimerConfirmation(state.confirmation)
      )
        return state;
      return {
        ...state,
        undo: { ...state.undo, visible: false },
        automove: { ...state.automove, visible: false },
        timer: {
          ...state.timer,
          mode: "claim",
          enableAfterMs: null,
          claimEnabled: true,
        },
        confirmation: dismissTimerConfirmation(state.confirmation),
      };
    case "disableVictoryClaim":
      return state.timer.claimEnabled
        ? { ...state, timer: { ...state.timer, claimEnabled: false } }
        : state;
    case "hideTimers":
      if (
        state.timer.mode === "hidden" &&
        !state.timer.startEnabled &&
        state.confirmation === dismissTimerConfirmation(state.confirmation)
      )
        return state;
      return {
        ...state,
        timer: {
          ...state.timer,
          mode: "hidden",
          enableAfterMs: null,
          startEnabled: false,
        },
        confirmation: dismissTimerConfirmation(state.confirmation),
      };
    case "setConfirmation":
      return state.confirmation === action.confirmation
        ? state
        : { ...state, confirmation: action.confirmation };
  }
};

export type AutomatchMode = "available" | "waiting" | "unavailable" | "hidden";

type AutomatchCancellation =
  | { status: "hidden" }
  | { status: "ready" | "pending"; selectedPending: boolean };

export const initialAutomatchCancellation: AutomatchCancellation = {
  status: "hidden",
};

export const automatchCancellationReducer = (
  state: AutomatchCancellation,
  action:
    | "reset"
    | "selectPending"
    | "revealCancel"
    | "requestCancellation"
    | "finishCancellation",
): AutomatchCancellation => {
  switch (action) {
    case "reset":
      return initialAutomatchCancellation;
    case "selectPending":
      return { status: "ready", selectedPending: true };
    case "revealCancel":
      if (state.status === "hidden")
        return { status: "ready", selectedPending: false };
      return state.selectedPending
        ? { ...state, selectedPending: false }
        : state;
    case "requestCancellation":
      return state.status === "ready" ? { ...state, status: "pending" } : state;
    case "finishCancellation":
      return state.status === "pending" ? { ...state, status: "ready" } : state;
  }
};

export function deriveAutomatchControls(
  mode: AutomatchMode,
  cancel: AutomatchCancellation,
) {
  const waiting =
    mode === "waiting" ||
    (cancel.status !== "hidden" && cancel.selectedPending);
  return {
    visible: waiting || mode === "available",
    enabled: !waiting && mode === "available",
    waiting,
    cancelVisible: waiting && cancel.status !== "hidden",
    cancelDisabled: waiting && cancel.status === "pending",
  };
}
