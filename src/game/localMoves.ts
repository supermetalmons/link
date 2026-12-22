import type {
  Color,
  Game,
  GameEvent,
  Input,
  InputResolution,
  Position,
} from "mons-rules";
import type { GameSessionState } from "./gameSessionState";
import type { GameConnectionPort } from "./gameConnectionPort";
import type { WorkerAutomoveResult } from "./automoveWorkerProtocol";
import type { CommittedMove, CompletedMove, LocalSource } from "./moveEffects";

export type InputPreview = Exclude<InputResolution, CompletedMove>;

export type TurnConfirmation = {
  from: Position;
  to: Position;
  color: Color;
  showSource: boolean;
  confirm(): void;
  cancel(): void;
};

type MoveDependencies = {
  game: Game;
  isOnlineGame: boolean;
  isWatchOnly: boolean;
  isGameWithBot: boolean;
  playerSideColor: Color;
  session: GameSessionState;
  getSessionGuard(): () => boolean;
  canHandleLiveBoardInput(): boolean;
  handleStaleOnlineLocalOutput(matchId: string | null): boolean;
  showConfirmation(confirmation: TurnConfirmation): void;
  clearSelection(): void;
  remoteMoveSync: { recordProcessedMove(color: Color): void };
  connection: Pick<GameConnectionPort, "sendMove">;
  onCommitted(move: CommittedMove): void;
};

function hasUnusedAction(game: Game) {
  const { monMoves, actions } = game.availableMoveCounts();
  if (monMoves > 0) return true;
  if (!actions) return false;
  const starts = game.preview([]);
  return (
    starts.kind === "awaiting-start" &&
    starts.positions.some((position) => {
      const next = game.preview([{ kind: "position", position }]);
      return (
        next.kind === "awaiting-input" &&
        next.options.some(
          ({ action }) =>
            action === "mystic-action" ||
            action === "demon-action" ||
            action === "spirit-target-capture",
        )
      );
    })
  );
}

function turnConfirmation(
  game: Game,
  events: readonly GameEvent[],
  source: LocalSource,
) {
  if (source === "bot") return;
  const mana = events.filter((event) => event.kind === "mana-move");
  if (!mana.length) return;
  const nextTurn = events.some((event) => event.kind === "next-turn");
  const gameOver = events.some((event) => event.kind === "game-over");
  if (source === "automove") {
    if (!nextTurn && !gameOver) return;
  } else if (
    !nextTurn ||
    gameOver ||
    game.turnNumber === 1 ||
    !hasUnusedAction(game)
  ) {
    return;
  }
  return { from: mana[0]!.from, to: mana[mana.length - 1]!.to };
}

export function createLocalMoves(deps: MoveDependencies) {
  let pending: symbol | undefined;

  function acceptsPlayerInput() {
    return (
      deps.canHandleLiveBoardInput() &&
      !deps.isWatchOnly &&
      !deps.session.isGameOver &&
      !deps.session.isWaitingForInviteToGetAccepted &&
      (!deps.isOnlineGame || deps.session.didConnect) &&
      ((!deps.isGameWithBot && !deps.isOnlineGame) ||
        deps.playerSideColor === deps.game.activeColor)
    );
  }

  function canPlay(source: LocalSource, matchId: string | null) {
    const { session, game } = deps;
    if (
      session.isGameOver ||
      game.winner !== undefined ||
      (session.isReconnect && !session.didConnect) ||
      deps.isOnlineGame !== (matchId !== null)
    )
      return false;
    if (source === "bot") {
      return (
        !deps.isOnlineGame &&
        (deps.isWatchOnly ||
          (deps.isGameWithBot && deps.playerSideColor !== game.activeColor))
      );
    }
    return acceptsPlayerInput() && !deps.handleStaleOnlineLocalOutput(matchId);
  }

  function play(
    inputs: readonly Input[],
    source: LocalSource,
    matchId: string | null,
  ) {
    return playWithPreview(inputs, deps.game.preview(inputs), source, matchId);
  }

  function prepareAutomove(result: WorkerAutomoveResult) {
    if (result.kind === "other") return result;
    const { inputs } = result;
    const preview = deps.game.preview(inputs);
    if (preview.kind !== "complete") {
      throw new Error("automove suggestion must be a complete legal move");
    }
    return {
      kind: result.kind,
      play: (source: "automove" | "bot", matchId: string | null) =>
        playWithPreview(inputs, preview, source, matchId),
    } as const;
  }

  function playWithPreview(
    inputs: readonly Input[],
    preview: InputResolution,
    source: LocalSource,
    matchId: string | null,
  ): InputPreview | { kind: "committed" | "pending" | "stale" } {
    pending = undefined;
    const { game, session } = deps;
    if (preview.kind !== "complete") return preview;
    if (!canPlay(source, matchId)) return { kind: "stale" };
    const color = game.activeColor;
    const commit = () => {
      const output = game.play(inputs);
      if (output.kind !== "complete") return output;
      if (matchId !== null) {
        deps.remoteMoveSync.recordProcessedMove(color);
        deps.connection.sendMove(output.inputFen, game.toFen(), matchId);
      }
      deps.onCommitted({ output, source, color });
      return { kind: "committed" } as const;
    };

    const prompt = turnConfirmation(game, preview.events, source);
    if (!prompt) return commit();

    const token = Symbol();
    pending = token;
    const sessionGuard = deps.getSessionGuard();
    const renderId = session.boardRenderSessionId;
    const fen = game.toFen();
    function consume() {
      if (pending !== token) return false;
      pending = undefined;
      return (
        sessionGuard() &&
        session.boardRenderSessionId === renderId &&
        deps.game === game &&
        game.toFen() === fen
      );
    }

    deps.showConfirmation({
      ...prompt,
      color,
      showSource: source === "automove",
      confirm() {
        if (consume() && canPlay(source, matchId)) commit();
      },
      cancel() {
        if (consume()) deps.clearSelection();
      },
    });
    return { kind: "pending" };
  }

  return { acceptsPlayerInput, play, prepareAutomove };
}
