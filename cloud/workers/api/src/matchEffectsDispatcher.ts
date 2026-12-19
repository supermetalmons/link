import type { MatchEffectsOutbox } from "./matchEffectsOutbox.ts";
import {
  captureMatchEffectTarget,
  matchEffectLogIdentity,
  prepareMatchEffectProgress,
  type DueMatchEffect,
} from "./matchEffectCodec.ts";
import { commitEventMutations } from "./eventD1.ts";
import { withEventWriteAdmission } from "./eventWriteAdmission.ts";
import { ensureRetainedEventProgressWorkflow } from "./eventProgressDispatch.ts";
import { summarizeError } from "./errorSummary.ts";
import { logRecoveryEvent } from "./recoveryReporting.ts";
import { assertProfileBackgroundMutationsEnabled } from "./profileCanonicalActivation.ts";

const EFFECT_RETRY_MS = 60_000;

type MatchEffectsStore = Pick<
  MatchEffectsOutbox,
  "scanDueEffects" | "completeEffect" | "retryEffect" | "nextEffectAt"
>;

type MatchEffectsDependencies = {
  deliver: (effect: DueMatchEffect) => Promise<void>;
  scheduleAlarm: (atMs: number) => Promise<void>;
  now?: () => number;
};

export function createMatchEffectDelivery(env: Env) {
  return async (effect: DueMatchEffect): Promise<void> => {
    await assertProfileBackgroundMutationsEnabled(env);
    const prepared = prepareMatchEffectProgress(effect);
    if (!prepared) return;
    const plan = await prepared;
    await withEventWriteAdmission(
      env.EVENT_DB,
      { kind: "match-effect" },
      (admission) =>
        commitEventMutations(
          env.EVENT_DB,
          [
            {
              kind: "progress-outbox",
              outboxId: plan.outboxId,
              value: plan.outbox,
            },
          ],
          { admission },
        ),
    );
    await ensureRetainedEventProgressWorkflow(env, plan);
  };
}

export class MatchEffectsDispatcher {
  private pending: Promise<void> | null = null;
  private readonly now: () => number;
  private readonly effects: MatchEffectsStore;
  private readonly dependencies: MatchEffectsDependencies;

  constructor(
    effects: MatchEffectsStore,
    dependencies: MatchEffectsDependencies,
  ) {
    this.effects = effects;
    this.dependencies = dependencies;
    this.now = dependencies.now ?? (() => Date.now());
  }

  dispatch(): Promise<void> {
    if (this.pending) return this.pending;
    const pending = this.flush();
    this.pending = pending;
    void pending
      .finally(() => {
        if (this.pending === pending) this.pending = null;
      })
      .catch(() => undefined);
    return pending;
  }

  private async flush(): Promise<void> {
    const { effects, invalid } = this.effects.scanDueEffects(this.now(), 20);
    for (const effect of effects) {
      const target = captureMatchEffectTarget(effect);
      try {
        await this.dependencies.deliver(effect);
        this.effects.completeEffect(target);
      } catch (error) {
        await this.effects.retryEffect(target, this.now() + EFFECT_RETRY_MS);
        console.error({
          event: "canonical_match_effect_retry",
          ...matchEffectLogIdentity(effect),
          kind: error instanceof Error ? error.name : "unknown",
          error: summarizeError(error),
        });
      }
    }
    if (invalid) {
      await invalid.retry(this.now() + EFFECT_RETRY_MS);
      logRecoveryEvent(console, "error", {
        event: "canonical_match_effect_invalid",
        count: invalid.count,
      });
    }
    const next = this.effects.nextEffectAt();
    if (next !== null) await this.dependencies.scheduleAlarm(next);
  }
}
