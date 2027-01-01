import type { Aura } from "@mons/shared/appearance";
import { isAutoInviteId } from "@mons/shared/ids";
import type { InviteMetadataSnapshot } from "@mons/shared/invite-metadata";
import type { MatchPresentation } from "@mons/shared/match-presentation";
import type { GameSessionPresentation } from "@mons/shared/game-sessions";
import {
  getApprovedRematchIndices,
  getLatestApprovedRematchIndex,
  getNextRematchProposalIndex,
  parseInviteMatchIndex,
  rematchSeriesEnded,
  selectInviteMatch,
} from "@mons/shared/rematches";
import type {
  ClaimMatchVictoryByTimerResponse,
  StartMatchTimerResponse,
} from "@mons/shared/timers";
import type { AuthTokenProvider } from "../services/authApi";
import {
  GameplayApiError,
  readHistoricalMatchPairViaApi,
  readMatchScoresViaApi,
} from "../services/gameplayApi";
import type { AuthClient } from "./authClient";
import type { ConnectionServices } from "./browserConnectionServices";
import type {
  HistoricalMatchPair,
  Reaction,
  RematchSeriesDescriptor,
} from "./connectionModels";
import type { LiveMatchSession, LiveMatchSeed } from "./liveMatchSession";
import { StaleMatchCommand } from "./liveMatchTransport";
import type {
  MatchRuntimeContext,
  WritableMatchRuntimeContext,
} from "./matchRuntimeContext";
import type { ProfileClient } from "./profileClient";

type MatchServices = Pick<
  ConnectionServices,
  | "sessionAuth"
  | "ownProfileStore"
  | "storage"
  | "console"
  | "proposeRematchViaApi"
  | "didJustCreateRematchProposalSuccessfully"
  | "failedToCreateRematchProposal"
>;
type MatchDependencies = {
  auth: Pick<AuthClient, "isCurrentAuthUser" | "getUserBoundAuthTokenProvider">;
  profiles: Pick<ProfileClient, "updateStoredEmoji">;
  presentations: Map<string, MatchPresentation>;
  live(): LiveMatchSession | null;
  activateRematch(
    context: Pick<
      MatchRuntimeContext,
      "inviteId" | "matchId" | "loginUid" | "actorUid" | "role"
    >,
    seed: LiveMatchSeed,
    reason: "rematch-proposed" | "watch-only-rematch-nav",
  ): LiveMatchSession;
  getPlayerPresentation(): GameSessionPresentation;
  notifyNavigationGamesChanged(): void;
  isRematchEndPending(inviteId: string): boolean;
  logContextEvent(event: string, payload: Record<string, unknown>): void;
};

export class MatchClient {
  private readonly services: MatchServices;
  private readonly deps: MatchDependencies;
  constructor(services: MatchServices, deps: MatchDependencies) {
    this.services = services;
    this.deps = deps;
  }

  private get live() {
    return this.deps.live();
  }

  private get activeContext() {
    return this.live?.context ?? null;
  }

  private get latestInvite() {
    return this.live?.invite ?? null;
  }

  private get myMatch() {
    return this.live?.board.own ?? null;
  }

  private get inviteId() {
    return this.activeContext?.inviteId ?? null;
  }

  requireWritableContext(
    expectedMatchId?: string | null,
    reason = "write",
  ): WritableMatchRuntimeContext | null {
    return this.requireMatchCommands(reason, expectedMatchId)?.context ?? null;
  }

  private requireMatchCommands(
    reason: string,
    expectedMatchId?: string | null,
  ) {
    const activeContext = this.activeContext;
    const commands = this.live?.commands;
    if (!commands || !activeContext) {
      this.deps.logContextEvent("ctx.write.blocked", {
        reason,
        blockReason: "no-writable-context",
        contextId: activeContext?.contextId ?? null,
        inviteId: activeContext?.inviteId ?? null,
        matchId: activeContext?.matchId ?? null,
      });
      this.live?.recover();
      return null;
    }
    if (expectedMatchId && expectedMatchId !== activeContext.matchId) {
      this.deps.logContextEvent("ctx.write.blocked", {
        reason,
        blockReason: "expected-match-mismatch",
        contextId: activeContext.contextId,
        inviteId: activeContext.inviteId,
        expectedMatchId,
        activeMatchId: activeContext.matchId,
        action: "drop-stale-write",
      });
      return null;
    }
    return commands;
  }

  public getSameProfilePlayerUid(): string | null {
    const activeContext = this.activeContext;
    if (activeContext && activeContext.canWrite) {
      return activeContext.actorUid;
    }
    return null;
  }

  public getCurrentInviteEventId(): string | null {
    return typeof this.latestInvite?.eventId === "string" &&
      this.latestInvite.eventId !== ""
      ? this.latestInvite.eventId
      : null;
  }

  public isCurrentInviteEventOwned(): boolean {
    return this.latestInvite?.eventOwned === true;
  }

  public sendEndMatchIndicator(cancelPending = false): boolean {
    const commands = this.requireMatchCommands("sendEndMatchIndicator");
    if (
      !commands ||
      !this.deps.auth.isCurrentAuthUser(commands.context.loginUid)
    )
      return false;
    return (
      this.rematchSeriesEndIsIndicated() || commands.endSeries(cancelPending)
    );
  }

  public sendRematchProposal(onAccepted?: () => void): boolean {
    const previous = this.live;
    const commands = this.requireMatchCommands("sendRematchProposal");
    if (!previous || !commands || previous.pendingRematchProposal) return false;
    const writableContext = commands.context;
    const {
      inviteId,
      loginUid,
      role,
      matchId: previousMatchId,
    } = writableContext;
    if (role === "watch") return false;
    const user = this.services.sessionAuth.currentUser;
    const { isActive } = previous.transport;
    let tokenProvider: AuthTokenProvider & {
      readonly assertCurrentUser: () => void;
    };
    try {
      tokenProvider = this.deps.auth.getUserBoundAuthTokenProvider(
        writableContext.loginUid,
      );
    } catch {
      return false;
    }
    const nextProposalIndex = () =>
      !previous.hasPendingRematchEnd
        ? getNextRematchProposalIndex(previous.invite, role)
        : null;
    const targetIndex = nextProposalIndex();
    if (targetIndex === null) return false;
    if (parseInviteMatchIndex(inviteId, previousMatchId) !== targetIndex - 1) {
      previous.refreshRematch();
      return false;
    }
    const ready = commands.prepareRoundEnd("propose");
    if (!ready || !isActive() || previous.hasPendingRematchEnd) return false;
    const targetMatchId = `${inviteId}${targetIndex}`;

    const operationId = crypto.randomUUID();
    previous.pendingRematchProposal = true;
    try {
      onAccepted?.();
    } catch (error) {
      previous.pendingRematchProposal = false;
      throw error;
    }

    void commands
      .afterMoves(tokenProvider, ready, async (options) => {
        const isSelectedTarget = (invite: InviteMetadataSnapshot) =>
          selectInviteMatch(inviteId, invite, writableContext.actorUid)
            .matchId === targetMatchId;
        const assertTarget = (mayHaveCommitted = false) => {
          if (nextProposalIndex() === targetIndex) return;
          if (
            mayHaveCommitted &&
            !previous.hasPendingRematchEnd &&
            !rematchSeriesEnded(previous.invite) &&
            isSelectedTarget(previous.invite)
          )
            return;
          throw new GameplayApiError("aborted", "rematch-target-changed");
        };
        assertTarget();
        const previousMatchPair = previous.board.pair();
        if (user && isAutoInviteId(inviteId))
          previous.round().rematchAttempt = targetMatchId;
        const response = await this.services.proposeRematchViaApi(
          {
            operationId,
            inviteId,
            matchId: targetMatchId,
            ...this.deps.getPlayerPresentation(),
          },
          tokenProvider,
          { ...options, assertTarget },
        );
        tokenProvider.assertCurrentUser();
        if (
          response.inviteId !== inviteId ||
          response.matchId !== targetMatchId
        )
          throw new GameplayApiError("unavailable", "rematch-receipt-mismatch");
        this.deps.notifyNavigationGamesChanged();
        tokenProvider.assertCurrentUser();
        previous.pendingRematchProposal = false;
        if (!isActive()) return;
        const { match, matchId, actorUid, rematches } = response;
        const metadata = previous.metadataState;
        metadata.confirmRematches(actorUid, rematches);
        const latest = metadata.snapshot;
        const ended = this.rematchSeriesEndIsIndicated();
        if (ended || !isSelectedTarget(latest)) {
          previous.applyMetadata(latest);
          if (ended) previous.metadata?.requestRefresh();
          return;
        }

        const live = this.deps.activateRematch(
          {
            inviteId,
            matchId,
            loginUid,
            actorUid,
            role,
          },
          { metadata, viewer: previous.viewer, myMatch: match },
          "rematch-proposed",
        );
        this.services.didJustCreateRematchProposalSuccessfully(
          matchId,
          match,
          previousMatchId,
          previousMatchPair,
        );
        live.startRematch();
      })
      .catch((error) => {
        previous.pendingRematchProposal = false;
        if (!isActive()) return;
        if (
          error instanceof GameplayApiError &&
          error.sessionFailure === "targetChanged"
        ) {
          if (nextProposalIndex() !== targetIndex) previous.refreshRematch();
          else previous.recover();
          return;
        }
        previous.metadata?.requestRefresh();
        if (this.rematchSeriesEndIsIndicated()) return;
        previous.refreshRematch();
        if (!isActive()) return;
        if (
          this.services.sessionAuth.currentUser === user &&
          !(error instanceof StaleMatchCommand)
        )
          this.services.console.error(
            "Error updating match and rematches:",
            error,
          );
        this.services.failedToCreateRematchProposal();
      });
    return true;
  }

  public rematchSeriesEndIsIndicated(): boolean | null {
    if (!this.latestInvite) return null;
    return (
      rematchSeriesEnded(this.latestInvite) ||
      (!!this.inviteId && this.deps.isRematchEndPending(this.inviteId))
    );
  }

  public getRematchSeriesDescriptor(): RematchSeriesDescriptor | null {
    if (!this.live) return null;
    const { inviteId, matchId: activeMatchId } = this.live.context;
    const { invite } = this.live;
    const approvedIndices = getApprovedRematchIndices(invite);
    const latestApproved = approvedIndices.at(-1);
    const activeMatchIndex = parseInviteMatchIndex(inviteId, activeMatchId);
    const isEnded = !!this.rematchSeriesEndIsIndicated();
    let pendingIndex: number | null = null;
    if (
      !isEnded &&
      invite.hostRematches.indices.length !==
        invite.guestRematches.indices.length
    ) {
      const selected = selectInviteMatch(
        inviteId,
        invite,
        this.getSameProfilePlayerUid(),
      );
      if (selected.hasPendingProposal)
        pendingIndex = parseInviteMatchIndex(inviteId, selected.matchId);
    }
    const allIndices = [0, ...approvedIndices];
    if (pendingIndex !== null && pendingIndex > 0) {
      allIndices.push(pendingIndex);
    }
    if (activeMatchIndex !== null && activeMatchIndex > 0 && !isEnded) {
      allIndices.push(activeMatchIndex);
    }
    const uniqueIndices = Array.from(new Set(allIndices)).sort((a, b) => a - b);
    const matches = uniqueIndices.map((index) => {
      const matchId = index === 0 ? inviteId : `${inviteId}${index}`;
      return {
        index,
        matchId,
        isActiveMatch: activeMatchId === matchId,
        isPendingResponse: pendingIndex === index,
      };
    });
    return {
      inviteId,
      activeMatchId,
      activeMatchIndex,
      activeWhitePlayerId:
        this.getHostColorForMatch(activeMatchId) === "white"
          ? this.live.invite.hostId
          : this.live.invite.guestId,
      latestApprovedMatchId: latestApproved
        ? inviteId + latestApproved
        : inviteId,
      hasSeries: matches.length > 1,
      matches,
    };
  }

  public getHostColorForMatch(matchId: string): "white" | "black" | null {
    const invite = this.latestInvite;
    if (!invite) return null;
    const index = parseInviteMatchIndex(invite.inviteId, matchId);
    if (index === null) return null;
    const color = invite.hostColor;
    return index % 2 === 0 ? color : color === "white" ? "black" : "white";
  }

  public matchBelongsToCurrentInvite(matchId: string): boolean {
    return parseInviteMatchIndex(this.inviteId, matchId) !== null;
  }

  public getPlayerColorForMatch(
    matchId: string,
    playerUid: string,
  ): "white" | "black" | null {
    const invite = this.latestInvite;
    if (!invite || !playerUid) return null;
    const hostColor = this.getHostColorForMatch(matchId);
    if (!hostColor) return null;
    if (invite.hostId === playerUid) return hostColor;
    if (invite.guestId !== playerUid) return null;
    return hostColor === "white" ? "black" : "white";
  }

  public async loadHistoricalMatchPair(
    matchId: string,
  ): Promise<HistoricalMatchPair | null> {
    if (!this.latestInvite || !this.inviteId || !matchId) {
      return null;
    }
    return (
      await readHistoricalMatchPairViaApi({
        inviteId: this.inviteId,
        matchId,
      })
    ).pair;
  }

  public async loadHistoricalMatchScores(matchIds: readonly string[]) {
    const inviteId = this.inviteId;
    if (!inviteId || !matchIds.length) return [];
    const { scores } = await readMatchScoresViaApi(inviteId, matchIds);
    return this.inviteId === inviteId ? scores : [];
  }

  public getCachedHistoricalMatchPair(
    matchId: string,
  ): HistoricalMatchPair | null {
    return this.live?.context.matchId === matchId
      ? this.live.board.pair()
      : null;
  }

  public getOpponentId(actorUidOverride?: string | null): string {
    const actorUid = actorUidOverride ?? this.getSameProfilePlayerUid();
    return actorUid ? (this.live?.opponentId(actorUid) ?? "") : "";
  }

  public async startTimer(): Promise<StartMatchTimerResponse | { ok: false }> {
    return (
      this.requireMatchCommands("startTimer")?.startTimer() ?? { ok: false }
    );
  }

  public async claimVictoryByTimer(): Promise<
    ClaimMatchVictoryByTimerResponse | { ok: false }
  > {
    return (
      this.requireMatchCommands(
        "claimVictoryByTimer",
      )?.claimVictoryByTimer() ?? { ok: false }
    );
  }

  public async finishMatch(): Promise<void> {
    return this.requireMatchCommands("finishMatch")?.finishMatch();
  }

  public updateEmoji(
    newId: number,
    matchOnly: boolean,
    aura: Aura | undefined,
  ): void {
    if (
      !matchOnly &&
      this.services.ownProfileStore.profileFor(
        this.services.sessionAuth.currentUser,
      )
    ) {
      const round = this.live?.round();
      const user = this.services.sessionAuth.currentUser;
      this.deps.profiles.updateStoredEmoji(newId, aura, () => {
        if (!round?.currentBoard() || round.user !== user) return;
        const owner = this.services.ownProfileStore.confirmedFor(user);
        if (owner?.emoji === newId) this.updateEmoji(newId, true, owner.aura);
      });
      return;
    }
    if (!matchOnly) {
      this.deps.profiles.updateStoredEmoji(newId, aura);
    }
    const writableContext = this.requireWritableContext(
      undefined,
      "updateEmoji",
    );
    if (!writableContext || !this.myMatch) {
      return;
    }
    this.live?.reactions?.updateEmoji(
      newId,
      aura ?? this.services.storage.getPlayerEmojiAura("none"),
    );
  }

  public getMatchPresentation(
    matchId: string,
    actorUid: string,
  ): MatchPresentation | null {
    if (this.live?.context.matchId === matchId && this.live.reactions)
      return this.live.presentation(actorUid);
    return this.deps.presentations.get(`${matchId}/${actorUid}`) ?? null;
  }

  public getActiveMatchId(): string | null {
    return this.activeContext?.matchId ?? null;
  }

  public isAwaitingMatchResult(): boolean {
    return this.live?.board.awaitingResult ?? false;
  }

  public retryMatchResult(): void {
    this.live?.board.retryMatchResult();
  }

  public sendVoiceReaction(reaction: Reaction): void {
    const writableContext = this.requireWritableContext(
      undefined,
      "sendVoiceReaction",
    );
    if (writableContext) this.live?.reactions?.send(reaction);
  }

  public surrender(): boolean {
    return (
      !!this.myMatch &&
      (this.requireMatchCommands("surrender")?.surrender() ?? false)
    );
  }

  public canSendMove(expectedMatchId: string): boolean {
    return this.live?.board.canSend(expectedMatchId) ?? false;
  }

  public prepareMove(expectedMatchId: string): boolean {
    return this.live?.board.prepareMove(expectedMatchId) ?? false;
  }

  public sendMove(
    moveFen: string,
    newBoardFen: string,
    expectedMatchId: string,
  ): void {
    this.live?.board.send(moveFen, newBoardFen, expectedMatchId);
  }

  public tryNavigateWatchOnlyToLatestApprovedMatch(): boolean {
    const live = this.live;
    if (
      !live ||
      live.context.canWrite ||
      live.viewer.actorUid ||
      !live.transport.isActive()
    )
      return false;
    const { inviteId, loginUid, matchId } = live.context;
    const latestIndex = getLatestApprovedRematchIndex(live.invite);
    const next = latestIndex ? inviteId + latestIndex.toString() : inviteId;
    if (next === matchId) return false;
    this.deps
      .activateRematch(
        {
          inviteId,
          matchId: next,
          loginUid,
          actorUid: null,
          role: "watch",
        },
        { metadata: live.metadataState, viewer: live.viewer, myMatch: null },
        "watch-only-rematch-nav",
      )
      .startWatching();
    return true;
  }
}
