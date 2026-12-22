import {
  PrimaryActionType,
  type PrimaryAction,
} from "../ui/controls/primaryAction";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";

interface RematchControls {
  session: GameSessionState;
  isWatchOnly: boolean;
  isWaitingForRematchResponse: boolean;
  connection: Pick<
    GameConnectionPort,
    | "rematchSeriesEndIsIndicated"
    | "isCurrentInviteEventOwned"
    | "sendEndMatchIndicator"
  > & {
    getRematchSeriesDescriptor(): {
      matches: readonly {
        isActiveMatch: boolean;
        isPendingResponse: boolean;
      }[];
    } | null;
  };
  batchGameControlsUpdates(work: () => void): void;
  showPrimaryAction(action: PrimaryAction): void;
  setEndMatchConfirmed(confirmed: boolean): void;
  setEndMatchVisible(visible: boolean): void;
  restoreLiveBoardView(): void;
  publishGameControlsContext(): void;
  triggerMoveHistoryPopupReload(): void;
}

export function createOnlineRematchControls(controls: RematchControls) {
  const { session, connection } = controls;
  function canEndOnlineMatch(): boolean {
    if (controls.isWatchOnly) return false;
    const waiting = controls.isWaitingForRematchResponse;
    if (
      !waiting &&
      (!session.isGameOver || (session.isReconnect && !session.didConnect))
    )
      return false;
    const latest = connection.getRematchSeriesDescriptor()?.matches.at(-1);
    return !!latest?.isActiveMatch && latest.isPendingResponse === waiting;
  }

  function syncOnlineRematchControls() {
    const ended =
      !!connection.rematchSeriesEndIsIndicated() ||
      (session.isGameOver && connection.isCurrentInviteEventOwned());
    const canEnd = !ended && canEndOnlineMatch();
    controls.showPrimaryAction(
      canEnd && !controls.isWaitingForRematchResponse
        ? PrimaryActionType.Rematch
        : PrimaryActionType.None,
    );
    controls.setEndMatchVisible(ended || canEnd);
    controls.setEndMatchConfirmed(ended);
  }

  function didReceiveRematchesSeriesEndIndicator() {
    controls.batchGameControlsUpdates(() => {
      controls.isWaitingForRematchResponse = false;
      if (session.boardViewMode === "waitingLive" && session.isGameOver)
        controls.restoreLiveBoardView();
      controls.publishGameControlsContext();
      syncOnlineRematchControls();
      controls.triggerMoveHistoryPopupReload();
    });
  }

  function didClickEndMatchButton(): boolean {
    if (
      !canEndOnlineMatch() ||
      !connection.sendEndMatchIndicator(controls.isWaitingForRematchResponse)
    )
      return false;
    if (controls.isWaitingForRematchResponse)
      controls.setEndMatchVisible(false);
    else didReceiveRematchesSeriesEndIndicator();
    return true;
  }

  return {
    canEndOnlineMatch,
    syncOnlineRematchControls,
    didReceiveRematchesSeriesEndIndicator,
    didClickEndMatchButton,
  };
}
