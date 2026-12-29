import { Game, type Color } from "mons-rules";
import type { HistoricalMatchPair } from "../connection/connectionModels";

export type ViewedRematch = {
  readonly matchId: string;
  readonly pair: HistoricalMatchPair;
  readonly game: Game;
  readonly recoveredHostColor?: Color;
};

export type BoardResult = {
  readonly resignedColor: Color | undefined;
  readonly winnerByTimerColor: Color | undefined;
};

export type BoardPlayers = {
  readonly player: string;
  readonly opponent: string;
};

type InstalledRound = {
  matchId: string;
  players: BoardPlayers | null;
  result: BoardResult | null;
};

type HistoryCursor =
  | null
  | "latest"
  | { readonly index: number; readonly fen: string; readonly game: Game };

type RematchChoice = {
  matchId: string;
  target: "archive" | "live";
};

type View =
  | { mode: "waitingLive"; archive: null; cursor: null }
  | { mode: "activeLive"; archive: null; cursor: HistoryCursor }
  | {
      mode: "historicalView";
      archive: ViewedRematch;
      cursor: HistoryCursor;
      rematchChoice: RematchChoice | null;
    };

export type BoardViewMode = View["mode"];

export class BoardView {
  private view: View = { mode: "activeLive", archive: null, cursor: null };

  private installed: InstalledRound | null = null;
  flipOrigin: boolean | null = null;

  reset() {
    this.installed = null;
    this.flipOrigin = null;
    this.view = { mode: "activeLive", archive: null, cursor: null };
  }

  get liveMatchId() {
    return this.installed?.matchId ?? null;
  }

  get livePlayers() {
    return this.installed?.players ?? null;
  }

  get displayedMatchId() {
    return this.view.mode === "waitingLive"
      ? null
      : (this.archive?.matchId ?? this.liveMatchId);
  }

  retainLiveResult({ resignedColor, winnerByTimerColor }: BoardResult) {
    if (this.installed)
      this.installed.result = { resignedColor, winnerByTimerColor };
  }

  get retainedLiveResult() {
    return this.installed?.result ?? null;
  }

  chooseRematchView(matchId: string, target: RematchChoice["target"]): boolean {
    if (
      this.view.mode !== "historicalView" ||
      this.rematchChoiceFor(matchId) === target
    )
      return false;
    this.view.rematchChoice = { matchId, target };
    return true;
  }

  rematchChoiceFor(matchId: string) {
    if (this.view.mode !== "historicalView") return null;
    const choice = this.view.rematchChoice;
    return choice?.matchId === matchId ? choice.target : null;
  }

  installLiveMatch(matchId: string, players: BoardPlayers | null = null) {
    const changed = this.liveMatchId !== matchId;
    this.installed = { matchId, players, result: null };
    if (changed && this.isLiveRound) this.showLive();
    return changed;
  }

  get mode() {
    return this.view.mode;
  }

  get archive() {
    return this.view.archive;
  }

  get historySelection() {
    const { cursor } = this.view;
    return cursor === null || cursor === "latest" ? cursor : cursor.index;
  }

  get historyOpen() {
    return this.view.cursor !== null;
  }

  get isScrubbing() {
    return typeof this.historySelection === "number";
  }

  get isLiveRound() {
    return this.view.mode === "activeLive";
  }

  get isLivePosition() {
    return this.isLiveRound && !this.isScrubbing;
  }

  historyGame(live: Game) {
    return this.view.archive?.game ?? live;
  }

  displayedGame(live: Game): Game | null {
    if (this.view.mode === "waitingLive") return null;
    const { cursor } = this.view;
    return cursor === null || cursor === "latest"
      ? this.historyGame(live)
      : cursor.game;
  }

  showLive() {
    if (this.isLivePosition) return;
    this.view = {
      mode: "activeLive",
      archive: null,
      cursor: this.historyOpen ? "latest" : null,
    };
  }

  showWaiting() {
    this.view = { mode: "waitingLive", archive: null, cursor: null };
  }

  showArchive(archive: ViewedRematch, pinnedForMatchId: string | null = null) {
    this.view = {
      mode: "historicalView",
      archive,
      cursor: this.historyOpen ? "latest" : null,
      rematchChoice: pinnedForMatchId
        ? { matchId: pinnedForMatchId, target: "archive" }
        : null,
    };
  }

  refreshArchive(archive: ViewedRematch) {
    if (
      this.view.mode !== "historicalView" ||
      this.view.archive.matchId !== archive.matchId
    )
      return;
    const index = this.historySelection;
    this.view.archive = archive;
    if (typeof index === "number" && !this.selectMove(archive.game, index))
      this.view.cursor = "latest";
  }

  openHistory() {
    if (this.view.mode !== "waitingLive" && !this.historyOpen)
      this.view.cursor = "latest";
  }

  closeHistory() {
    this.view.cursor = null;
  }

  selectMove(live: Game, index: number): boolean {
    if (
      this.view.mode === "waitingLive" ||
      !Number.isInteger(index) ||
      index < 0
    )
      return false;
    const entries = this.historyGame(live).trackingEntries;
    const entry = entries[index];
    if (!entry) return false;
    if (index === entries.length - 1) {
      this.view.cursor = "latest";
    } else {
      const { cursor } = this.view;
      if (
        cursor &&
        cursor !== "latest" &&
        cursor.index === index &&
        cursor.fen === entry.fen
      )
        return true;
      const game = Game.fromFen(entry.fen);
      if (!game) return false;
      this.view.cursor = { index, fen: entry.fen, game };
    }
    return true;
  }

  reconcileLiveHistory(live: Game) {
    const index = this.historySelection;
    if (this.view.mode !== "activeLive" || typeof index !== "number") return;
    if (!this.selectMove(live, index)) this.view.cursor = "latest";
  }
}
