import {
  bindings,
  defineConfig,
  defineWorker,
  exports,
  triggers,
} from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const apiWorker = defineWorker({
  name: "mons-link-api",
  compatibilityDate: "2026-08-09",
  compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
  workersDev: false,
  previewUrls: false,
  placement: { mode: "smart" },
  observability: {
    enabled: true,
    headSamplingRate: 0.1,
    logs: {
      enabled: true,
      headSamplingRate: 0.1,
      invocationLogs: false,
      persist: true,
    },
    traces: { enabled: false },
  },
  domains: ["api.mons.link"],
  entrypoint,
  exports: {
    InviteReactions: exports.durableObject({ storage: "sqlite" }),
    EventUpdates: exports.durableObject({ storage: "sqlite" }),
    EventProgressWorkflow: exports.workflow({
      name: "mons-link-event-progress-data1",
    }),
    EventPrizeWithdrawalWorkflow: exports.workflow({
      name: "mons-link-event-prize-withdrawal-data1",
    }),
  },
  triggers: [
    triggers.scheduled({ schedule: "*/5 * * * *" }),
    triggers.queue({
      name: "mons-link-auth-recovery-data1",
      maxBatchSize: 1,
      maxBatchTimeout: 1,
      maxRetries: 100,
      retryDelay: 60,
      maxConcurrency: 1,
    }),
    triggers.queue({
      name: "mons-link-telegram-delivery-data1",
      maxBatchSize: 1,
      maxBatchTimeout: 0,
      maxRetries: 100,
      deadLetterQueue: "mons-link-telegram-delivery-data1-dlq",
      maxConcurrency: 1,
    }),
    triggers.queue({
      name: "mons-link-wager-settlement-data1",
      maxBatchSize: 1,
      maxBatchTimeout: 0,
      maxRetries: 100,
      deadLetterQueue: "mons-link-wager-settlement-data1-dlq",
      maxConcurrency: 1,
    }),
    triggers.queue({
      name: "mons-link-telegram-projection-data1",
      maxBatchSize: 5,
      maxBatchTimeout: 1,
      maxRetries: 20,
      deadLetterQueue: "mons-link-telegram-projection-data1-dlq",
      maxConcurrency: 5,
    }),
    triggers.queue({
      name: "mons-link-profile-game-projection-data1",
      maxBatchSize: 1,
      maxBatchTimeout: 1,
      maxRetries: 100,
      maxConcurrency: 5,
    }),
    triggers.queue({
      name: "mons-link-event-profile-game-projection-data1",
      maxBatchSize: 1,
      maxBatchTimeout: 1,
      maxRetries: 100,
      maxConcurrency: 5,
    }),
  ],
});

export default defineConfig({
  accountId: "e25f90fc073ea309b54b8b5144bf28e0",
  worker: {
    ...apiWorker,
    env: {
      APPLE_AUDIENCES: bindings.text("link.mons"),
      MOVE_PROTOCOL: bindings.text(
        "v2" as "transition" | "v2" | "v2-snapshots",
      ),
      AUTH_MUTATIONS_DISABLED: bindings.text("false"),
      EVENT_DB_BOOKMARK_EPOCH: bindings.text(
        "446cba4b-31c0-4c5e-8daa-af7d235fbe0f",
      ),
      SESSION_JWT_KEYS: bindings.secret(),
      HELIUS_RPC_API_KEY: bindings.secret(),
      EVENT_PRIZE_ADMIN_PRIVATE_KEY: bindings.secret(),
      TELEGRAM_BOT_TOKEN: bindings.secret(),
      TELEGRAM_EXTRA_CHAT_ID: bindings.secret(),
      TELEGRAM_QUEUE_BRIDGE_SECRET: bindings.secret(),
      X_CLIENT_ID: bindings.secret(),
      X_CLIENT_SECRET: bindings.secret(),
      PROFILE_GAMES_DB: bindings.d1({
        name: "mons-link-profile-games-enam",
        id: "aea8a323-ba3b-4f1e-9a34-32c5a5b85a39",
      }),
      AUTH_STATE_DB: bindings.d1({
        name: "mons-link-auth-state-enam",
        id: "1f8a45b0-e01f-402a-8f83-699254387c5a",
      }),
      TELEGRAM_DB: bindings.d1({
        name: "mons-link-telegram-enam",
        id: "1cf2a7f7-e6d3-4f79-a30d-6151fb6e218b",
      }),
      EVENT_PRIZE_WITHDRAWALS_DB: bindings.d1({
        name: "mons-link-event-prize-withdrawals-enam",
        id: "2b1b5ada-ae99-4d05-8cbb-63f968d06f4c",
      }),
      PROFILE_DB: bindings.d1({
        name: "mons-link-profiles-enam",
        id: "f4115f7f-e9bf-42d6-8a21-eca6837c168d",
      }),
      EVENT_DB: bindings.d1({
        name: "mons-link-events-enam",
        id: "446cba4b-31c0-4c5e-8daa-af7d235fbe0f",
      }),
      AUTH_RECOVERY_QUEUE: bindings.queue({
        name: "mons-link-auth-recovery-data1",
      }),
      TELEGRAM_DELIVERY_QUEUE: bindings.queue({
        name: "mons-link-telegram-delivery-data1",
      }),
      WAGER_SETTLEMENT_QUEUE: bindings.queue({
        name: "mons-link-wager-settlement-data1",
      }),
      TELEGRAM_PROJECTION_QUEUE: bindings.queue({
        name: "mons-link-telegram-projection-data1",
      }),
      PROFILE_GAME_PROJECTION_QUEUE: bindings.queue({
        name: "mons-link-profile-game-projection-data1",
      }),
      EVENT_PROFILE_GAME_PROJECTION_QUEUE: bindings.queue({
        name: "mons-link-event-profile-game-projection-data1",
      }),
      INVITE_REACTIONS: bindings.durableObject<
        typeof apiWorker,
        "InviteReactions"
      >({ worker: apiWorker, exportName: "InviteReactions" }),
      EVENT_UPDATES: bindings.durableObject<typeof apiWorker, "EventUpdates">({
        worker: apiWorker,
        exportName: "EventUpdates",
      }),
      EVENT_PROGRESS_WORKFLOW: bindings.workflow<
        typeof apiWorker,
        "EventProgressWorkflow"
      >({
        worker: apiWorker,
        exportName: "EventProgressWorkflow",
        name: "mons-link-event-progress-data1",
      }),
      EVENT_PRIZE_WITHDRAWAL_WORKFLOW: bindings.workflow<
        typeof apiWorker,
        "EventPrizeWithdrawalWorkflow"
      >({
        worker: apiWorker,
        exportName: "EventPrizeWithdrawalWorkflow",
        name: "mons-link-event-prize-withdrawal-data1",
      }),
      NFT_RATE_LIMITER: bindings.rateLimit({
        namespace: "1616095643",
        simple: { limit: 10, period: 60 },
      }),
      AUTH_RATE_LIMITER: bindings.rateLimit({
        namespace: "1616095644",
        simple: { limit: 20, period: 60 },
      }),
      MOVE_RATE_LIMITER: bindings.rateLimit({
        namespace: "1616095646",
        simple: { limit: 120, period: 60 },
      }),
      REACTION_RATE_LIMITER: bindings.rateLimit({
        namespace: "1616095645",
        simple: { limit: 60, period: 60 },
      }),
      MATCH_SYNC_RATE_LIMITER: bindings.rateLimit({
        namespace: "1616095647",
        simple: { limit: 600, period: 60 },
      }),
    },
  },
});
