import type { GameConnectionPort } from "./gameConnectionPort";
import type { GameSessionState } from "./gameSessionState";

interface RematchControls {
  session: GameSessionState;
  connection: Pick<GameConnectionPort, "sendEndMatchIndicator"> & {
    getRematchSeriesDescriptor(): {
      matches: readonly {
        isActiveMatch: boolean;
        isPendingResponse: boolean;
      }[];
    } | null;
  };
  batchGameControlsUpdates(work: () => void): void;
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

  function didReceiveRematchesSeriesEndIndicator() {
    controls.batchGameControlsUpdates(() => {
      const queuedProposal =
        session.isWaitingForRematchResponse &&
        session.didConnect &&
        session.boardView.liveMatchId !== null;
      session.transition({ isWaitingForRematchResponse: false, ending: false });
      if (
        session.boardViewMode === "waitingLive" &&
        (session.isGameOver || queuedProposal)
      )
        controls.restoreLiveBoardView();
      controls.triggerMoveHistoryPopupReload();
    });
  }

  function didClickEndMatchButton(): boolean {
    if (
      !canEndOnlineMatch() ||
      !connection.sendEndMatchIndicator(session.isWaitingForRematchResponse)
    )
      return false;
    if (session.isWaitingForRematchResponse)
      session.transition({ ending: true });
    else didReceiveRematchesSeriesEndIndicator();
    return true;
  }

  return {
    canEndOnlineMatch,
    didReceiveRematchesSeriesEndIndicator,
    didClickEndMatchButton,
  };
}
