import assert from "node:assert/strict";
import { Game } from "mons-rules";
import { canonicalMatch, required } from "../fixtures/canonicalData.mjs";
import type { ReadGameBootstrapResponse } from "@mons/shared/game-bootstrap";
import type { GameSessionMatch } from "@mons/shared/game-sessions";
import type {
  InviteMetadataSnapshot as Metadata,
  InviteMetadataViewer,
} from "@mons/shared/invite-metadata";
import type { MatchSyncSnapshot as MatchSnapshot } from "@mons/shared/match-sync";
import type { InviteWagersSnapshot as WagersSnapshot } from "@mons/shared/invite-wagers";

export { required as present };
export type { Metadata, MatchSnapshot, WagersSnapshot };
export type LoadingRequest = {
  path: string;
  query: string;
  method: string;
  at: number;
};

export function jsonRecord(value: unknown): Record<string, unknown> {
  assert.ok(
    value !== null && typeof value === "object" && !Array.isArray(value),
  );
  return value as Record<string, unknown>;
}

export function stringValue(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

export const defaultInviteId = "FastLoadingGame";
export const inviteId = defaultInviteId;
export const hostId = "h".repeat(28);
export const guestId = "g".repeat(28);
export const fen = new Game({ variant: "Classic" }).toFen();
export const record = (color: "white" | "black"): GameSessionMatch =>
  canonicalMatch({ version: 2, color, fen });

export const metadata: Metadata = {
  inviteId,
  revision: 1,
  hostId,
  guestId,
  hostColor: "white",
  hostRematches: { state: "open", indices: [] },
  guestRematches: { state: "open", indices: [] },
  automatchStateHint: null,
  eventId: null,
  eventOwned: false,
};
export const viewer: InviteMetadataViewer = {
  role: "host",
  actorUid: hostId,
  automatchOperationId: null,
};
export const match: MatchSnapshot = {
  inviteId,
  matchId: inviteId,
  revision: 1,
  hostPlayerId: hostId,
  guestPlayerId: guestId,
  hostMatch: record("white"),
  guestMatch: record("black"),
};
export const bootstrap: ReadGameBootstrapResponse = {
  ok: true,
  schemaVersion: 1,
  metadata,
  viewer,
  match,
  hasPendingProposal: false,
};

export const deferred = () => Promise.withResolvers<void>();

export async function withinDeadline<Value>(
  promise: Promise<Value>,
  timeoutMs = 30_000,
): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("loading-fixture-timeout")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
