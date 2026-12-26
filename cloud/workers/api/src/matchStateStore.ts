import {
  isRetiredOrphanTimer,
  type OrphanTimerIdentity,
} from "./retiredOrphanTimers.ts";
import { parseMatchStateEventEffects } from "./matchStateRequestCodec.ts";
import { sha256Hex } from "./canonicalJson.ts";
import {
  readStoredMatchJson,
  storedMatchValue,
  readMatchDocument,
  matchesCreationMarker,
  withMatchCreationMarker,
  matchSurrenderState,
  matchSurrenderHasFen,
  writeSurrenderedMatch,
  supersededMatchPosition,
  writeRetainedMatchTerminalTimer,
  matchTimerEquals,
  type MatchDocument,
  type RetainedMatchValue,
} from "./matchRecordCodec.ts";
import {
  createClaimedTimerDocument,
  pendingTimerClaim,
  readStoredTimerClaim,
  timerClaimIdentityMatches,
  type ClaimedTimerWrite,
  type RetainedTimerClaim,
  type TimerClaimDocument,
} from "./matchClaimCodec.ts";
import type {
  MatchStateCreateWireRequest,
  MatchStateEventEffectsWireRequest,
} from "./matchStateWire.ts";
import {
  isMoveInput,
  isSurrenderMatchRequest,
  type SubmitMoveResponse,
  type SurrenderMatchResponse,
} from "@mons/shared/game-sessions";
import { parseInviteMatchIndex } from "@mons/shared/rematches";
import {
  MATCH_TIMER_DURATION_MS,
  MATCH_TIMER_TERMINAL,
  matchTimersEqual,
  isStartMatchTimerRequest,
  parseStrictMatchTimer,
  type ClaimMatchVictoryByTimerResponse,
  type RunningMatchTimer,
  type StartMatchTimerResponse,
} from "@mons/shared/timers";
import { AuthApiFailure } from "./authErrors.ts";
import { Game } from "mons-rules";
import {
  MatchFinalization,
  type FinishedMatch,
  type HistoryPage,
  matchPhase,
  requireUnfinished,
  type MatchPhase,
  type MatchSide,
} from "./matchFinalization.ts";
import {
  MatchCompletionOutbox,
  type HistoryRecovery,
} from "./matchCompletionOutbox.ts";
import { MatchEffectsOutbox } from "./matchEffectsOutbox.ts";
import type { DueMatchEffect } from "./matchEffectCodec.ts";
import { isCanonicalLoginUid, isSafeRecordKey } from "./recordKeys.ts";
import type { MatchTimerStartCandidate } from "./matchTimerRecords.ts";
import { LocalMatchTimerStore } from "./localMatchTimerStore.ts";
import {
  parseMatchTimerRecord,
  rawMatchTimerIsTerminal,
  resolveMatchTimerGame,
  type MatchTimerGameState,
  type MatchTimerRecord,
} from "./matchTimer.ts";
import {
  canonicalMatchStateJson,
  decideMatchStateMove,
  isCommittedMatchStateClaim,
  normalizeCreatedMatchState,
} from "./matchStateLogic.ts";
import {
  buildMatchStateTimerStartCandidate,
  timerEvidence,
  decideMatchStateTimerClaim,
  decideMatchStateTimerStartCommit,
  prepareMatchStateTimerStart,
  timerClaimToAttach,
  validateEventTimer,
  type TimerPair,
} from "./matchStateTimerPolicy.ts";
import { MAX_MATCH_STATE_RECORD_READS } from "./matchStateTypes.ts";
import type {
  CommittedMatchMove,
  MatchStateAuthority,
  MatchStateClaimTimerRequest,
  MatchStateCreateResult,
  MatchStateMoveRequest,
  MatchStatePair,
  MatchStatePairRequest,
  MatchStateRecordRequest,
  MatchStateRecordsRequest,
  MatchStateSource,
  MatchStateStartTimerRequest,
  MatchStateSurrenderRequest,
  MatchStateSyncReadRequest,
  MatchStateSyncReadResult,
} from "./matchStateTypes.ts";

const READ_CLAIM_SQL =
  "SELECT value_json FROM match_state_claims_canonical WHERE match_id = ?";
const READ_REVISION_SQL =
  "SELECT revision FROM match_state_revisions_canonical WHERE match_id = ?";
const READ_PLAYER_SQL =
  "SELECT player_id, value_json FROM match_state_records_canonical WHERE match_id = ? AND player_id = ?";

type SourceRow = {
  invite_id: string;
  active_epoch: number | null;
  staged_epoch: number | null;
  import_id: string | null;
  digest: string | null;
};

export type MatchStateStoreOptions = {
  retiredTimer?: (identity: OrphanTimerIdentity) => boolean;
  assertTimerWriter?: () => void;
  recordTimerWriterOutcome?: (result: unknown) => void;
  now?: () => number;
  scheduleAlarm?: (
    atMs: number,
    transaction: DurableObjectTransaction,
  ) => Promise<void>;
  resolveGame?: (
    player: MatchTimerRecord,
    opponent: MatchTimerRecord,
  ) => MatchTimerGameState;
};

function fail(message: string): never {
  throw new AuthApiFailure(409, "failed-precondition", message);
}

function unavailable(message: string): never {
  throw new AuthApiFailure(503, "unavailable", message);
}

function validKey(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    !isSafeRecordKey(value)
  ) {
    throw new TypeError("match-state-invalid-key");
  }
}

function validEpoch(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TypeError("match-state-invalid-epoch");
  }
}

function validTimestamp(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError("match-state-invalid-timestamp");
  }
}

type EventTimer = { playerId: string; claim?: ClaimedTimerWrite };

function eventMatches(input: ReturnType<typeof parseMatchStateEventEffects>) {
  const matches = new Map<string, EventTimer | null>();
  for (const { matchId } of input.creations) matches.set(matchId, null);
  for (const { matchId, playerId } of input.terminalTimers) {
    if (matches.get(matchId)) fail("match-state-event-claim-conflict");
    matches.set(matchId, { playerId });
  }
  for (const { matchId, playerId, claim } of input.claims) {
    const timer = matches.get(matchId);
    if (timer && timer.playerId !== playerId)
      fail("match-state-event-claim-conflict");
    matches.set(matchId, { playerId, claim });
  }
  return matches;
}

export class MatchStateStore {
  private ongoing: { matchId: string; revision: number; epoch: number } | null =
    null;
  readonly completions: MatchCompletionOutbox;
  readonly effects: MatchEffectsOutbox;
  private readonly now: () => number;
  private readonly localTimers: LocalMatchTimerStore;
  private readonly resolveGame: NonNullable<
    MatchStateStoreOptions["resolveGame"]
  >;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly options: MatchStateStoreOptions,
  ) {
    this.now = options.now || Date.now;
    this.resolveGame = options.resolveGame || resolveMatchTimerGame;
    this.localTimers = new LocalMatchTimerStore(storage.sql);
    this.completions = new MatchCompletionOutbox(
      storage,
      this.now,
      (atMs, txn) => this.ensureAlarm(atMs, txn),
    );
    this.effects = new MatchEffectsOutbox(storage, {
      now: this.now,
      scheduleAlarm: (atMs, transaction) => this.ensureAlarm(atMs, transaction),
    });
  }

  readSource(): MatchStateSource {
    const [row] = this.storage.sql
      .exec<SourceRow>(
        "SELECT * FROM match_state_source_canonical WHERE singleton = 1",
      )
      .toArray();
    if (row) {
      validKey(row.invite_id);
      if (row.active_epoch !== null) validEpoch(row.active_epoch);
      if (row.staged_epoch !== null) validEpoch(row.staged_epoch);
      if (row.import_id !== null) validKey(row.import_id);
      if (
        (row.active_epoch === null && row.staged_epoch === null) ||
        (row.import_id === null) !== (row.digest === null) ||
        (row.digest !== null && !/^[a-f0-9]{64}$/.test(row.digest)) ||
        (row.staged_epoch !== null &&
          (row.import_id === null ||
            (row.active_epoch !== null && row.staged_epoch < row.active_epoch)))
      )
        throw new TypeError("match-state-invalid-source");
    }
    return {
      inviteId: row?.invite_id ?? null,
      epoch: row?.active_epoch ?? 0,
      status: row?.active_epoch
        ? "active"
        : row?.import_id
          ? "staged"
          : "empty",
      importId: row?.import_id ?? null,
      stagedEpoch: row?.staged_epoch ?? null,
      digest: row?.digest ?? null,
    };
  }

  private identity(input: MatchStateAuthority): MatchStateSource {
    validKey(input.inviteId);
    validEpoch(input.epoch);
    const source = this.readSource();
    if (source.inviteId !== null && source.inviteId !== input.inviteId) {
      fail("match-state-invite-conflict");
    }
    return source;
  }

  private authority(input: MatchStateAuthority): void {
    const source = this.identity(input);
    if (source.status !== "active" || source.epoch !== input.epoch) {
      unavailable("match-state-authority-unavailable");
    }
  }

  private target(input: MatchStateRecordRequest): void {
    validKey(input.matchId);
    if (
      !isCanonicalLoginUid(input.playerId) ||
      parseInviteMatchIndex(input.inviteId, input.matchId) === null
    ) {
      throw new TypeError("match-state-invalid-target");
    }
  }

  private record(matchId: string, playerId: string): RetainedMatchValue {
    const [row] = this.storage.sql
      .exec<{ value_json: string }>(
        "SELECT value_json FROM match_state_records_canonical WHERE match_id = ? AND player_id = ?",
        matchId,
        playerId,
      )
      .toArray();
    return storedMatchValue(readStoredMatchJson(row, "durable"));
  }

  private players(matchId: string) {
    const rows = this.storage.sql
      .exec<{ player_id: string; value_json: string }>(
        "SELECT player_id, value_json FROM match_state_records_canonical WHERE match_id = ? LIMIT 3",
        matchId,
      )
      .toArray();
    if (rows.length > 2) fail("match-state-ambiguous-pair");
    return rows.map((row) => ({
      uid: row.player_id,
      match: storedMatchValue(readStoredMatchJson(row, "durable"))!,
    }));
  }

  private withFinalization<T>(
    input: MatchStateAuthority,
    apply: (finalization: MatchFinalization) => T,
  ): Promise<T> {
    return this.storage.transaction(async (transaction) => {
      this.options.assertTimerWriter?.();
      const finalization = new MatchFinalization(
        this.storage.sql,
        this.completions,
        input,
        (matchId) => this.players(matchId),
        (matchId, phase, claim, at) =>
          this.resultConflict(input, matchId, phase, claim, at),
        this.now(),
      );
      const result = apply(finalization);
      if (finalization.nextAtMs !== null)
        await this.ensureAlarm(finalization.nextAtMs, transaction);
      return result === undefined ? result : this.committed(result);
    });
  }

  private revision(matchId: string): number {
    const [row] = this.storage.sql
      .exec<{ revision: number }>(READ_REVISION_SQL, matchId)
      .toArray();
    return row?.revision ?? 0;
  }

  async recoverHistory(
    cursor: HistoryRecovery,
    page: HistoryPage,
  ): Promise<void> {
    await this.withFinalization(cursor, (finish) => {
      this.authority(cursor);
      finish.recoverPage(cursor, page);
    });
  }

  async recoverCompletion(
    input: MatchStatePairRequest,
    revision: number,
  ): Promise<void> {
    this.options.assertTimerWriter?.();
    await this.withFinalization(input, (finish) => {
      this.authority(input);
      this.pairTarget(input);
      if (this.revision(input.matchId) === revision && revision > 0)
        finish.observeRound(input.matchId);
    });
  }

  private retainedResultConflict(pair: MatchStatePair): boolean {
    const { matchId, playerMatch, opponentMatch, opponentId, playerId } = pair;
    if (
      !playerMatch ||
      !opponentMatch ||
      !opponentId ||
      (pair.claim?.status !== "claimed" &&
        playerMatch.status !== "surrendered" &&
        opponentMatch.status !== "surrendered" &&
        playerMatch.timer.state !== "finished" &&
        opponentMatch.timer.state !== "finished")
    )
      return false;
    const phase = matchPhase([
      { uid: playerId, match: playerMatch },
      { uid: opponentId, match: opponentMatch },
    ]);
    return (
      phase.kind === "conflict" ||
      (phase.kind === "finished" &&
        this.resultConflict(pair, matchId, phase, pair.claim, this.now()))
    );
  }

  async recoverTimerEffect(effect: DueMatchEffect): Promise<boolean> {
    const { matchId, inviteId, epoch, playerId, opponentId } = effect;
    const receipt = this.completions.sealedResult(matchId);
    if (receipt) return !receipt.quarantined;
    const request = { matchId, inviteId, epoch, playerId, opponentId };
    const pair = this.readPair(request);
    if (pair.playerMatch?.timer.state !== "finished" || !pair.opponentMatch)
      return false;
    if (!pair.revision) return !pair.outcomeUnderReview;
    await this.recoverCompletion(request, pair.revision);
    return this.completions.sealedResult(matchId)?.quarantined === false;
  }

  private bump(matchId: string): number {
    const [row] = this.storage.sql
      .exec<{ revision: number }>(
        `INSERT INTO match_state_revisions_canonical(match_id, revision) VALUES (?, 1)
         ON CONFLICT(match_id) DO UPDATE SET revision = revision + 1
         WHERE revision < ? AND NOT EXISTS(
           SELECT 1 FROM match_completions_canonical WHERE match_id = ?1
         ) RETURNING revision`,
        matchId,
        Number.MAX_SAFE_INTEGER,
      )
      .toArray();
    if (!row) {
      if (this.completions.has(matchId)) fail("match-state-completed");
      fail("match-state-revision-exhausted");
    }
    return row.revision;
  }

  private putRecord(
    matchId: string,
    playerId: string,
    value: MatchDocument,
  ): void {
    this.storage.sql.exec(
      "INSERT INTO match_state_records_canonical(match_id, player_id, value_json) VALUES (?, ?, ?) ON CONFLICT(match_id, player_id) DO UPDATE SET value_json = excluded.value_json",
      matchId,
      playerId,
      canonicalMatchStateJson(value),
    );
  }

  private putClaim(matchId: string, value: TimerClaimDocument): void {
    this.storage.sql.exec(
      "INSERT INTO match_state_claims_canonical(match_id, value_json) VALUES (?, ?) ON CONFLICT(match_id) DO UPDATE SET value_json = excluded.value_json",
      matchId,
      canonicalMatchStateJson(value),
    );
  }

  readRecord(input: MatchStateRecordRequest): RetainedMatchValue {
    this.authority(input);
    this.target(input);
    return this.record(input.matchId, input.playerId);
  }

  readRecords(input: MatchStateRecordsRequest): RetainedMatchValue[] {
    if (
      !Array.isArray(input.requests) ||
      input.requests.length === 0 ||
      input.requests.length > MAX_MATCH_STATE_RECORD_READS
    ) {
      throw new TypeError("match-state-invalid-read-batch");
    }
    this.authority(input);
    for (const request of input.requests)
      this.target({ ...request, inviteId: input.inviteId, epoch: input.epoch });
    const rows = this.storage.sql
      .exec<{ match_id: string; player_id: string; value_json: string }>(
        `SELECT match_id, player_id, value_json FROM match_state_records_canonical WHERE ${input.requests.map(() => "(match_id = ? AND player_id = ?)").join(" OR ")}`,
        ...input.requests.flatMap(({ matchId, playerId }) => [
          matchId,
          playerId,
        ]),
      )
      .toArray();
    const records = new Map(
      rows.map((row) => [
        JSON.stringify([row.match_id, row.player_id]),
        row.value_json,
      ]),
    );
    return input.requests.map(({ matchId, playerId }) => {
      const value = records.get(JSON.stringify([matchId, playerId]));
      return storedMatchValue(
        readStoredMatchJson(
          value === undefined ? null : { value_json: value },
          "durable",
        ),
      );
    });
  }

  private pairTarget(input: MatchStatePairRequest): void {
    this.target(input);
    if (
      input.opponentId !== null &&
      (!isCanonicalLoginUid(input.opponentId) ||
        input.opponentId === input.playerId)
    ) {
      throw new TypeError("match-state-invalid-opponent");
    }
  }

  private pairRecords({
    matchId,
    playerId,
    opponentId,
  }: MatchStatePairRequest) {
    const rows = this.storage.sql
      .exec<{ player_id: string; value_json: string }>(
        `${READ_PLAYER_SQL} UNION ALL ${READ_PLAYER_SQL}`,
        matchId,
        playerId,
        matchId,
        opponentId,
      )
      .toArray();
    const read = (id: string | null) =>
      storedMatchValue(
        readStoredMatchJson(
          rows.find((row) => row.player_id === id),
          "durable",
        ),
      );
    return { playerMatch: read(playerId), opponentMatch: read(opponentId) };
  }

  readPair(input: MatchStatePairRequest): MatchStatePair {
    this.authority(input);
    this.pairTarget(input);
    const { revision, claim_json, quarantined } = this.storage.sql
      .exec<{
        revision: number | null;
        claim_json: string | null;
        quarantined: number | null;
      }>(
        `SELECT (${READ_REVISION_SQL}) AS revision, (${READ_CLAIM_SQL}) AS claim_json,
          (SELECT json_extract(review_json, '$.result') IS NOT NULL FROM match_completions_canonical WHERE match_id = ?1) AS quarantined`,
        input.matchId,
        input.matchId,
      )
      .one();
    const pair: MatchStatePair = {
      ...input,
      revision: revision ?? 0,
      ...this.pairRecords(input),
      claim: claim_json === null ? null : readStoredTimerClaim(claim_json),
    };
    if (quarantined ?? this.retainedResultConflict(pair))
      pair.outcomeUnderReview = true;
    return pair;
  }

  readSyncState(input: MatchStateSyncReadRequest): MatchStateSyncReadResult {
    if (
      input.knownRevision !== undefined &&
      (!Number.isSafeInteger(input.knownRevision) || input.knownRevision < 0)
    ) {
      throw new TypeError("match-state-invalid-revision");
    }
    this.authority(input);
    this.pairTarget(input);
    const revision = this.revision(input.matchId);
    const version = { epoch: input.epoch, revision };
    if (input.knownRevision === revision)
      return { ...version, status: "unchanged" };
    return {
      ...version,
      status: "changed",
      ...this.pairRecords(input),
    };
  }

  private initializeCreation(input: MatchStateAuthority): void {
    const source = this.identity(input);
    if (source.status === "empty") {
      this.storage.sql.exec(
        "INSERT INTO match_state_source_canonical(singleton, invite_id, active_epoch) VALUES (1, ?, ?)",
        input.inviteId,
        input.epoch,
      );
    }
    this.authority(input);
  }

  private create(input: MatchStateCreateWireRequest): MatchStateCreateResult {
    this.initializeCreation(input);
    const records: MatchStateCreateResult["records"] = [];
    const changed = new Set<string>();
    const timerCohorts = new Set<string>();
    for (const creation of input.records) {
      this.target({ ...input, ...creation });
      validKey(creation.marker);
      const creationDocument = readMatchDocument(creation.value);
      if (!creationDocument)
        throw new TypeError("match-state-invalid-creation");
      if (!timerCohorts.has(creation.matchId)) {
        this.localTimers.initializeFresh(creation.matchId);
        timerCohorts.add(creation.matchId);
      }
      const current = this.record(creation.matchId, creation.playerId);
      if (current) {
        if (!matchesCreationMarker(current, creation.marker))
          fail("match-creation-conflict");
        records.push({
          matchId: creation.matchId,
          playerId: creation.playerId,
          outcome: "already-created",
          value: current,
        });
        continue;
      }
      const value = normalizeCreatedMatchState(
        withMatchCreationMarker(creationDocument, creation.marker),
      );
      this.putRecord(creation.matchId, creation.playerId, value);
      records.push({
        matchId: creation.matchId,
        playerId: creation.playerId,
        outcome: "created",
        value,
      });
      changed.add(creation.matchId);
    }
    for (const matchId of changed) this.bump(matchId);
    return { records, changedMatchIds: [...changed] };
  }

  async createRecords(
    input: MatchStateCreateWireRequest,
  ): Promise<MatchStateCreateResult> {
    this.options.assertTimerWriter?.();
    if (!Array.isArray(input.records) || input.records.length === 0) {
      throw new TypeError("match-state-empty-creation");
    }
    return this.withFinalization(input, (finish) => {
      const result = this.create(input);
      const touched = new Set(input.records.map(({ matchId }) => matchId));
      for (const matchId of touched) finish.observeRound(matchId);
      return result;
    });
  }

  private committed<T>(result: T): T {
    this.options.recordTimerWriterOutcome?.(result);
    return result;
  }

  private assertUnfenced(
    input: MatchStateRecordRequest,
    kind: "move" | "surrender",
  ): void {
    const { claim_json, finished } = this.storage.sql
      .exec<{ claim_json: string | null; finished: number }>(
        `SELECT (${READ_CLAIM_SQL}) AS claim_json,
              EXISTS(SELECT 1 FROM match_completions_canonical WHERE match_id = ?) AS finished`,
        input.matchId,
        input.matchId,
      )
      .one();
    if (finished)
      fail(kind === "move" ? "match-move-finished" : "match-surrender-blocked");
    const claim = claim_json === null ? null : readStoredTimerClaim(claim_json);
    const pending = pendingTimerClaim(claim);
    if (!claim || (pending && pending.expiresAtMs <= this.now())) return;
    fail(
      kind === "move" && isCommittedMatchStateClaim(claim, input.inviteId)
        ? "match-move-finished"
        : `match-${kind}-blocked`,
    );
  }

  async move(
    input: MatchStateMoveRequest,
    onApplied?: (move: CommittedMatchMove) => void,
  ): Promise<SubmitMoveResponse> {
    this.options.assertTimerWriter?.();
    const { epoch, ...request } = input;
    validEpoch(epoch);
    if (!isMoveInput(request)) {
      throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
    }
    this.authority(input);
    this.target(input);
    const { matchId, playerId } = input;
    const known = this.ongoing;
    const knownOngoing =
      known?.matchId === matchId &&
      known.epoch === epoch &&
      this.revision(matchId) === known.revision;
    const candidate = knownOngoing
      ? Game.fromFen("v" in request ? request.actions.at(-1)![1] : request.fen)
      : undefined;
    const players =
      candidate && candidate.winner === undefined
        ? null
        : this.players(matchId);
    const actor = players?.find((player) => player.uid === playerId);
    const current = players
      ? (actor?.match ?? null)
      : this.record(matchId, playerId);
    const decision = decideMatchStateMove(current, request);
    const before: MatchPhase =
      players && !knownOngoing ? matchPhase(players) : { kind: "ongoing" };
    const base = {
      ok: true as const,
      inviteId: input.inviteId,
      matchId,
      actorUid: playerId,
    };
    const response: SubmitMoveResponse =
      decision.outcome === "superseded"
        ? {
            ...base,
            outcome: "superseded",
            ...supersededMatchPosition(decision.value),
          }
        : { ...base, outcome: decision.outcome };
    const applied = decision.outcome === "applied";
    if (applied) {
      requireUnfinished(before, "match-move-finished");
      if (actor) actor.match = decision.value;
    }
    const after = applied && players ? matchPhase(players) : before;
    const commit = () => {
      if (!applied) return;
      this.assertUnfenced(input, "move");
      this.putRecord(matchId, playerId, decision.value);
      return this.bump(matchId);
    };
    let revision: number | undefined;
    if (after.kind === "finished" || after.kind === "conflict") {
      const prior = this.revision(matchId);
      await this.withFinalization(input, (finish) => {
        this.authority(input);
        if (this.revision(matchId) !== prior)
          fail("match-state-revision-changed");
        revision = commit();
        finish.seal(matchId, after);
        return response;
      });
    } else {
      revision = this.storage.transactionSync(() => {
        const next = commit();
        this.committed(response);
        return next;
      });
    }
    if (revision !== undefined) {
      this.ongoing =
        after.kind === "ongoing" ? { matchId, revision, epoch } : null;
      onApplied?.({
        epoch,
        inviteId: input.inviteId,
        matchId,
        playerId,
        revision,
        value: decision.value,
      });
    }
    return response;
  }

  async surrender(
    input: MatchStateSurrenderRequest,
  ): Promise<SurrenderMatchResponse> {
    this.options.assertTimerWriter?.();
    const { epoch, ...request } = input;
    validEpoch(epoch);
    if (!isSurrenderMatchRequest(request)) {
      throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
    }
    return this.withFinalization<SurrenderMatchResponse>(input, (finish) => {
      this.authority(input);
      this.target(input);
      const players = this.players(input.matchId);
      const actor = players.find(({ uid }) => uid === input.playerId);
      const current = actor?.match ?? null;
      const state = matchSurrenderState(current);
      if (!state.exists || !actor)
        throw new AuthApiFailure(404, "not-found", "match-not-found");
      if (!state.surrendered) {
        this.assertUnfenced(input, "surrender");
        requireUnfinished(matchPhase(players), "match-surrender-blocked");
        if (!matchSurrenderHasFen(current)) fail("match-surrender-blocked");
        actor.match = writeSurrenderedMatch(current);
        this.putRecord(input.matchId, input.playerId, actor.match);
        this.bump(input.matchId);
      }
      finish.seal(input.matchId, matchPhase(players));
      return {
        ok: true,
        inviteId: input.inviteId,
        matchId: input.matchId,
        actorUid: input.playerId,
      };
    });
  }

  private timerSnapshot(input: MatchStateStartTimerRequest): MatchStatePair {
    const { epoch, ...request } = input;
    validEpoch(epoch);
    if (!isStartMatchTimerRequest(request)) {
      throw new AuthApiFailure(400, "invalid-argument", "invalid-request");
    }
    return this.readPair(input);
  }

  private resolveTimerPair(pair: MatchStatePair): TimerPair {
    const player = parseMatchTimerRecord(pair.playerMatch);
    const opponent = parseMatchTimerRecord(pair.opponentMatch);
    if (!player || !opponent || player.color === opponent.color) {
      fail("something is wrong with the game state.");
    }
    return {
      pair: {
        ...pair,
        playerMatch: readMatchDocument(pair.playerMatch)!,
        opponentMatch: readMatchDocument(pair.opponentMatch)!,
      },
      player,
      opponent,
      game: this.resolveGame(player, opponent),
    };
  }

  private retiredTimer(
    input: MatchStateStartTimerRequest,
    timer: MatchTimerRecord["timer"],
  ): boolean {
    const parsed = parseStrictMatchTimer(timer);
    return (
      parsed !== null &&
      (this.options.retiredTimer ?? isRetiredOrphanTimer)({
        inviteId: input.inviteId,
        matchId: input.matchId,
        playerId: input.playerId,
        opponentId: input.opponentId,
        turnNumber: parsed.turnNumber,
        deadlineAtMs: parsed.deadlineAtMs,
      })
    );
  }

  private assertTimerNotRetired(
    input: MatchStateStartTimerRequest,
    timer: MatchTimerRecord["timer"],
  ): void {
    if (this.retiredTimer(input, timer)) fail("match-timer-retired");
  }

  async startTimer(
    input: MatchStateStartTimerRequest,
  ): Promise<StartMatchTimerResponse> {
    this.options.assertTimerWriter?.();
    return this.storage.transactionSync(() => this.startLocalTimer(input));
  }

  private startLocalTimer(
    input: MatchStateStartTimerRequest,
  ): StartMatchTimerResponse {
    const snapshot = this.timerSnapshot(input);
    if (this.localTimers.mode(input.matchId) !== "local")
      unavailable("match-timer-cohort-missing");
    const currentTimer = parseMatchTimerRecord(snapshot.playerMatch);
    if (currentTimer) this.assertTimerNotRetired(input, currentTimer.timer);
    if (
      rawMatchTimerIsTerminal(snapshot.playerMatch) ||
      rawMatchTimerIsTerminal(snapshot.opponentMatch)
    )
      fail("game is already over.");
    const current = this.resolveTimerPair(snapshot);
    const prepared = prepareMatchStateTimerStart(current);
    const nowMs = this.now();
    validTimestamp(nowMs);
    const candidate = buildMatchStateTimerStartCandidate(prepared, nowMs);
    this.assertTimerNotRetired(input, candidate.timer);
    const marker = this.localTimers.getOrAdvance(
      input.matchId,
      input.playerId,
      input.opponentId,
      candidate,
      nowMs,
    );
    this.assertTimerNotRetired(input, marker.timer);
    if (
      prepared.existingTimer !== null &&
      marker.turnNumber === prepared.turnNumber &&
      !matchTimersEqual(marker.timer, prepared.existingTimer)
    )
      unavailable("match-timer-storage-conflict");
    return this.commitTimerStart(input, current, marker);
  }

  private commitTimerStart(
    input: MatchStateStartTimerRequest,
    current: TimerPair,
    marker: MatchTimerStartCandidate,
  ): StartMatchTimerResponse {
    this.assertTimerNotRetired(input, marker.timer);
    const decision = decideMatchStateTimerStartCommit(current, marker);
    if (decision.changed) {
      this.putRecord(input.matchId, input.playerId, decision.playerMatch);
      this.bump(input.matchId);
    }
    return this.committed<StartMatchTimerResponse>({
      ok: true,
      timer: decision.timer,
      duration: MATCH_TIMER_DURATION_MS,
    });
  }

  private async ensureAlarm(
    atMs: number,
    transaction: DurableObjectTransaction,
  ): Promise<void> {
    this.options.assertTimerWriter?.();
    if (this.options.scheduleAlarm) {
      await this.options.scheduleAlarm(atMs, transaction);
      this.options.assertTimerWriter?.();
      return;
    }
    const alarm = await transaction.getAlarm();
    this.options.assertTimerWriter?.();
    if (alarm === null || alarm > atMs) {
      await transaction.setAlarm(atMs);
      this.options.assertTimerWriter?.();
    }
  }

  async claimTimer(
    input: MatchStateClaimTimerRequest,
  ): Promise<ClaimMatchVictoryByTimerResponse> {
    this.options.assertTimerWriter?.();
    const { eventId, ...timerRequest } = input;
    if (eventId !== undefined && eventId !== null) validKey(eventId);
    const outcome = await this.withFinalization<
      ClaimMatchVictoryByTimerResponse | { ok: false; reason: "state-conflict" }
    >(input, (finish) => {
      const snapshot = this.timerSnapshot(timerRequest);
      const replay = snapshot.playerMatch?.timer.state === "finished";
      let sealedAt: number | null = null;
      if (
        replay &&
        snapshot.revision > 0 &&
        snapshot.playerMatch &&
        snapshot.opponentMatch
      ) {
        const receipt = finish.seal(
          input.matchId,
          matchPhase([
            { uid: input.playerId, match: snapshot.playerMatch },
            { uid: input.opponentId, match: snapshot.opponentMatch },
          ]),
        );
        if (receipt?.quarantined)
          return { ok: false, reason: "state-conflict" };
        sealedAt = receipt?.completedAtMs ?? null;
      }
      if (snapshot.playerMatch)
        this.assertTimerNotRetired(timerRequest, snapshot.playerMatch.timer);
      const current = this.resolveTimerPair(snapshot);
      validTimestamp(finish.nowMs);
      const evidence = timerEvidence(
        snapshot.claim,
        input,
        current.player.timer,
        finish.nowMs,
        replay && snapshot.claim?.status === "claimed"
          ? []
          : this.localTimers.readMarkers(input.matchId),
      );
      const decision = decideMatchStateTimerClaim(
        current,
        input,
        finish.nowMs,
        sealedAt,
        evidence,
      );
      if (decision.changed) {
        this.validateTimerEvidence(
          input,
          input.matchId,
          { uid: input.playerId, match: current.pair.playerMatch },
          { uid: input.opponentId, match: current.pair.opponentMatch },
          { ...evidence, claim: decision.claim },
          {
            nowMs: finish.nowMs,
            source: "local",
            game: current.game,
            sealedAt,
          },
        );
        if (!replay) {
          this.putRecord(input.matchId, input.playerId, decision.playerMatch);
          this.bump(input.matchId);
        }
        this.putClaim(input.matchId, decision.claim);
      }
      const repairImportedEvent =
        snapshot.revision === 0 && !!eventId && !snapshot.outcomeUnderReview;
      finish.includeDeadline(
        this.effects.insertTimerClaim(input, decision.claimedAtMs, {
          replayOnly: replay && !repairImportedEvent,
        }),
      );
      if (!replay) {
        finish.seal(
          input.matchId,
          matchPhase([
            { uid: input.playerId, match: decision.playerMatch },
            { uid: input.opponentId, match: current.pair.opponentMatch },
          ]),
          "validated-timer",
        );
      }
      return { ok: true };
    });
    if (!outcome.ok) fail("match-state-event-claim-conflict");
    return outcome;
  }

  private resultConflict(
    authority: MatchStateAuthority,
    matchId: string,
    { timer, result }: FinishedMatch,
    claim: RetainedTimerClaim,
    nowMs: number,
  ) {
    if (!timer)
      return (
        claim?.status === "claimed" &&
        !timerClaimIdentityMatches(
          claim,
          result.winnerUid,
          result.loserUid,
          authority.inviteId,
        )
      );
    try {
      const { actor, opponent } = timer;
      const current = this.readTimerEvidence(
        authority,
        matchId,
        actor,
        opponent,
        claim,
        nowMs,
      );
      this.validateTimerEvidence(authority, matchId, actor, opponent, current, {
        nowMs,
        source: "local",
      });
      return false;
    } catch (error) {
      if (error instanceof AuthApiFailure && error.status === 409) return true;
      throw error;
    }
  }

  private applyEventTimer(
    authority: MatchStateAuthority,
    matchId: string,
    { playerId, claim }: EventTimer,
    players: ReturnType<MatchStateStore["players"]>,
    changed: Set<string>,
    nowMs: number,
  ): boolean {
    const actor = players.find(({ uid }) => uid === playerId);
    const opponent = players.find(({ uid }) => uid !== playerId);
    if (!actor || (claim && opponent?.uid !== claim.opponentId))
      fail("match-state-event-match-missing");
    const finished = matchTimerEquals(actor.match, MATCH_TIMER_TERMINAL);
    if (!finished)
      requireUnfinished(matchPhase(players), "match-state-completed");
    if (finished && !claim) return false;
    const receipt = finished
      ? this.completions.sealedResult(matchId)
      : undefined;
    if (receipt?.quarantined) fail("match-state-event-claim-conflict");
    const [row] = this.storage.sql
      .exec<{ value_json: string }>(READ_CLAIM_SQL, matchId)
      .toArray();
    const retained = row ? readStoredTimerClaim(row.value_json) : null;
    const evidence = this.readTimerEvidence(
      authority,
      matchId,
      actor,
      opponent,
      retained,
      nowMs,
    );
    const existing = evidence.claim;
    const attach = claim && timerClaimToAttach(existing, claim, nowMs);
    if (finished && !attach) return false;
    const validated = this.validateTimerEvidence(
      authority,
      matchId,
      actor,
      opponent,
      attach ? { ...evidence, claim: attach } : evidence,
      {
        nowMs,
        source: "event",
        sealedAt: receipt?.completedAtMs ?? null,
      },
    );
    if (attach) this.putClaim(matchId, attach);
    if (retained && !existing && !attach && validated && opponent) {
      const { timer } = validated;
      this.putClaim(
        matchId,
        createClaimedTimerDocument({
          schemaVersion: 1,
          status: "claimed",
          inviteId: authority.inviteId,
          playerId,
          opponentId: opponent.uid,
          turnNumber: timer.turnNumber,
          timer,
          claimedAtMs: nowMs,
          expiresAtMs: null,
        }),
      );
    } else if (!finished && validated && !validated.recorded && opponent) {
      // Preserve an imported clock before replacing the only running document.
      this.localTimers.getOrAdvance(
        matchId,
        playerId,
        opponent.uid,
        {
          timer: validated.timer,
          turnNumber: validated.timer.turnNumber,
        },
        nowMs,
      );
    }
    if (!finished) {
      actor.match = writeRetainedMatchTerminalTimer(actor.match);
      this.putRecord(matchId, playerId, actor.match);
      if (!changed.has(matchId)) this.bump(matchId);
      changed.add(matchId);
    }
    return true;
  }

  private readTimerEvidence(
    authority: MatchStateAuthority,
    matchId: string,
    actor: MatchSide,
    opponent: MatchSide | undefined,
    claim: RetainedTimerClaim,
    nowMs: number,
  ) {
    return timerEvidence(
      claim,
      {
        inviteId: authority.inviteId,
        playerId: actor.uid,
        opponentId: opponent?.uid,
      },
      actor.match.timer,
      nowMs,
      this.localTimers.readMarkers(matchId),
    );
  }

  private validateTimerEvidence(
    authority: MatchStateAuthority,
    matchId: string,
    actor: MatchSide,
    opponent: MatchSide | undefined,
    {
      claim: evidence,
      marker,
      opponentMarker,
    }: ReturnType<typeof timerEvidence>,
    {
      nowMs,
      source,
      game,
      sealedAt = null,
    }: {
      nowMs: number;
      source: "local" | "event";
      game?: MatchTimerGameState;
      sealedAt?: number | null;
    },
  ): { timer: RunningMatchTimer; recorded: boolean } | null {
    const playerId = actor.uid;
    if (
      actor.match.timer.state !== "running" &&
      !evidence &&
      !marker &&
      !opponentMarker &&
      (!opponent || opponent.match.timer.state === "idle")
    )
      return null;
    if (
      !opponent ||
      (evidence &&
        !timerClaimIdentityMatches(
          evidence,
          playerId,
          opponent.uid,
          authority.inviteId,
        ))
    )
      fail("match-state-event-claim-conflict");
    const timer = validateEventTimer(
      actor.match,
      opponent.match,
      game ?? this.resolveGame(actor.match, opponent.match),
      marker,
      evidence,
      nowMs,
      opponentMarker,
      source,
    );
    if (!timer) return null;
    if (sealedAt !== null && timer.deadlineAtMs > sealedAt)
      fail("match-state-event-claim-conflict");
    this.assertTimerNotRetired(
      { ...authority, matchId, playerId, opponentId: opponent.uid },
      timer,
    );
    return { timer, recorded: !!marker || evidence?.timer.state === "running" };
  }

  async applyEventEffects(
    value: MatchStateEventEffectsWireRequest,
  ): Promise<MatchStateCreateResult> {
    this.options.assertTimerWriter?.();
    const input = parseMatchStateEventEffects(value);
    const payloadJson = canonicalMatchStateJson(input);
    const operationDigest = await sha256Hex(payloadJson);
    return this.withFinalization(input, (finish) => {
      const [receipt] = this.storage.sql
        .exec<{ payload_json: string }>(
          "SELECT payload_json FROM match_state_event_receipts_canonical WHERE operation_id = ?",
          input.operationId,
        )
        .toArray();
      if (receipt) {
        this.authority(input);
        if (receipt.payload_json !== payloadJson)
          fail("match-state-event-effect-conflict");
        return { records: [], changedMatchIds: [] };
      }
      const created = input.creations.length
        ? this.create({ ...input, records: input.creations })
        : (this.authority(input), { records: [], changedMatchIds: [] });
      const changed = new Set(created.changedMatchIds);
      for (const [matchId, timer] of eventMatches(input)) {
        const players = this.players(matchId);
        const validated =
          timer &&
          this.applyEventTimer(
            input,
            matchId,
            timer,
            players,
            changed,
            finish.nowMs,
          );
        const phase = matchPhase(players);
        if (timer?.claim && phase.kind !== "finished")
          fail("match-state-event-claim-conflict");
        finish.seal(matchId, phase, validated ? "validated-timer" : "retained");
      }
      this.storage.sql.exec(
        "INSERT INTO match_state_event_receipts_canonical(operation_id, payload_json, operation_digest) VALUES (?, ?, ?)",
        input.operationId,
        payloadJson,
        operationDigest,
      );
      return { records: created.records, changedMatchIds: [...changed] };
    });
  }
}
