# Cloudflare deployment

Run commands from the repository root. Portable runtime and admin operations are documented in [cloud operations](../cloud/README.md).

## Release policy

Routine release is the default for content, styling, prize catalogs, and backward-compatible code fixes. Routine releases have no overall time limit. Prepare and validate the affected candidates first, then promote and verify the affected behavior. Builds, tests, uploads, promotion, provider propagation, and required verification should take the time they need. Finish as soon as the required checks pass.

Do not add verification-only waits or observation windows longer than 60 seconds, or chain short waits into extended monitoring. This restriction applies to added idle waiting or watching, not actual work, provider latency, or necessary retries. Prefer no artificial waits and do not add post-success observation. Routine releases do not require write freezes, Queue pauses, drain checks, or extended log-tail sessions.

Builds, tests, and candidate uploads happen during preparation; reuse their successful results for the same source instead of repeating them during promotion. Do not impose an overall wall-clock cutoff, stop a progressing release, or request renewed approval solely because more than 60 seconds have elapsed. Resolve uncertain promotion results and retry relevant checks when propagation or a transient failure warrants it. Report unresolved failures and never claim an unverified release succeeded.

Use coordinated maintenance only when a specific operation requires exclusive access or cannot safely overlap old and new code: schema/data migrations, ownership or settlement protocol changes, incompatible Queue/Workflow payload changes, Durable Object lifecycle changes, or incident recovery. State the concrete reason, affected stores/Queues, drain condition, and required observation period before applying maintenance controls. The presence of D1, Queues, or Workflows alone does not make a release maintenance work.

Deploy only affected Workers. Shared prize-catalog changes need both the API and frontend; frontend-only edits need only the frontend. Keep writes and Queue delivery running during routine releases, preserving any maintenance state that predates the task. Apply trigger changes only when their configuration actually changed.

## Source of truth

- `cloudflare.config.ts` owns the frontend Worker configuration; `cloud/workers/api/cloudflare.config.ts` owns API routes, bindings, variables, Queues, Workflows, consumers, and the Cron schedule. Both Workers build with the Cloudflare Vite plugin and the pinned local `cf` CLI.
- The six canonical D1 databases run in ENAM. Operators resolve stable bindings from the API configuration; `cf` resource commands use the resolved database UUID and an explicit migration directory.
- The six migration directories under `cloud/workers/api/` retain the applied D1 schema history. Never rename or rewrite an applied migration.
- `PROFILE_DB.profile_login_owners_canonical` owns login-to-profile identity. Profiles, authentication state, events, wagers, reservations, projections, withdrawals, and Telegram delivery use their configured D1 databases.
- `PROFILE_GAMES_DB.invite_sources_canonical` owns invite metadata. Active match records and timer claims live in the existing SQLite `InviteReactions` Durable Object; D1 retains routes and immutable legacy match records.
- The same Durable Object delivers match, metadata, wager, reaction, and appearance snapshots. Preserve its namespace, canonical records, revisions, alarm behavior, socket attachments, and imported evidence.
- Existing IDs, historical snapshots, completion records, transition receipts, and stored payload digests are application data. Compatibility codecs preserve their exact serialized forms.
- `cloud/workers/api/release.env` stays empty. Release commands never load developer environment files. Keep required secret names in typed configuration and encrypted values in Cloudflare.

Authenticate with `npx cf auth login` or supply `CLOUDFLARE_API_TOKEN` through the process environment. Cloudflare CLI profiles are separate from Wrangler logins. Operator tools resolve the selected `cf` profile without starting an interactive login; admin scripts continue to require their explicit scoped token. Never put credentials in arguments, source files, release files, or logs. Release builds set `MONS_RELEASE_BUILD=1` and disable `.env*` and `.dev.vars*` loading. Uploads and promotions run from a private temporary directory containing the validated Build Output artifact, so `cf` cannot load developer environment files. The legacy `release.env` remains empty; it is not passed to `cf`. Wrangler and its pinned Miniflare remain internal dependencies only for the native D1 maintenance adapter.

Manual resource operations use `npm run cf:maintenance -- ...`, which resolves the tracked API account and the repository’s credentials before running `cf` from a private empty directory. D1 migration operations require an explicit `--dir`, resolved from the repository root; pass absolute paths for other file arguments. This wrapper accepts only D1, Queues, Workflows, and observability commands; it does not bypass the maintenance requirements below.

## Automatch queue selection

The live-ticket and pending-enqueue projections in `PROFILE_GAMES_DB` are maintained by triggers from canonical automatch records and session journals. Queue selection always uses FIFO; retained `automatch_runtime_control.metadata_json.queueSelection` values do not control the runtime. Bootstrap response enrichment and committed-session notifications are always enabled.

Inspect projection integrity and control state read-only:

```sh
npm run manage:automatch-queue -- --inspect
```

FIFO orders eligible tickets by `(enqueued_at_ms, invite_id)`. Prepared matches and cancellations remove tickets from consideration; receipt-only reservations and pending enqueues require targeted recovery. Resolve malformed or unrecoverable retained data without deleting evidence or rewriting payload digests. Preserve canonical records, journal payloads, receipts, tombstone revisions, tables, and triggers on rollback. Validate concurrency, replay, cancellation, and query plans locally; do not put smoke participants into the public matching queue.

## Canonical operators

Status and inspection commands are read-only and use Cloudflare credentials. Completed migration executors have been removed; the inspection command accepts only one explicit domain.

| Command                  | Supported operations                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `inspect:state`          | `--domain match-discovery`, `--domain match-presentations`, `--domain wagers`, or `--domain event-receipts` |
| `manage:match-state`     | `--status`, `--inspect-admissions --directory <new-private-output-directory>`                               |
| `manage:invite-source`   | `--status`, `--inspect-admission`, `--reconcile-admission`                                                  |
| `manage:automatch-state` | `--status`, D1 `--freeze`/`--resume`, `--inspect-admissions`, `--reconcile-admission`                       |

Inspection preserves authority, provenance, activation, maintenance, and retained-evidence reports. Event-receipt inspection also inventories every Workflow page, the serving deployment, and any retained operator lock. It never takes a lock or changes controls.

Match admission inspection reads the import identity from D1 and writes a protected report to a new directory. It requires no original migration manifest. Retained records remain immutable; unexplained admissions or locks require investigation. D1 admission recovery uses exact canonical records and never reinterprets a historical whole-record digest as proof from a public snapshot.

Supported maintenance writes preserve their original SQL predicates and use a native D1 binding batch for the application guard, owned write context, business statement, and context removal. The runner registers its own central application admission and completes only that exact identity. Uncertain outcomes retain the admission for inspection; use the reported operation ID and never retry the SQL merely because a response or session cleanup failed. A reported confirmed SQL outcome remains completed even if subsequent cleanup is unconfirmed.

This write transport uses a private child process and an authenticated temporary [remote-binding session](https://developers.cloudflare.com/workers/local-development/#api). It requires an existing account `workers.dev` subdomain and fails closed if none exists. It creates no permanent Worker deployment or API route, but preview-session startup is a provider resource operation. Status reads do not open that session. Credentials pass through private IPC; command arguments, generated configuration, and returned diagnostics contain no credential values. The runner disposes the session and its child process after use. Atomicity relies on the [native D1 batch contract](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch), not on a REST batch assumption or a successful read-only probe.

## Retained request and invite safeguards

`application_admission_retirements` permanently rejects the exact retired request identities at each D1 write-context boundary. The central database also rejects their new child admissions. Immutable retirement receipts preserve the original records and explicitly leave business outcomes unknown; they do not claim that an invocation terminated or that accepted background work completed. Keep these tables, triggers and receipts on rollback. The older `application_admission_reconciliations` records remain independent and immutable.

The [canonical cleanup report](../cloud/reports/canonical-cleanup-2026-11-01.md) records completed retirement work and archived tooling. Ongoing maintenance commands use the four-database guarded transport described above; immutable retirement markers and receipts remain required.

`retired_invites` permanently excludes the two reviewed legacy rooms in the gameplay, profile and Telegram databases. Current code rejects their mutation locks and rerolls generated automatch collisions; database triggers also reject held or older writers. Preserve the exact identities, scoped guards, closed object controls and cleanup receipts. Removing an entire object or its controls can make it eligible for fresh initialization. Normal traffic and canonical Queue delivery remain active during these scoped operations.

## Validation

Use a Node.js version matching `^24.22.0 || ^26.12.0`. For broad dependency, contract, or stateful changes, install the pinned packages and run the complete gate.

Install the Chromium headless shell for the pinned Playwright version on first setup and after each Playwright upgrade. To skip the browser install, set `MONS_BROWSER_EXECUTABLE` to the path of an existing Chromium or Chrome executable.

```sh
npm ci
npx playwright install chromium --only-shell
npm run check:all
```

The gate covers the browser, Worker, generated bindings, tooling, portable runtime, and dependency boundaries. It needs no Java or external database emulator. For routine narrow changes, run the relevant checks and reuse successful unchanged validation lanes. A frontend candidate preparation performs its build and client checks, so avoid rebuilding it separately.

Both Worker builds run `npm run check:runtime` to lint and typecheck the shared and runtime workspaces and typecheck their tests. Vite bundles the same TypeScript sources that Node reads through the linked workspace exports. The frontend invokes Vite directly because `cf build` rejects the workspace root. The API runs `cf build` from its workspace directory.

When an unchanged artifact has already passed its isolated build and dry-run, use `npm run upload:api -- --prebuilt` or `npm run deploy -- preview --prebuilt` to upload that exact artifact. The wrapper records a private `.cloudflare/release.json` receipt after an isolated build and successful dry-run. The `--prebuilt` check compares every path and byte in the staged Build Output against the receipt. It cannot detect later source edits. If runtime sources change, prepare a fresh candidate for each affected Worker. A plain development build cannot qualify a release artifact. Promotion of an explicit Version ID never runs a build.

## Reusable local admin fixture

Authenticated deployment checks reuse the protected local fixture for ETH `0xE26067c76fdbe877F48b0a8400cf5Db8B47aF0fE`. Use or refresh this fixture before asking the user for credentials. Its files live outside the repository in `/Users/ivan/Library/Application Support/mons-link/admin-fixture/`, with `/Users/ivan/.codex/secure/mons-link/` as the compatibility symlink:

- `admin-session.json`: persistent session credentials, including refresh and revoke capabilities.
- `admin-auth.json`: smoke authentication with exactly `uid`, `sessionId`, `accessToken`, `accessExpiresAtMs`, and `refreshToken`.
- `admin-profile.json`: the profile fixture consumed by authenticated smoke checks.
- `admin-identity.json`: the expected ETH and canonical admin identity.

Run the local helper from the repository root before authenticated verification:

```sh
node --experimental-strip-types --disable-warning=MODULE_TYPELESS_PACKAGE_JSON /Users/ivan/.codex/secure/mons-link/refresh-admin-session.mjs
npm run smoke:api -- --base-url https://api.mons.link --read-only --auth-token-fixture /Users/ivan/.codex/secure/mons-link/admin-auth.json --smoke-profile-fixture /Users/ivan/.codex/secure/mons-link/admin-profile.json
```

If the Codex alias is missing, run the same helper from durable storage. It recreates the alias without creating another session:

```sh
node --experimental-strip-types --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "/Users/ivan/Library/Application Support/mons-link/admin-fixture/refresh-admin-session.mjs"
```

The durable directory has mode `0700`, and its files have mode `0600`. Keep it across repository checkouts and Codex cache cleanup. The helper refreshes first, verifies identity and admin eligibility, and only then atomically updates the access-token caches. Refresh and revoke capabilities remain unchanged; the helper has no session-provisioning or database-write path.

The helper verifies the ETH identity, canonical profile, and admin access. Access JWTs last five minutes; the refresh capability remains reusable until revoked. Keep these files protected, never print or commit tokens, and never revoke the persistent admin session during temporary smoke-fixture cleanup. If refresh or identity/admin verification fails, stop authenticated checks and investigate; a deliberate revocation must fail closed. Never overwrite or restore session or ownership rows to reactivate the fixture, or change runtime authentication policy to keep it working.

## API Worker release

This is the routine path after the existing namespace is provisioned, with no lifecycle or incompatible state change. Record the current version, upload the validated candidate during preparation, then promote its explicit Version ID and run the standard smoke once:

```sh
npm run upload:api
npm run promote:api -- --version-id <version-id>
npm run smoke:api -- --base-url https://api.mons.link
```

Production API `workers_dev` and `preview_urls` remain disabled. [Workers implementing a Durable Object do not receive version-preview URLs](https://developers.cloudflare.com/workers/versions-and-deployments/preview-urls/#limitations). Verify the affected behavior on the custom domain after promotion. Use an existing protected auth fixture only when that behavior needs authentication; prepare or refresh it before promotion. For a prize-catalog release, confirm the scheduled event and supplied prize images on the updated frontend. Unrelated history, reservation, reaction, and migration checks are not routine release gates.

Keep existing request, connection, and smoke-command timeouts that detect stalled checks; do not wrap the release or promotion-and-verification sequence in an additional overall deadline. A check timeout means that check is incomplete, not that the release has run out of time. Resolve uncertain outcomes and retry relevant checks as needed. Once the smoke and affected-feature check pass, record the deployed IDs and finish. Existing sampled logs and recovery jobs continue normally. Investigate concrete failures; apply only the maintenance controls that the failure requires.

`upload:api` sends no production traffic. `promote:api` requires an explicit Version ID and routes 100% of traffic to it. Trigger application is a separate operation for reviewed configuration changes.

Event read bookmarks are scoped by `EVENT_DB_BOOKMARK_EPOCH`, which must equal the configured `EVENT_DB` UUID. Legacy or foreign bookmarks restart from the primary and receive a current scoped bookmark, including on `304` responses. Rollback candidates must retain the current ENAM bindings and scoped bookmark support.

Before rolling back the API, verify that the candidate still accepts both `{ profileId }` and `{ profileIds }` at `POST /profiles/canonical-id`. Open tabs can keep sending batches after a frontend rollback, even for a single ID. Preserve ordered results, `null` for missing profiles, and the `profile-id-batch-unresolvable` error for corrupt multi-ID lookups. If an older version lacks this support, carry the compatible handler into the rollback build. Check both request formats with `cloud/workers/api/test/profileRoute.test.ts` before promotion and verify authenticated reads afterward.

Before promoting the first API that tracks cosmetic edits, apply `0028_profile_customization_revisions.sql` to `PROFILE_DB`. Use the [profile migration commands](#canonical-profile-d1-maintenance) and check that only 0028 is pending. Verify that `PRAGMA table_info(profile_records_canonical)` includes the nullable `customization_revisions_json` column and that `PRAGMA foreign_key_check` returns no rows. Existing rows require no backfill. Older writers can keep running because an untracked revision invalidates older edit guards. Keep the column on rollback.

Promote and verify the API before releasing the frontend. Open tabs can keep requesting revisions after a frontend rollback. API rollback builds must allow `X-Mons-Profile-Revision: 1` in CORS preflights and return `profileRevision` to clients that request it on identity reads, session bootstrap with identity, sign-in verification, X completion, and username saves. Versioned sign-in and X completion responses must also include the profile's `win` flag. Versioned username saves return the committed `profile` even when the name is unchanged. Preserve the original response formats for clients that omit the header.

Keep support for `ifProfileId`, `ifCurrent`, `ifProfileRevision`, and `slot` on `POST /profiles/custom`. A guarded write can cross unrelated revisions only when the target field or slot has been untouched since the supplied revision. A same-value Undo counts as a write. Preserve both 409 responses, legacy `{ ok: true }` replies, and guarded acknowledgements with `profileRevision` and `applied`. When an edit with `ifProfileId` crosses revisions, also return the committed `profile`. Check the response formats in `cloud/workers/api/test/authRoutes.test.ts` and `cloud/workers/api/test/profileRoute.test.ts`, and verify write ordering in `cloud/workers/api/runtime/profileMutationD1.test.ts`.

When Workflow code or its dependencies change, publish the affected owned definitions after promoting the exact Worker version and before uploading another candidate. The helper preserves current Workflow settings and schedules, checks that the selected Worker is both the latest upload and the version serving 100% of traffic, and records the resulting distinct Workflow version IDs. Cloudflare's Workflow publication API has no atomic Worker-version pin, so do not run concurrent Worker uploads or promotions during this command. The helper rechecks both conditions around publication and fails closed on a mismatch. Its dry-run makes read-only provider requests. Omit `--workflow` to select both configured definitions when their shared dependencies change:

```sh
npm run publish:api:workflows -- --version-id <worker-version-id> --workflow mons-link-event-progress-data1 --dry-run
npm run publish:api:workflows -- --version-id <worker-version-id> --workflow mons-link-event-progress-data1
```

This publication updates code for new instances and does not modify Queue delivery, Worker Cron, routes, or existing instances. Compatible releases preserve running instances on their original versions. A concrete incompatible state change requires the coordinated handoff described in its migration procedure.

## Scheduled-event recovery

Before promoting the first API with [transition quarantine](../cloud/README.md#transition-recovery-quarantine), verify that only `0045_game_session_transition_quarantine.sql` and `0014_event_transition_quarantine.sql` are pending in their respective databases. Apply both after candidate validation and upload. The new tables and invalidation triggers work with existing writers, require no backfill and stay in place on rollback.

```sh
npm run cf:maintenance -- d1 migrations list aea8a323-ba3b-4f1e-9a34-32c5a5b85a39 --dir cloud/workers/api/migrations
npm run cf:maintenance -- d1 migrations list 446cba4b-31c0-4c5e-8daa-af7d235fbe0f --dir cloud/workers/api/event-migrations
npm run cf:maintenance -- d1 migrations apply aea8a323-ba3b-4f1e-9a34-32c5a5b85a39 --dir cloud/workers/api/migrations
npm run cf:maintenance -- d1 migrations apply 446cba4b-31c0-4c5e-8daa-af7d235fbe0f --dir cloud/workers/api/event-migrations
```

Verify each table and trigger in `sqlite_schema` and check `PRAGMA foreign_key_check` before promotion. Exercise malformed pages, concurrent repair and retry locally with `npm run test:api:runtime -- gameSessionTransitions.test.ts automatchBatchReads.test.ts eventRepository.test.ts`. Use read-only queries for live quarantine and pending counts. Preserve all pending transitions, reservations and receipts.

The current recovery behavior and budgets are documented in [cloud operations](../cloud/README.md#events-wagers-and-withdrawals). Canonical event migrations include the scheduled-announcement index. Validate busy combined recovery, deadline priority, and admission/provider edge cases locally:

```sh
npm run test:api:runtime -- projectionRecoveryScheduledBudget.test.ts scheduledRecoveryDeadlines.test.ts eventScheduledRecoveryD1.test.ts eventProgressRecoveryD1.test.ts eventProgressDispatch.test.ts
```

Changes to shared event/profile repositories may affect both owned Workflow definitions. Use the routine API release path and publish affected definitions. Verify authenticated current/ended event reads and affected metadata, wager, or gameplay behavior without adding a Cron observation wait.

## Server-side match completion

The frontend relies on invite rooms to settle every new match. For a joint release, promote and verify the API first. Before promoting the frontend, verify that the active API returns `X-Mons-Match-Settlement: server-v1` on `GET /release` and passes `smoke:api`. The settlement header predates rating reads. The smoke checks both kinds of profile lookup and every leaderboard with `includeProfileRevision: true`. It also checks that `POST /ratings/read` returns `pending` for a synthetic round without creating a game.

An API rollback must retain those reads, server settlement, completed revisions and the recovery path for claimed proposal refunds. If the rollback target predates these changes, carry the compatible handlers into the rollback build. Keep the settlement header and authenticated replay endpoints even after a frontend rollback. Open tabs can retry profile and leaderboard reads without the revision flag when an older API rejects it. That fallback cannot provide confirmed post-match ratings if the API lacks `/ratings/read`.

Verified invite rooms add local SQLite completion and recovery tables with their guards on first use. Preserve `invite-room:completion-version`, both tables, and existing timer effects on future releases. Check [match completion recovery](../cloud/README.md#match-completion) for repeated delivery failures. The `smoke:wagers` lifecycle requires server settlement. It verifies the payout and released balances after surrender, then checks that both authenticated replays report `already-resolved`.

## Wager settlement delivery

`WAGER_SETTLEMENT_QUEUE` sends initial and deferred retries to `mons-link-wager-settlement-data1`, with exhausted work retained in `mons-link-wager-settlement-data1-dlq`. Its consumer runs independently of Telegram delivery and preserves wager payloads, replay, profile admissions, and reservation checks.

Telegram delivery accepts only Telegram tasks. Inspect the settlement DLQ during recovery and reconcile canonical state before replaying a specific operation through the settlement queue.

Preserve the settlement queue, its DLQ, and their consumer configuration on rollback. A compatible Worker must route settlement work to the dedicated consumer. Verify affected behavior with `smoke:api` and fixture-owned `smoke:wagers`; do not purge queues or alter balances to make checks pass. Provisioning or consumer changes require their own explicit resource operation, not an ordinary code release.

## Event navigation delivery

`EVENT_PROFILE_GAME_PROJECTION_QUEUE` delivers event navigation work through `mons-link-event-profile-game-projection-data1`, independently of rating, invite, automatch, and profile-link work. Preserve canonical event records, task payloads, projection generations, durable outboxes, and the dedicated consumer.

The shared profile-game consumer logs and acknowledges misrouted event tasks. The event recovery sweep can re-enqueue pending outboxes through the dedicated queue; investigate the exact event and request before replaying. Rollback versions and version-pinned Workflows must retain dedicated event routing. Never redirect event work to an unknown handler, purge queues, or delete pending outboxes.

For affected releases, publish changed Workflow definitions and verify the event read plus an isolated event preview. Use an approved admin fixture, an event outside the prize catalog with `isSundayMons: false` and all `telegramAnnouncements` flags false, and a dedicated test participant. Compare `/navigation/games/read` with `/events/snapshot`, remove the participant before start, and keep approved live events read-only. Finish after the required checks pass.

## Coordinated maintenance release

The canonical data cutover is complete at data epoch 1. Current releases preserve the active application generation and its retained admission, retirement, and migration evidence. Completed migration executors and source-export capabilities are retired.

Use maintenance only for a concrete schema, state-compatibility, resource-lifecycle, or incident requirement. Specify the affected stores, writer gates, Queues, leases, and recovery condition before applying controls. Prepare and validate candidates first. Preserve any maintenance or Queue pause state that predates the operation.

Freeze only the affected canonical writers and pause only the consumers that could violate the maintenance invariant. Confirm relevant admissions and leases have drained from their actual state. Apply the reviewed schema or lifecycle change, validate the schema and `PRAGMA foreign_key_check`, then promote the exact compatible candidate and verify its reads before resuming affected writers. Never reset authority, bulk-delete evidence, or restore one coordinated database independently.

Keep API `workers_dev` and `preview_urls` disabled. Use the custom domain for verification. On failure, retain the required maintenance controls and repair forward. Resume only controls changed for this operation. Routine compatible releases use the API and frontend release sections without freezes, Queue pauses, fixed drain waits, or observation windows.

## Canonical timer storage

Current timer starts and claims use the invite Durable Object's verified local layout version 2 and a local cohort for every match. Fresh rooms establish the layout atomically before business writes. The API has no D1 timer backend, timer-storage selector, global timer-start sweep, or temporary cleanup ingress. Permanent writer guards and retained outcomes remain required. Existing rooms with missing or inconsistent layout evidence fail closed; do not recreate empty replacement tables or reset their metadata to force startup.

Preserve absolute deadlines, highest-turn markers, claims, and downstream effect receipts. Validate retry, takeback, eviction, terminal-claim replay, and writer-fence behavior locally, then use the routine release and affected invite-lifecycle checks. A rollback version must understand the verified local layout and writer guards; never restore an older timer backend or reset a stored deadline.

Applied migrations and immutable ownership/receipt records remain preserved. Migration `0039_retire_canonical_timer_starts.sql` retired the former D1 timer table and deletion context; current local timer rows were outside its scope. The [canonical cleanup report](../cloud/reports/canonical-cleanup-2026-11-01.md) indexes the completed storage transition and protected verification evidence.

Before a destructive schema change, qualify every version-pinned Workflow that could still execute older D1 queries. Promoting a newer API does not upgrade existing Workflow instances. Later compatible releases use the ordinary release path and preserve the retired schema state; they do not rerun a completed cleanup executor or introduce another cleanup endpoint.

## Gameplay and delivery verification

The invite room adds nullable `move_log` and `turn_fen` columns to its guarded SQLite revision table and records `invite-room:move-log-version` in the same initialization transaction. No D1 backfill or mandatory client upgrade is needed. Existing rounds adopt the log on their next accepted move. Internal moves carry the verified opponent. Rematch timer requests carry approval or recovery status. A new room returns a retryable response when an older Worker omits these fields. When an older room rejects the added fields, the Worker converts its unversioned invalid-request response into a retryable error. Keep the fields on every retry. Current rooms identify genuine move validation errors so that they remain final. Run `npm run test:multiplayer` for local optimistic play, rejection and retry coverage.

Promote the API before the frontend. Rematch approvals keep the D1 version-3 envelope. The nested invite mutation uses `rematchClockVersion: 1` when creating the approving player's seat and `rematchClockVersion: 2` when reusing it, even if the proposer's seat is missing. Workers that only understand version 1 leave version 2 approvals pending. After a rollback, use a compatible Worker to finish them through the normal retry or sweep.

Recovery also accepts unmarked and version 1 approvals. When an approval reuses the approving player's seat, the Worker reads that player's timer and status after cleanup. The first response and retries use the committed receipt so they agree even if someone surrenders during approval.

Rematches reject seats routed to the archive or another room before reserving the invite. A retry or the normal sweep cancels an older pending approval with a confirmed route conflict and no seat creations. That releases the reservation without publishing a result or changing either board. The proposer can still end the series. Missing seats alone and temporary room failures do not trigger cancellation.

Keep support for `approvedMatchId` and `pendingMatchId` on `POST /rematches/end` in API rollback builds. The invite lifecycle smoke verifies that a stale series close leaves the approved rematch unchanged and that a close targeting the current round replays its receipt.

Keep the current rematch selector and pending-action readers in a frontend rollback build. Earlier readers skip End Match records with unfamiliar fields, including `afterSurrender`, `checkpoint` and `queuedThrough`. Older builds also skip records with `opponentUid` and `inviteRevision` and cannot restore move journals containing `rejected` or an inline `checkpoint`. Preserve tab storage for a compatible build. For irregular one-sided histories, an outdated tab may need to reload after the frontend promotion. A current browser retries a recognized older pending-round response once with `selection=approved`.

If the browser cannot read a finished journal’s result checkpoint, it waits for storage to recover. If the lookup succeeds and the journal has no valid checkpoint, the browser requests `?checkResult=1`. The room and the current D1 invite must agree on the latest approved round and both players before the browser can reopen play. If an older API rejects the query or its preflight, the browser tries a plain snapshot once. That snapshot can supply a result but cannot reopen the round.

An API rollback that returns `unsealed: true` must preserve the D1 check. Exclude the intermediate build at `37875dc00`, which accepted the same query using only the room’s view of the invite.

Once rooms have accepted moves with the [ordered log](../cloud/README.md#ordered-moves), use an API rollback build that still validates moves and maintains both columns. An older writer could advance the player records without extending the log. For snapshot-only delivery use a compatible `v2-snapshots` build. Keep the log, checkpoints and layout marker intact.

For changes to gameplay or shared state adapters, run the isolated lifecycle smoke after API promotion:

```sh
npm run smoke:invite-lifecycle -- --base-url https://api.mons.link --output /secure/unique-gameplay-report.json
```

It creates temporary anonymous participants and a manual invite. It checks participant and spectator snapshots, applies move deltas, verifies heartbeat revisions, and compares each board with the HTTP snapshot. It exercises compact HTTP fallback with cumulative moves, takebacks, exact replay, timer deadlines, surrender, rematches and reconnects. It ends the series, closes sockets and revokes sessions.

Use explicit existing paired invite IDs for read-only delivery checks:

```sh
npm run smoke:reactions -- --base-url https://api.mons.link --invite-id <existing-paired-invite-id> --match-id <existing-match-id>
npm run smoke:invite-metadata -- --base-url https://api.mons.link --invite-id <existing-paired-invite-id>
```

Reaction checks require the match ID for v2 appearance delivery and publish no reaction. Metadata and reaction checks verify HTTP or socket snapshots, heartbeat, and reconnect behavior while preserving canonical data.

For shared game socket changes, verify v2 compatibility after API promotion. Add `--live` to the reaction check above. This checks all four initial snapshots, the heartbeat and the current match revision on a single public `mons-game-v2` connection. The check fails if that connection receives a v3 match snapshot or delta. For a rematch, the requested index must appear in at least one player's rematch list. The initial appearance snapshot must include each player who has a match record or registered that rematch. Individual endpoints support fallback. The lifecycle smoke uses v2 HTTP reads. The browser checks below verify ordered delivery.

If clients fall back to individual sockets, check `game_socket_admission_failed` in the API logs. Its `stage` identifies where the room failed. A `wagers-unavailable` reason at `invite-read` or `finalize` means the room could not read, prepare or store the wager snapshot and returned 503. Invalid data still returns 409. Normal access denials, capacity limits and pending game transitions do not emit this event.

`smoke:wagers` supports read-only snapshots and a separate isolated mutation lifecycle using dedicated profiles and their own mined dust. Keep its protected fixture across retries and use only the fixture-owned games and balances. Match validation and surrender preparation read `/matches/snapshot`.

### Browser delivery benchmark

After the API supports the candidate protocol, run the prepared frontend against the live API before frontend promotion. Repeat with `--production` after promotion. Both modes create an unlisted manual invite and three temporary anonymous sessions, then clean up the series and sessions. Anyone with the link can watch once both players join. The candidate uses the frontend dry-run receipt and serves the matching local assets only inside Playwright on the production origin.

```sh
node --experimental-strip-types --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/benchmark-multiplayer.ts --candidate
node --experimental-strip-types --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/benchmark-multiplayer.ts --production
```

The benchmark expects `mons-game-v3` by default. Use `--v2` when measuring an older frontend or a server without the ordered round capability. The flag selects the expected protocol in the observer. Browser negotiation still depends on the release response.

Each run plays 105 legal actions in three isolated Chromium contexts on one machine. The players alternate turns with drainer and mana moves. Each action waits for the expected piece on all three boards and for the sender to clear the saved move after a matching acknowledgement. The benchmark checks the command against the saved action and verifies the player, invite and match on both transports. Socket replies must also match the outgoing request ID. HTTP fallback must reuse the original command.

The primary latency is the trusted final click to the opponent's first animation frame with that SVG piece in place, measured using `performance.timeOrigin + performance.now()`. This approximates visibility before display scanout. Compare nearest-rank p50 and p95, command bytes upstream and match update bytes per viewer downstream. JSON byte counts exclude headers, compression, heartbeats and startup snapshots. `jsonBytes.socketReplies` counts all received move replies, including unrelated replies and the acknowledgement withheld from the app by `--drop-ack`.

Measurement starts once each viewer has received and validated all four welcome snapshots on the same game socket. For each action, the sender, opponent and spectator must receive exactly one identical match delta at the next revision. Only then does the benchmark report the common byte count per viewer. A full snapshot, missing or extra update, reconnect or scheduled socket renewal invalidates the latency sample. The benchmark checks each viewer’s cumulative WebSocket and HTTP move counts and upload bytes against the expected sends after every action and at the end of the run. Extra sends between actions or during reload invalidate the sample. Frames withheld before transmission count as zero bytes and zero sends. The benchmark counts every HTTP request for the game's match sync snapshot after the socket welcome, including failed requests and reads between moves. Any such request invalidates the sample except for the single spectator recovery in `--drop-update`. Use `--actions N` for a shorter check.

Each create, join and end operation allows three sends with the same operation ID. Network failures, interrupted body reads, HTTP 5xx responses and the one permitted retry after a 401 all count toward that limit. For HTTP 409, only an `aborted` response with `invite-busy` or `invite-lease-lost` allows another send within the same limit. The benchmark waits 100 ms after a lease conflict on the first send or 200 ms after one on the second. Refresh requests and individual logouts each have their own three-attempt limit for transient failures.

If a create or join response is lost, the benchmark retries that step. Once it confirms the pair, it ends the series and reports the interrupted setup without starting a measurement. A permanent rejection, invalid receipt or identity mismatch stops setup immediately. The API requires an opponent to end a series, so a refused join can leave an unpaired invite.

Anonymous session creation and logout share a limit of 20 requests per IP per minute. A normal run uses six. Cleanup attempts all temporary logouts concurrently, even if setup failed partway through. A logout that receives HTTP 429 waits for the Worker’s `Retry-After` delay (60 seconds) before its next attempt. This counts toward the same three sends per logout. Successful cleanup preserves the original failure.

For recovery checks, run separately with `--drop-send` to lose the first command or `--drop-ack` to lose its acknowledgement after commit. Each should fall back to HTTP once, apply one move and return to WebSocket submission on the next action. Use `--reload` to interrupt a pending command, reload the sender and verify the saved action reaches both other boards exactly once. Use `--drop-update` to discard the spectator’s final delta. The heartbeat for the dropped revision must trigger exactly one successful HTTP snapshot request and restore the board without a retry, a new move or a reconnect.

The v2 rollout used two baseline runs, two candidate runs and a final production check of 105 actions each on the same machine against the live API. Initial variants and network conditions varied. Each v2 run sent all 105 commands over WebSocket. These historical byte counts used the opponent's updates, which matched the spectator's byte counts. The benchmark now checks the sender as well.

| Frontend             | Opponent p50 / p95 (ms) | Upload (bytes) | Match updates per viewer (bytes) |
| -------------------- | ----------------------: | -------------: | -------------------------------: |
| v1 production, run 1 |           334.6 / 428.9 |        118,989 |                          161,249 |
| v1 production, run 2 |           332.5 / 414.9 |        113,055 |                          155,105 |
| v2 candidate, run 1  |           231.7 / 265.4 |         50,013 |                           44,248 |
| v2 candidate, run 2  |           264.1 / 299.7 |         49,515 |                           43,855 |
| v2 production        |           240.4 / 272.3 |         50,013 |                           44,248 |

### Multiplayer protocol upgrades

[Ordered round delivery](../cloud/README.md#ordered-round-delivery) is additive. Keep `MOVE_PROTOCOL=v2` for compact commands. The change requires no data migration, epoch change or coordinated maintenance.

1. Run `npm run test:multiplayer` locally. It covers both versions, reconnect, duplicate delivery, rejection, rematches, undo across reload and recovery after a missed update.
2. Promote the API first. Verify that an active `GET /release` exposes `X-Mons-Round-Sync: 3` and that the v2 lifecycle and socket checks still pass.
3. Run the candidate browser benchmark and its `--drop-update` case with the new API. After frontend promotion repeat the production checks. Confirm one HTTP repair for the spectator and no fallback reads in the normal run.

For rollback, restore the previous frontend first and keep an API that understands both versions for open tabs. A fresh page with an older API uses v2 automatically. A tab that already negotiated v3 may need to reload against an older API. A compatible `v2-snapshots` build can disable deltas for both protocols without changing command validation.

#### Earlier v1 to v2 command upgrade

`MOVE_PROTOCOL` in the API Worker configuration controls the command rollout. The move endpoint checks the command version itself.

1. For the v1 to v2 upgrade, promote the compatible `transition` API first. Verify the lifecycle and live socket checks. Compare the candidate frontend to the baseline before changing public frontend traffic.
2. Prepare a `v2-snapshots` API version for rollback and a `v2` API version for enforcement. Record both version IDs. Promote the verified frontend and confirm the new assets on `mons.link`.
3. Promote the `v2` API. Verify that a connected v1 spectator and a player with a saved pending move reload, reconnect and converge on a single confirmed board. Run the production benchmark and the gameplay checks.

The room retires old match sockets when it wakes or processes traffic. Incompatible HTTP requests return 426 with `X-Mons-Data-Status: update-required`. Keep the application data epoch and pending journal format unchanged. The same tab can reconcile saved actions after reload. Timers keep running and unsaved actions may be lost.

For delivery problems, promote the matching `v2-snapshots` version. It accepts compact socket and HTTP commands, enforces the same upgrade and sends full snapshots for every change. Verify the exact replay, heartbeat revision and reconnect checks. Keep the v2 frontend while this mode is active.

## Canonical profile D1 maintenance

Use the current `manage:profile-canonical` command for every freeze and resume, including after a Worker rollback. Move submissions read `PROFILE_GAMES_DB.move_write_control` with both match authority checks. Direct players can move through a profile outage. Linked players still need a current ownership lookup in `PROFILE_DB`.

For the one-time cutover, leave the previous API serving, check both migration lists and apply only `0042_move_write_control.sql` and `0027_profile_move_revision.sql`. These additive migrations start moves closed on the new path and preserve the existing profile state. Do not run other control transitions during initialization.

```sh
npm run cf:maintenance -- d1 migrations apply aea8a323-ba3b-4f1e-9a34-32c5a5b85a39 --dir cloud/workers/api/migrations
npm run cf:maintenance -- d1 migrations apply f4115f7f-e9bf-42d6-8a21-eca6837c168d --dir cloud/workers/api/profile-migrations
npm run manage:profile-canonical -- --init-moves
npm run manage:profile-canonical -- --status
```

Before promotion verify both revisions and states agree, check foreign keys in both stores and preserve any existing freeze. Keep both migrations on rollback. Once initialized, legacy profile-only transitions are rejected.

Freeze closes moves first. Resume opens moves last. Each step advances one revision and checks the previous state and revision. If interrupted, inspect the reported operator admission and `--status` before recovery. A move revision one ahead means finish `--freeze`. A profile revision one ahead means finish the approved `--resume`, including an interrupted active initialization. Moves stay closed in either gap. Never force a revision, resume a pre-existing freeze or rerun uncertain SQL without resolving the outcome.

The canonical profile control accepts only `active` and `frozen`. Freeze before schema maintenance that requires exclusive access and leave affected writes frozen on a failure of that maintenance. Compatible additive changes use the routine release path after reviewing their actual schema and writer dependencies.

```sh
npm run manage:profile-canonical -- --status
npm run manage:profile-canonical -- --freeze
npm run cf:maintenance -- d1 migrations list f4115f7f-e9bf-42d6-8a21-eca6837c168d --dir cloud/workers/api/profile-migrations
npm run cf:maintenance -- d1 migrations apply f4115f7f-e9bf-42d6-8a21-eca6837c168d --dir cloud/workers/api/profile-migrations
```

Pause the permanent profile-related Queues when a migration changes profile schema or invariants. Resolve each reviewed queue name from `npm run cf:maintenance -- queues list`, then edit its exact ID. The affected set can include auth recovery, profile-game projection, event-profile-game projection, Telegram projection, and wager settlement; preserve any pre-existing pause state:

```sh
npm run cf:maintenance -- queues list
npm run cf:maintenance -- queues edit <queue-id> --settings-delivery-paused true
```

After applying the migration, inspect the expected schema, run `PRAGMA foreign_key_check`, smoke production, then resume the control and only the Queue IDs paused by this maintenance:

```sh
npm run manage:profile-canonical -- --resume
npm run cf:maintenance -- queues list
npm run cf:maintenance -- queues edit <queue-id> --settings-delivery-paused false
```

Rollback versions must retain the [current queue routing](#queue-and-workflow-operations). Telegram delivery does not execute or forward settlement tasks.

Canonical profile incidents freeze affected writers and fix forward. Retained profile evidence, ownership, balances, and blocked business outcomes must remain intact.

## Historical match D1 operations

Before promoting the first API that reads stored scores, apply `0044_historical_match_scores.sql` to `PROFILE_GAMES_DB`. Check that it is the only pending gameplay migration before applying. This additive migration leaves existing archives unchanged and supports the previous Worker during rollout and rollback.

```sh
npm run cf:maintenance -- d1 migrations list aea8a323-ba3b-4f1e-9a34-32c5a5b85a39 --dir cloud/workers/api/migrations
npm run cf:maintenance -- d1 migrations apply aea8a323-ba3b-4f1e-9a34-32c5a5b85a39 --dir cloud/workers/api/migrations
```

Keep the added columns and invalidation trigger on rollback. Older writers can replace a snapshot without updating its score. The trigger clears that summary so the next score read replays the stored history. Verify an existing archive and a newly archived round from the [gameplay lifecycle check](#gameplay-and-delivery-verification).

`PROFILE_GAMES_DB` D1 is the sole source for the public historical-match endpoint. A missing snapshot returns `pair: null`; the endpoint never reconstructs or persists data on a read miss. There is no read-through recovery or backfill path. Releases affecting history or its projections must pass the authenticated `--require-history` smoke using a known D1 snapshot with a recoverable score. This check compares both scores and the optional recovered `hostColor` in `GET /matches/scores` with a local reconstruction of the round returned by `GET /matches/history`. Prepare its fixture before promotion and include this check in the required live verification; for coordinated maintenance, run it before canonical writes resume. Unrelated catalog or frontend changes do not require this fixture.

Keep both history endpoints available on rollback. Open tabs load series scores separately from full archives. A corrupt archive is omitted from its score batch and logs `historical_match_score_skipped`. A direct read of that archive still returns 503.

During a relevant maintenance observation window or an investigation, tail historical reads and their rating- and transition-driven archival projections. Routine releases require no fixed observation window:

```sh
npm run cf:maintenance -- observability tail --worker mons-link-api
```

The tail emits newline-delimited JSON. Select the relevant version and inspect `historical_match_read_failed`, `historical_match_archive_descriptor_failed`, `historical-match-conflict`, `profile_game_projection_queue_failed`, and Worker error events. `historical_match_read_failed` is the handled public-history 503 signal; an error-level filter alone does not identify every handled 5xx response. Any required-history smoke failure, archive conflict, recurring Queue failure, or new history 5xx requires freezing affected writes and repairing forward. Active match synchronization uses canonical invite Durable Object records and timer claims.

## Event D1 operations

`EVENT_DB` owns event data and coordination. Its control supports `d1` and `frozen`:

```sh
npm run manage:event-prize-withdrawals -- --freeze
npm run manage:profile-canonical -- --freeze
npm run manage:events -- --status
npm run manage:events -- --freeze
```

Wait until no withdrawal is `processing` or `submitted`, and event/projection leases and write admissions have drained before changing coordinated state. Inspect all pages of version-pinned Workflow instances during schema maintenance. Freeze storage before terminating an instance, and preserve pending D1 work for recovery.

```sh
npm run cf:maintenance -- d1 query 2b1b5ada-ae99-4d05-8cbb-63f968d06f4c --sql "SELECT COUNT(*) AS pending_withdrawals FROM event_prize_withdrawals_canonical WHERE json_extract(record_json, '$.status') IN ('processing', 'submitted');"
npm run cf:maintenance -- d1 migrations apply 446cba4b-31c0-4c5e-8daa-af7d235fbe0f --dir cloud/workers/api/event-migrations
npm run manage:events -- --recover-stale-admission <admission-id>
```

Recover only a named expired admission after confirming its request finished. Add `--evidence /secure/proof.json` to bind the request-finished and source-reconciled proof to the exact retained admission row; the file must be private and use an absolute path. Never bulk-delete admissions. Pending transitions retry while preserving their fences; fix the implementation or unavailable dependency forward, and do not detach, delete, or dead-letter the intent. Successful transition receipts are immutable coordination evidence in `PROFILE_GAMES_DB.event_transition_receipts`; there is no scheduled receipt deletion. Do not restore `EVENT_DB` alone because event state, gameplay D1 receipts, and Durable Object match effects must remain consistent.

Validate current and ended events through the authenticated `--require-events` smoke. Its profile fixture includes `"events":{"currentId":"<scheduled-or-active-event-id>","endedId":"<ended-prize-event-id>","selectionPrizeId":"<selected-prize-id>","assignedPrizeId":"<assigned-prize-id>"}`. Use a visible, unwithdrawn assignment owned by that profile; add `selectionEventId` if the selection belongs to a different event. After verification, resume events and dependent stores, resume only Queues paused for maintenance, and repeat production smokes:

```sh
npm run manage:events -- --resume-d1
npm run manage:event-prize-withdrawals -- --resume
npm run manage:profile-canonical -- --resume
```

## Wager reservation D1 operations

Frozen balances and operation records are current D1 application state. Preserve consumed operation tombstones and pending settlements. Freeze canonical profiles before reservation maintenance:

```sh
npm run manage:profile-canonical -- --freeze
npm run manage:wager-reservations -- --status
npm run manage:wager-reservations -- --freeze
npm run manage:wager-reservations -- --recover-admission <admission-id> --confirm-request-finished --confirm-source-reconciled
npm run manage:wager-reservations -- --resume-d1
npm run manage:profile-canonical -- --resume
```

Recover only an expired admission whose original request has finished and whose uncertain effects have been reconciled. Resume requires admissions and gameplay leases drained. Include `mons-link-wager-settlement-data1` in coordinated maintenance because it executes settlement retries. Validate frozen reads and stale-client rejection while canonical writes remain frozen, then verify normal wagering after resume. Keep writes frozen and repair forward on failures; canonical balances, reservations, and wager settlement records must stay consistent.

## Event-prize withdrawal D1 operations

`EVENT_PRIZE_WITHDRAWALS_DB` owns admission, leases, persisted Solana submissions, and completion records. Its runtime control accepts `d1` and `frozen`:

```sh
npm run manage:event-prize-withdrawals -- --status
npm run manage:event-prize-withdrawals -- --freeze
npm run manage:event-prize-withdrawals -- --resume
```

Freeze storage before terminating a withdrawal Workflow or changing its schema. After freezing, confirm `activeLeases` is zero before changing its coordinated state.

After promoting a candidate, run a unique read-only preflight before resuming withdrawal storage. Use `--body` to send `instance_id` and the nested `params` object together. The pinned CLI sends `--params` as a string, which the Workflow rejects.

```sh
event_prize_preflight_id="preflight-$(date -u +%Y%m%d%H%M%S)-$$"
event_prize_preflight_body=$(printf '{"instance_id":"%s","params":{"schemaVersion":2,"dataEpoch":1,"kind":"preflight"}}' "$event_prize_preflight_id")
npm run cf:maintenance -- workflows instances create mons-link-event-prize-withdrawal-data1 --body "$event_prize_preflight_body"
npm run cf:maintenance -- workflows instances get "$event_prize_preflight_id" --workflow-name mons-link-event-prize-withdrawal-data1
```

Confirm that `create` returns the requested `id` and the published Workflow's `version_id`. If the instance is queued or running, repeat only the `get` command for the same ID. The preflight must complete with `{"ok":true,"status":"ready"}`. It validates the encrypted wallet identity, Metaplex runtimes, and a read-only Helius request without building or sending a transaction.

## Queue and Workflow operations

| Queue                                           | Work                                                    |
| ----------------------------------------------- | ------------------------------------------------------- |
| `mons-link-auth-recovery-data1`                 | Profile recovery                                        |
| `mons-link-profile-game-projection-data1`       | Rating, invite, automatch, and profile-link projections |
| `mons-link-event-profile-game-projection-data1` | Event navigation previews                               |
| `mons-link-telegram-projection-data1`           | Automatch, rating, and event Telegram projections       |
| `mons-link-telegram-delivery-data1`             | Telegram message delivery                               |
| `mons-link-wager-settlement-data1`              | Wager settlement retries                                |

Each producer targets its owning queue. Scheduled sweeps recover pending jobs and outboxes in their owning D1 databases. Session and event transitions retain their guarded journals and idempotent invite-effect receipts. Do not purge Queues or delete pending jobs or outboxes during incidents.

`mons-link-event-progress-data1` owns scheduled event starts and retriable synchronization. Inspect every page of Workflow instances before schema maintenance when version-pinned work could still be active:

```sh
npm run cf:maintenance -- workflows instances list --workflow-name mons-link-event-progress-data1 --per-page 100 --page 1
npm run cf:maintenance -- workflows instances list --workflow-name mons-link-event-prize-withdrawal-data1 --per-page 100 --page 1
```

## Telegram D1 operations

Delivery and recovery records live in `TELEGRAM_DB`. Apply its schema before promoting a Worker that requires it:

```sh
npm run cf:maintenance -- d1 migrations apply 1cf2a7f7-e6d3-4f79-a30d-6151fb6e218b --dir cloud/workers/api/telegram-migrations
```

`telegram_runtime_control` uses `d1` and `frozen`. Missing or unreadable control state fails closed. Ambiguous sends remain `uncertain` and require an operator-reviewed recovery action; never retry them blindly.

## Auth maintenance and recovery

`AUTH_MUTATIONS_DISABLED` in `cloud/workers/api/cloudflare.config.ts` is the tracked auth maintenance switch. Change it through candidate upload, explicit Version ID promotion, and custom-domain smoke; do not create Dashboard overrides.

`mons-link-auth-recovery-data1` is the only auth recovery Queue. Delivery is idempotent, and the scheduled sweep re-enqueues stale jobs. Investigate a stuck job without purging the Queue or deleting its job record. Auth origins are enforced in code.

## Frontend release

Prepare the frontend with `preview`, which performs an isolated build, client checks, and candidate upload. Verify the unique preview when the affected behavior works on that origin. When frontend changes depend on API changes, promote and verify the API first.

```sh
npm run deploy -- preview
npm run deploy -- production --version-id <version-id>
```

Promote the prepared frontend's exact version without rebuilding. Verify the affected page on `mons.link` and allow necessary propagation or retries without an overall release deadline. Routine releases preserve supported HTTP and WebSocket contracts. Existing tabs using retired reaction v1 need to reload the current frontend; stored reactions are preserved. Finish after the required checks pass.

## Secrets

Session signing keys, X credentials, Telegram credentials, Helius, and the prize wallet remain encrypted Worker secrets. Preserve their existing values during routine releases. The `TELEGRAM_QUEUE_BRIDGE_SECRET` operator credential also has a protected local copy; see [cloud operations](../cloud/README.md#telegram-recovery-and-announcements).

Stage reviewed secret changes through versioned candidate operations, inspect the final candidate's binding names, then promote that exact version. Deleting a secret through a command that immediately deploys is not a substitute for candidate preparation. Never log secret values or remove shared user-level provider authentication.

## Deferred Firebase cleanup

The [canonical cleanup report](../cloud/reports/canonical-cleanup-2026-11-01.md) records the completed migration, retained evidence, and deferred Firebase cleanup. Current operations do not use the completed migration executor.

The deferred scope is eligible obsolete data in Firebase project `mons-link`, pending account access. Project deletion is outside this cleanup. Preserve financial records, authentication and revocation state, recovery evidence, and protected archives. Repository cleanup does not establish the current state of external infrastructure.
