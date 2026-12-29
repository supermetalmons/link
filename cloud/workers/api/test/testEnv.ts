import {
  createWorkflowBatchFixture,
  unexpectedWorkflowSubscription,
} from "./workflowFixture.ts";

const queue = {
  metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }),
  send: async () => ({
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
  }),
  sendBatch: async () => ({
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
  }),
} satisfies Queue;

const rateLimit = {
  limit: async () => ({ success: true }),
} satisfies RateLimit;

const unexpectedInviteReactions = (): never => {
  throw new Error("test-invite-reactions-not-configured");
};
const inviteReactions = {
  newUniqueId: unexpectedInviteReactions,
  idFromName: unexpectedInviteReactions,
  idFromString: unexpectedInviteReactions,
  get: unexpectedInviteReactions,
  getByName: unexpectedInviteReactions,
  jurisdiction: unexpectedInviteReactions,
} satisfies Env["INVITE_REACTIONS"];

const workflowInstance = {
  id: "test-workflow-instance",
  delete: async () => undefined,
  pause: async () => undefined,
  restart: async () => undefined,
  resume: async () => undefined,
  sendEvent: async () => undefined,
  status: async () => ({ status: "complete" as const }),
  subscribe: unexpectedWorkflowSubscription,
  terminate: async () => undefined,
} satisfies WorkflowInstance;

const workflow = {
  create: async () => workflowInstance,
  createBatch: createWorkflowBatchFixture(async () => [workflowInstance]),
  deleteBatch: async () => ({ deleted: [], errors: [] }),
  get: async () => workflowInstance,
} satisfies Workflow;

const d1Meta = {
  changed_db: false,
  changes: 0,
  duration: 0,
  last_row_id: 0,
  rows_read: 0,
  rows_written: 0,
  size_after: 0,
};
async function d1Raw<T = unknown[]>(options: {
  columnNames: true;
}): Promise<[string[], ...T[]]>;
async function d1Raw<T = unknown[]>(options?: {
  columnNames?: false;
}): Promise<T[]>;
async function d1Raw<T = unknown[]>(options?: {
  columnNames?: boolean;
}): Promise<T[] | [string[], ...T[]]> {
  return options?.columnNames ? [[]] : [];
}
const d1Statement: D1PreparedStatement = {
  all: async () => ({ success: true, results: [], meta: d1Meta }),
  bind: () => d1Statement,
  first: async () => null,
  raw: d1Raw,
  run: async () => ({ success: true, results: [], meta: d1Meta }),
};
const profileGamesDb = {
  batch: async <T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> =>
    Promise.all(
      statements.map((statement) =>
        statement === applicationControlStatement ||
        statements[1] === applicationAdmissionStatement ||
        statement === applicationAdmissionStatement
          ? statement.all<T>()
          : d1Statement.all<T>(),
      ),
    ),
  dump: async () => new ArrayBuffer(0),
  exec: async () => ({ count: 0, duration: 0 }),
  prepare: (query: string): D1PreparedStatement =>
    query.includes("application_data_admissions")
      ? applicationAdmissionStatement
      : query.includes("application_data_control")
        ? applicationControlStatement
        : query.includes("match_state_control") ||
            query.includes("match_state_write_admissions")
          ? matchStateStatement(query)
          : query.includes("invite_source_control") ||
              query.includes("invite_source_write_admissions")
            ? inviteSourceStatement(query)
            : query.includes("automatch_runtime_control") ||
                query.includes("automatch_write_admissions")
              ? automatchStatement(query)
              : query.includes("match_presentation_control")
                ? presentationControlStatement
                : d1Statement,
  withSession: (): D1DatabaseSession => ({
    prepare: (query: string): D1PreparedStatement =>
      profileGamesDb.prepare(query),
    batch: profileGamesDb.batch,
    getBookmark: () => null,
  }),
} satisfies D1Database;

const applicationControlStatement: D1PreparedStatement = {
  bind: () => applicationControlStatement,
  first: d1Statement.first,
  run: d1Statement.run,
  raw: d1Statement.raw,
  all: async <T>() => ({
    success: true,
    results: [
      {
        singleton: 1,
        generation: 1,
        data_epoch: 1,
        phase: "active",
        migration_id: null,
      } as T,
    ],
    meta: d1Meta,
  }),
};

const applicationAdmissionStatement: D1PreparedStatement = {
  bind: () => applicationAdmissionStatement,
  first: d1Statement.first,
  all: async () => ({
    success: true,
    results: [],
    meta: { ...d1Meta, changes: 1 },
  }),
  raw: d1Statement.raw,
  run: async () => ({
    success: true,
    results: [],
    meta: { ...d1Meta, changes: 1 },
  }),
};

function matchStateStatement(query: string): D1PreparedStatement {
  const row = {
    backend: "durable",
    state: "active",
    epoch: 2,
    freeze_generation: 0,
    ...(query.includes("move_write_control")
      ? { move_state: "active", move_revision: 1 }
      : {}),
    candidate_version_id: null,
    import_id: null,
    source_digest: null,
    source_record_count: null,
    source_claim_count: null,
    source_bundle_count: null,
    fence_digest: null,
    verified_digest: null,
    verified_at_ms: null,
    activated_at_ms: null,
  };
  return {
    all: async <T>() => ({ success: true, results: [row as T], meta: d1Meta }),
    raw: d1Statement.raw,
    bind: () => matchStateStatement(query),
    run: async () => ({
      success: true,
      results: [],
      meta: { ...d1Meta, changes: 1 },
    }),
    first: async <T>() => row as T,
  };
}

const presentationControlStatement: D1PreparedStatement = {
  all: d1Statement.all,
  raw: d1Statement.raw,
  run: d1Statement.run,
  bind: () => presentationControlStatement,
  first: async <T>() =>
    ({
      phase: "durable",
      candidate_version_id: "00000000-0000-4000-8000-000000000001",
      migration_id: "00000000-0000-4000-8000-000000000002",
      capture_started_at_ms: 1,
      source_digest: "a".repeat(64),
      source_count: 0,
      verification_digest: "b".repeat(64),
      verified_at_ms: 2,
      activated_at_ms: 3,
    }) as T,
};

function inviteSourceStatement(
  query: string,
  bindings: unknown[] = [],
): D1PreparedStatement {
  return {
    all: d1Statement.all,
    raw: d1Statement.raw,
    run: d1Statement.run,
    bind: (...values) => inviteSourceStatement(query, values),
    first: async <T>() =>
      (query.includes("INSERT INTO invite_source_write_admissions")
        ? { admission_id: bindings[0] }
        : {
            backend: "d1",
            state: "active",
            epoch: 1,
            freeze_generation: 0,
            candidate_version_id: "00000000-0000-4000-8000-000000000001",
            source_digest: "a".repeat(64),
            import_digest: "a".repeat(64),
            verified_at_ms: 2,
            activated_at_ms: 3,
            metadata_json: null,
          }) as T,
  };
}

function automatchStatement(
  query: string,
  bindings: unknown[] = [],
): D1PreparedStatement {
  const row = query.includes("INSERT INTO automatch_write_admissions")
    ? {
        admission_id: bindings[0],
        kind: bindings[1],
        created_at_ms: bindings[2],
        backend: "d1",
        epoch: 1,
        freeze_generation: 0,
      }
    : {
        backend: "d1",
        state: "active",
        epoch: 1,
        freeze_generation: 0,
        staged_at_ms: 1,
        candidate_version_id: "00000000-0000-4000-8000-000000000001",
        imported_at_ms: 2,
        source_digest: "a".repeat(64),
        import_digest: "a".repeat(64),
        activated_at_ms: 3,
        metadata_json: null,
      };
  return {
    all: async <T>() => ({ success: true, results: [row as T], meta: d1Meta }),
    raw: d1Statement.raw,
    run: d1Statement.run,
    bind: (...values) => automatchStatement(query, values),
    first: async <T>() => row as T,
  };
}

const canonicalControlStatement: D1PreparedStatement = {
  all: async <T>() => ({
    success: true,
    results: [{ state: "active" } as T],
    meta: d1Meta,
  }),
  bind: () => canonicalControlStatement,
  first: async <T>() => ({ state: "active" }) as T,
  raw: d1Statement.raw,
  run: d1Statement.run,
};
const wagerControlStatement: D1PreparedStatement = {
  all: d1Statement.all,
  raw: d1Statement.raw,
  run: d1Statement.run,
  bind: () => wagerControlStatement,
  first: async <T>() =>
    ({
      storage_mode: "d1",
      freeze_generation: 0,
      updated_at_ms: 1,
    }) as T,
};
const wagerBalanceStatement: D1PreparedStatement = {
  all: d1Statement.all,
  raw: d1Statement.raw,
  run: d1Statement.run,
  bind: () => wagerBalanceStatement,
  first: async <T>() =>
    ({
      storage_mode: "d1",
      freeze_generation: 0,
      balance_player_uid: null,
      frozen_json: null,
      revision: null,
    }) as T,
};
const wagerStateActivation = {
  activation_epoch: 1,
  verified_at_ms: 1,
  activated_at_ms: 1,
  invite_id: null,
  match_id: null,
  wager_json: null,
  resolution_marker: null,
  revision: null,
};
const wagerStateStatement: D1PreparedStatement = {
  all: async <T>() => ({
    success: true,
    results: [wagerStateActivation as T],
    meta: d1Meta,
  }),
  raw: d1Statement.raw,
  run: d1Statement.run,
  bind: () => wagerStateStatement,
  first: async <T>() => wagerStateActivation as T,
};
const profileDb = {
  ...profileGamesDb,
  withSession: () => ({
    prepare: (query: string): D1PreparedStatement => profileDb.prepare(query),
    batch: profileGamesDb.batch,
    getBookmark: () => null,
  }),
  prepare: (query: string): D1PreparedStatement =>
    query.includes("wager_state_activation")
      ? wagerStateStatement
      : query.includes("wager_reservation_runtime_control")
        ? query.includes("wager_frozen_balances")
          ? wagerBalanceStatement
          : wagerControlStatement
        : query.includes("profile_canonical_control")
          ? canonicalControlStatement
          : d1Statement,
} satisfies D1Database;

const telegramStatement: D1PreparedStatement = {
  all: d1Statement.all,
  bind: () => telegramStatement,
  raw: d1Statement.raw,
  run: d1Statement.run,
  first: async <T>() => ({ storage_mode: "d1" }) as T,
};
const telegramDb = {
  ...profileGamesDb,
  prepare: () => telegramStatement,
} satisfies D1Database;

function eventAdmissionStatement(query: string): D1PreparedStatement {
  return {
    first: d1Statement.first,
    raw: d1Statement.raw,
    bind: () => eventAdmissionStatement(query),
    all: async <T>() => ({
      success: true,
      results: [{ freeze_generation: 0 } as T],
      meta: { ...d1Meta, changes: 1 },
    }),
    run: async <T>() => ({
      success: true,
      results: [] as T[],
      meta: { ...d1Meta, changes: 1 },
    }),
  };
}

const eventDb = {
  ...profileGamesDb,
  prepare: (query: string): D1PreparedStatement =>
    query.includes("event_write_admissions")
      ? eventAdmissionStatement(query)
      : query.includes("event_scheduled_recovery_cursor")
        ? {
            all: d1Statement.all,
            bind: d1Statement.bind,
            raw: d1Statement.raw,
            run: d1Statement.run,
            first: async <T>() =>
              ({ start_at_ms: null, event_id: null, revision: 0 }) as T,
          }
        : profileGamesDb.prepare(query),
} satisfies D1Database;

const eventPrizeWithdrawalStatement: D1PreparedStatement = {
  all: d1Statement.all,
  bind: () => eventPrizeWithdrawalStatement,
  raw: d1Statement.raw,
  run: d1Statement.run,
  first: async <T>() =>
    ({ storage_mode: "d1", previous_storage_mode: null }) as T,
};
const eventPrizeWithdrawalsDb = {
  ...profileGamesDb,
  prepare: () => eventPrizeWithdrawalStatement,
} satisfies D1Database;

export const TELEGRAM_TEST_ENV = {
  SESSION_JWT_KEYS: JSON.stringify({
    activeKid: "test",
    keys: { test: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
  }),
  APPLE_AUDIENCES: "link.mons",
  MOVE_PROTOCOL: "transition",
  AUTH_MUTATIONS_DISABLED: "false",
  EVENT_DB_BOOKMARK_EPOCH:
    "11111111-1111-4111-8111-111111111111" as Env["EVENT_DB_BOOKMARK_EPOCH"],
  AUTH_RECOVERY_QUEUE: queue,
  AUTH_STATE_DB: profileGamesDb,
  AUTH_RATE_LIMITER: rateLimit,
  MOVE_RATE_LIMITER: rateLimit,
  MATCH_SYNC_RATE_LIMITER: rateLimit,
  REACTION_RATE_LIMITER: rateLimit,
  INVITE_REACTIONS: inviteReactions,
  EVENT_UPDATES: inviteReactions,
  EVENT_PROGRESS_WORKFLOW: workflow,
  EVENT_DB: eventDb,
  EVENT_PRIZE_ADMIN_PRIVATE_KEY: "test-event-prize-private-key",
  EVENT_PRIZE_WITHDRAWALS_DB: eventPrizeWithdrawalsDb,
  EVENT_PRIZE_WITHDRAWAL_WORKFLOW: workflow,
  HELIUS_RPC_API_KEY: "test-helius-key",
  NFT_RATE_LIMITER: rateLimit,
  PROFILE_GAME_PROJECTION_QUEUE: queue,
  EVENT_PROFILE_GAME_PROJECTION_QUEUE: queue,
  PROFILE_DB: profileDb,
  PROFILE_GAMES_DB: profileGamesDb,
  TELEGRAM_BOT_TOKEN: "test-telegram-token",
  TELEGRAM_DELIVERY_QUEUE: queue,
  WAGER_SETTLEMENT_QUEUE: queue,
  TELEGRAM_DB: telegramDb,
  TELEGRAM_PROJECTION_QUEUE: queue,
  TELEGRAM_EXTRA_CHAT_ID: "test-telegram-chat",
  TELEGRAM_QUEUE_BRIDGE_SECRET: "test-bridge-secret",
  X_CLIENT_ID: "test-x-client-id",
  X_CLIENT_SECRET: "test-x-client-secret",
} as const;

export function withProfileControl(
  environment: Env,
  state: "frozen" | "active",
): Env {
  let statement: D1PreparedStatement;
  statement = {
    all: async <T>() => ({
      success: true,
      results: [{ state } as T],
      meta: d1Meta,
    }),
    bind: () => statement,
    first: async <T>() => ({ state }) as T,
    raw: d1Statement.raw,
    run: d1Statement.run,
  };
  const database = {
    batch: environment.PROFILE_DB.batch.bind(environment.PROFILE_DB),
    dump: environment.PROFILE_DB.dump.bind(environment.PROFILE_DB),
    exec: environment.PROFILE_DB.exec.bind(environment.PROFILE_DB),
    prepare: (query: string) =>
      query.includes("profile_canonical_control")
        ? statement
        : environment.PROFILE_DB.prepare(query),
    withSession: environment.PROFILE_DB.withSession.bind(
      environment.PROFILE_DB,
    ),
  } satisfies D1Database;
  return { ...environment, PROFILE_DB: database };
}

export function withInviteSourceReads(
  environment: Env,
  readSource: (inviteId: string) => unknown | Promise<unknown>,
): Env {
  const batch: D1Database["batch"] = async <T>(
    statements: D1PreparedStatement[],
  ) =>
    Promise.all(
      statements.map(async (statement) => {
        const value = await statement.first<T>();
        return {
          success: true,
          results: value === null ? [] : [value],
          meta: d1Meta,
        };
      }),
    );
  const wrapPrepare =
    (prepare: D1Database["prepare"]): D1Database["prepare"] =>
    (query) => {
      if (
        query !==
        "SELECT source_json, revision FROM invite_sources WHERE invite_id = ?"
      )
        return prepare(query);
      const statement = (bindings: unknown[] = []): D1PreparedStatement => ({
        all: d1Statement.all,
        raw: d1Statement.raw,
        run: d1Statement.run,
        bind: (...values) => statement(values),
        first: async <T>() => {
          if (bindings.length !== 1 || typeof bindings[0] !== "string")
            throw new Error("invalid-test-invite-source-query");
          const source = await readSource(bindings[0]);
          return source === null || source === undefined
            ? null
            : ({
                source_json: JSON.stringify(source),
                revision: 1,
              } as T);
        },
      });
      return statement();
    };
  const database: D1Database = {
    batch,
    dump: environment.PROFILE_GAMES_DB.dump.bind(environment.PROFILE_GAMES_DB),
    exec: environment.PROFILE_GAMES_DB.exec.bind(environment.PROFILE_GAMES_DB),
    prepare: wrapPrepare(
      environment.PROFILE_GAMES_DB.prepare.bind(environment.PROFILE_GAMES_DB),
    ),
    withSession: (...args) => {
      const session = environment.PROFILE_GAMES_DB.withSession(...args);
      return {
        batch,
        getBookmark: session.getBookmark.bind(session),
        prepare: wrapPrepare(session.prepare.bind(session)),
      };
    },
  };
  return { ...environment, PROFILE_GAMES_DB: database };
}
export function applicationRequest(
  input: RequestInfo | URL,
  init?: RequestInit,
): Request {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  headers.set("X-Mons-Data-Epoch", "1");
  if (headers.get("Upgrade")?.toLowerCase() === "websocket") {
    const protocols = headers.get("Sec-WebSocket-Protocol");
    if (
      protocols &&
      !protocols.split(",").some((value) => value.trim() === "mons-data-v1")
    )
      headers.set("Sec-WebSocket-Protocol", `${protocols}, mons-data-v1`);
  }
  return new Request(input, { ...init, headers });
}
