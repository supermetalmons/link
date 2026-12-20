// Generated from src/shared/game-socket.ts. Run npm run generate:runtime.
import {
  type InviteMetadataMessage,
  type InviteMetadataSnapshot,
} from "./invite-metadata.js";
import { type InviteWagersMessage } from "./invite-wagers.js";
import { type MatchSyncUpdate, type MatchSyncSnapshot } from "./match-sync.js";
import {
  type InviteRoomMessage,
  type InviteRoomSnapshot,
} from "./reactions.js";
export type GameSocketMessage =
  | {
      channel: "matches";
      message: MatchSyncUpdate;
    }
  | {
      channel: "metadata";
      message: InviteMetadataMessage;
    }
  | {
      channel: "wagers";
      message: InviteWagersMessage;
    }
  | {
      channel: "reaction";
      message: InviteRoomMessage;
    };
export declare const GAME_SOCKET_LEGACY_PROTOCOL = "mons-game-v1";
export declare const GAME_SOCKET_PROTOCOL = "mons-game-v2";
export declare function hasGameSocketAppearances(
  metadata: InviteMetadataSnapshot,
  match: MatchSyncSnapshot,
  index: number,
  players: readonly string[],
): boolean;
type PlayerPair = {
  hostId: string;
  guestId: string;
};
export declare class GameSocketHandshake {
  private readonly inviteId;
  private readonly matchId;
  private readonly received;
  private pair;
  private metadata;
  private match;
  private pendingReaction;
  private validatedReaction;
  constructor(inviteId: string, matchId: string, expectedPair?: PlayerPair);
  needsReplay(channel: GameSocketMessage["channel"]): boolean;
  get complete(): boolean;
  takeReactionSnapshot(): InviteRoomSnapshot | null;
  private matchesPair;
  private isPlayer;
  accept(frame: GameSocketMessage): boolean;
}
export declare const GAME_SOCKET_MAX_MESSAGE_BYTES: number;
export declare function isGameSocketMessage(
  value: unknown,
  frameBytes?: number,
): value is GameSocketMessage;
export {};
