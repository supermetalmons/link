import { readTimerClock } from "./timerClock";
import { deriveBoardViewControls } from "./boardViewPolicy";
import { MATCH_TIMER_DURATION_SECONDS } from "@mons/shared/timers";
import {
  createGameControlsState,
  gameControlsReducer,
  type GameControlsAction,
  type TimerConfig,
} from "../ui/controls/bottomControlsState";
import {
  createGameControlsContext,
  createSessionControlFacts,
  type GameControlsContext,
  type GameControlsPresentation,
  type GameControlsSnapshot,
  type SessionControlFacts,
} from "./gameControlsModel";

const hasChanges = <T extends object>(current: T, updates: Partial<T>) =>
  (Object.keys(updates) as Array<keyof T>).some(
    (key) => !Object.is(current[key], updates[key]),
  );

export function createGameControlsStore(initialTimerConfig: TimerConfig) {
  const initialContext = createGameControlsContext();
  const { timer, confirmation } = createGameControlsState(initialTimerConfig);
  let snapshot: GameControlsSnapshot = {
    context: initialContext,
    presentation: deriveBoardViewControls(
      initialContext,
      createSessionControlFacts(),
      {
        timer,
        confirmation,
        inviteReadyToCopy: false,
      },
    ),
  };
  const listeners = new Set<() => void>();
  let batchDepth = 0;
  let notificationPending = false;
  const notify = () => {
    if (batchDepth > 0) {
      notificationPending = true;
      return;
    }
    listeners.forEach((listener) => listener());
  };
  const batchUpdates = <T>(callback: () => T): T => {
    batchDepth += 1;
    try {
      return callback();
    } finally {
      batchDepth -= 1;
      if (batchDepth === 0 && notificationPending) {
        notificationPending = false;
        notify();
      }
    }
  };
  const updatePresentation = (updates: Partial<GameControlsPresentation>) => {
    if (!hasChanges(snapshot.presentation, updates)) return;
    snapshot = {
      ...snapshot,
      presentation: { ...snapshot.presentation, ...updates },
    };
    notify();
  };
  return {
    batchUpdates,
    publishSession(context: GameControlsContext, facts: SessionControlFacts) {
      const previous = snapshot.presentation;
      const current = previous.gameControls;
      const next = deriveBoardViewControls(context, facts, {
        timer: current.timer,
        confirmation: current.confirmation,
        inviteReadyToCopy: previous.inviteReadyToCopy,
      });
      const actions = next.gameControls;
      if (!hasChanges(current.undo, actions.undo)) actions.undo = current.undo;
      if (!hasChanges(current.automove, actions.automove))
        actions.automove = current.automove;
      if (!hasChanges(current, actions)) next.gameControls = current;
      const contextChanged = hasChanges(snapshot.context, context);
      if (!contextChanged && !hasChanges(previous, next)) return;
      snapshot = {
        context: contextChanged ? context : snapshot.context,
        presentation: next,
      };
      notify();
    },
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    updateContext: (updates: Partial<GameControlsContext>) => {
      if (!hasChanges(snapshot.context, updates)) return;
      snapshot = { ...snapshot, context: { ...snapshot.context, ...updates } };
      notify();
    },
    updatePresentation,
    dispatchGameControls: (action: GameControlsAction) => {
      updatePresentation({
        gameControls: gameControlsReducer(
          snapshot.presentation.gameControls,
          action,
        ),
      });
    },
  };
}

const gameControlsStore = createGameControlsStore({
  duration: MATCH_TIMER_DURATION_SECONDS,
  progress: 0,
  startedAt: readTimerClock(),
});

export const publishSessionControls = gameControlsStore.publishSession;
export const getGameControlsSnapshot = gameControlsStore.getSnapshot;
export const getWatchOnlySnapshot = () =>
  getGameControlsSnapshot().context.isWatchOnly;
export const batchGameControlsUpdates = gameControlsStore.batchUpdates;
export const subscribeGameControls = gameControlsStore.subscribe;
export const updateGameControlsContext = gameControlsStore.updateContext;
export const updateGameControlsPresentation =
  gameControlsStore.updatePresentation;
export const dispatchGameControls = gameControlsStore.dispatchGameControls;
