import type { InviteDocument } from "@mons/shared/invite-records";
import {
  GAME_BOOTSTRAP_MAX_RESPONSE_BYTES,
  isReadGameBootstrapResponse,
  type ReadGameBootstrapResponse,
} from "@mons/shared/game-bootstrap";
import { admitSnapshot } from "./snapshotAdmission.ts";
import { selectInviteMatch } from "@mons/shared/rematches";
import type { SessionBootstrapTarget } from "@mons/shared/session-bootstrap";
import { AuthApiFailure } from "./authErrors.ts";
import { readGameBootstrapAdmission } from "./gameBootstrapAdmission.ts";
import { createD1ProfileOwnershipReader } from "./profileOwnershipD1.ts";
import type { ProfileOwnershipReader } from "./profileOwnership.ts";
import {
  normalizeInviteMetadata,
  sameInviteMetadata,
  type InviteMetadataReadResult,
} from "./inviteMetadata.ts";
import { resolveInviteReadRole } from "./inviteReadRoute.ts";
import type { MatchSyncReadOptions, MatchWireReadResult } from "./matchSync.ts";
import type { RequestIdentity } from "./requestIdentity.ts";
import type { SessionIdentity } from "./sessionAuth.ts";

export type GameBootstrapMeasure = <T>(
  name: string,
  work: () => Promise<T>,
) => Promise<T>;

export type GameBootstrapDependencies = {
  ordered?: boolean;
  readAdmission?: (
    inviteId: string,
    signal: AbortSignal,
  ) => Promise<InviteDocument | null>;
  repository?: ProfileOwnershipReader;
  room?: {
    readMetadata(inviteId: string): Promise<InviteMetadataReadResult>;
    readMatches(
      inviteId: string,
      matchId: string,
      options?: MatchSyncReadOptions,
    ): Promise<MatchWireReadResult>;
  };
  measure?: GameBootstrapMeasure;
};

export class GameBootstrapRateLimitFailure extends AuthApiFailure {
  readonly retryAfterMs = 60_000;

  constructor() {
    super(429, "resource-exhausted", "rate-limited");
  }
}

export async function readAuthenticatedGameBootstrap(
  {
    inviteId,
    selection,
    identity,
    signal,
  }: SessionBootstrapTarget & {
    identity: RequestIdentity | SessionIdentity;
    signal: AbortSignal;
  },
  env: Env,
  dependencies: GameBootstrapDependencies = {},
): Promise<ReadGameBootstrapResponse> {
  const preferApproved = selection === "approved";
  const measure: GameBootstrapMeasure = async (name, work) => {
    signal.throwIfAborted();
    const result = dependencies.measure
      ? await dependencies.measure(name, work)
      : await work();
    signal.throwIfAborted();
    return result;
  };
  const readAdmission =
    dependencies.readAdmission ||
    ((inviteId: string, signal: AbortSignal) =>
      readGameBootstrapAdmission(env.PROFILE_GAMES_DB, inviteId, signal));
  const limited = await measure("limit", () =>
    env.MATCH_SYNC_RATE_LIMITER.limit({
      key: `game-bootstrap:read:identity:${identity.uid}`,
    }),
  );
  if (!limited.success) throw new GameBootstrapRateLimitFailure();
  const repository =
    dependencies.repository || createD1ProfileOwnershipReader(env.PROFILE_DB);
  const roles = new Map<string, ReturnType<typeof resolveInviteReadRole>>();
  const select = async (metadata: InviteMetadataReadResult) => {
    if (metadata.status === "missing")
      throw new AuthApiFailure(404, "not-found", "invite-not-found");
    if (metadata.status !== "ok")
      throw new AuthApiFailure(409, "failed-precondition", "invite-invalid");
    const { snapshot, passwordProtected } = metadata;
    const key = JSON.stringify([
      snapshot.hostId,
      snapshot.guestId,
      passwordProtected,
    ]);
    let access = roles.get(key);
    if (!access) {
      access = measure("role", () =>
        resolveInviteReadRole(
          { inviteId, identity, repository },
          snapshot,
          passwordProtected,
        ),
      );
      roles.set(key, access);
    }
    const { role, actorUid } = await access;
    return {
      metadata,
      role,
      actorUid,
      ...selectInviteMatch(inviteId, snapshot, actorUid, { preferApproved }),
    };
  };
  const initial = await measure("admission", async () =>
    normalizeInviteMetadata(inviteId, await readAdmission(inviteId, signal)),
  );
  let selected = await select(initial);
  signal.throwIfAborted();
  const room = dependencies.room || env.INVITE_REACTIONS.getByName(inviteId);
  return admitSnapshot<ReadGameBootstrapResponse>(
    async (fresh) => {
      const { matchId } = selected;
      const read = await measure("match", () =>
        room.readMatches(inviteId, matchId, {
          fresh,
          metadataOnMissing: true,
          ...(dependencies.ordered && { ordered: true }),
        }),
      );
      if (read.status === "missing") {
        selected = await select(
          read.latestMetadata ??
            (await measure("match", () => room.readMetadata(inviteId))),
        );
        return null;
      }
      if (read.status !== "ok") {
        throw new AuthApiFailure(409, "failed-precondition", "match-invalid");
      }
      if (!sameInviteMetadata(selected.metadata, read.metadata, "bootstrap")) {
        if (!fresh) return null;
        selected = await select(read.metadata);
        if (selected.matchId !== matchId) return null;
      }
      const current = read.metadata;
      const body: ReadGameBootstrapResponse = {
        ok: true,
        schemaVersion: 1,
        metadata: current.snapshot,
        viewer: {
          role: selected.role,
          actorUid: selected.actorUid,
          automatchOperationId:
            current.automatchOperationIds[identity.uid] ?? null,
        },
        match: read.snapshot,
        hasPendingProposal: selected.hasPendingProposal,
      };
      if (
        !isReadGameBootstrapResponse(body) ||
        body.metadata.inviteId !== inviteId ||
        body.match.matchId !== matchId ||
        new TextEncoder().encode(JSON.stringify(body)).byteLength >
          GAME_BOOTSTRAP_MAX_RESPONSE_BYTES
      ) {
        throw new AuthApiFailure(
          503,
          "unavailable",
          "game-bootstrap-unavailable",
        );
      }
      signal.throwIfAborted();
      return body;
    },
    () => {
      throw new AuthApiFailure(
        503,
        "unavailable",
        "game-bootstrap-kept-changing",
      );
    },
  );
}
