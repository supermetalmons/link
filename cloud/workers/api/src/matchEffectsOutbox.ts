import { AuthApiFailure } from "./authErrors.ts";
import { canonicalMatchStateJson } from "./matchStateLogic.ts";
import type { MatchStateClaimTimerRequest } from "./matchStateTypes.ts";
import {
  createTimerClaimEffectPayload,
  matchesStoredTimerEffect,
  matchEffectStorageKey,
  readDueMatchEffect,
  type DueMatchEffect,
  type MatchEffectTarget,
} from "./matchEffectCodec.ts";

type MatchEffectsOutboxOptions = {
  now: () => number;
  scheduleAlarm: (
    atMs: number,
    transaction: DurableObjectTransaction,
  ) => Promise<void>;
};

type DueEffectRow = {
  effect_id: string;
  payload_json: string;
  next_at_ms: number;
  attempts: number;
};

const RETRY_EFFECT_SQL = `UPDATE match_state_effects_canonical
  SET next_at_ms = ?, attempts = MIN(attempts + 1, ${Number.MAX_SAFE_INTEGER})
  WHERE effect_id = ? AND completed_at_ms IS NULL`;

function decodeEffect(row: DueEffectRow): DueMatchEffect {
  const effect = readDueMatchEffect(row);
  if (effect.effectId !== row.effect_id)
    throw new TypeError("match-state-invalid-effect");
  return effect;
}

function validTimestamp(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError("match-state-invalid-timestamp");
  }
}

export class MatchEffectsOutbox {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly options: MatchEffectsOutboxOptions,
  ) {}

  insertTimerClaim(
    input: MatchStateClaimTimerRequest,
    claimedAtMs: number,
    { replayOnly = false } = {},
  ): number | null {
    const effect = createTimerClaimEffectPayload(input, claimedAtMs);
    const effectId = effect.effectId;
    const [existing] = this.storage.sql
      .exec<{ payload_json: string; next_at_ms: number | null }>(
        "SELECT payload_json, next_at_ms FROM match_state_effects_canonical WHERE effect_id = ?",
        effectId,
      )
      .toArray();
    if (existing) {
      if (!matchesStoredTimerEffect(existing.payload_json, input))
        throw new AuthApiFailure(
          409,
          "failed-precondition",
          "match-state-effect-conflict",
        );
      return existing.next_at_ms;
    }
    if (replayOnly) return null;
    const nowMs = this.options.now();
    validTimestamp(nowMs);
    this.storage.sql.exec(
      "INSERT INTO match_state_effects_canonical(effect_id, payload_json, state, next_at_ms, attempts) VALUES (?, ?, 'pending', ?, 0)",
      effectId,
      canonicalMatchStateJson(effect),
      nowMs,
    );
    return nowMs;
  }

  private dueRows(nowMs: number, limit: number): DueEffectRow[] {
    validTimestamp(nowMs);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new TypeError("match-state-invalid-effect-limit");
    return this.storage.sql
      .exec<DueEffectRow>(
        "SELECT effect_id, payload_json, next_at_ms, attempts FROM match_state_effects_canonical WHERE next_at_ms <= ? ORDER BY next_at_ms, effect_id LIMIT ?",
        nowMs,
        limit,
      )
      .toArray();
  }

  listDueEffects(nowMs = this.options.now(), limit = 20): DueMatchEffect[] {
    return this.dueRows(nowMs, limit).map(decodeEffect);
  }

  scanDueEffects(nowMs: number, limit: number) {
    const effects: DueMatchEffect[] = [];
    const invalid: DueEffectRow[] = [];
    for (const row of this.dueRows(nowMs, limit)) {
      try {
        effects.push(decodeEffect(row));
      } catch {
        invalid.push(row);
      }
    }
    return {
      effects,
      invalid: invalid.length
        ? {
            count: invalid.length,
            retry: (atMs: number) => this.retryInvalid(invalid, atMs),
          }
        : null,
    };
  }

  nextEffectAt(): number | null {
    return this.storage.sql
      .exec<{ next_at_ms: number | null }>(
        "SELECT MIN(next_at_ms) AS next_at_ms FROM match_state_effects_canonical",
      )
      .one().next_at_ms;
  }

  completeEffect(target: MatchEffectTarget): void {
    const nowMs = this.options.now();
    validTimestamp(nowMs);
    this.storage.sql.exec(
      "UPDATE match_state_effects_canonical SET state = 'completed', next_at_ms = NULL, completed_at_ms = ? WHERE effect_id = ? AND completed_at_ms IS NULL",
      nowMs,
      matchEffectStorageKey(target),
    );
  }

  retryEffect(target: MatchEffectTarget, atMs: number): Promise<void> {
    return this.reschedule(atMs, () => {
      return this.storage.sql.exec(
        RETRY_EFFECT_SQL,
        atMs,
        matchEffectStorageKey(target),
      ).rowsWritten;
    });
  }

  private retryInvalid(rows: DueEffectRow[], atMs: number): Promise<void> {
    return this.reschedule(atMs, () => {
      let written = 0;
      for (const row of rows) {
        written += this.storage.sql.exec(
          `${RETRY_EFFECT_SQL} AND payload_json = ? AND next_at_ms = ? AND attempts = ?`,
          atMs,
          row.effect_id,
          row.payload_json,
          row.next_at_ms,
          row.attempts,
        ).rowsWritten;
      }
      return written;
    });
  }

  private async reschedule(atMs: number, update: () => number): Promise<void> {
    validTimestamp(atMs);
    await this.storage.transaction(async (transaction) => {
      if (update() > 0) await this.options.scheduleAlarm(atMs, transaction);
    });
  }
}
