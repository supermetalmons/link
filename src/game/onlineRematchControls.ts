import {
  PrimaryActionType,
  type PrimaryAction,
} from "../ui/controls/primaryAction";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";

interface RematchControls {
  session: GameSessionState;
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
  triggerMoveHistoryPopupReload(): void;
}

export function createOnlineRematchControls(controls: RematchControls) {
  const { session, connection } = controls;
  function canEndOnlineMatch(): boolean {
    if (session.isWatchOnly) return false;
    const waiting = session.isWaitingForRematchResponse;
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
      canEnd && !session.isWaitingForRematchResponse
        ? PrimaryActionType.Rematch
        : PrimaryActionType.None,
    );
    controls.setEndMatchVisible(ended || canEnd);
    controls.setEndMatchConfirmed(ended);
  }

  function didReceiveRematchesSeriesEndIndicator() {
    controls.batchGameControlsUpdates(() => {
      session.transition({ isWaitingForRematchResponse: false });
      if (session.boardViewMode === "waitingLive" && session.isGameOver)
        controls.restoreLiveBoardView();
      syncOnlineRematchControls();
      controls.triggerMoveHistoryPopupReload();
    });
  }

  function didClickEndMatchButton(): boolean {
    if (
      !canEndOnlineMatch() ||
      !connection.sendEndMatchIndicator(session.isWaitingForRematchResponse)
    )
      return false;
    if (session.isWaitingForRematchResponse) controls.setEndMatchVisible(false);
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
