# mons cloud operations

Run commands from the repository root. See the [architecture and command map](../README.md) and [Cloudflare deployment guide](../scripts/deploy-cloudflare.md).

The [data boundary inventory](data-boundaries.md) records persistence and transport contracts, compatibility requirements, and validation coverage.

## Canonical data

`PROFILE_DB.profile_login_owners_canonical` is the sole source for login-to-profile ownership, including merge targets. Unreadable or inconsistent ownership fails closed. Profiles, ratings, recovery, wagers, and transaction guards live in profile D1; browser sessions and intents live in auth-state D1.

The invite Durable Object owns active match records and timer claims. Gameplay D1 owns actor/match routes, immutable archived records, invite metadata, automatch, session receipts, discovery, projection outboxes, and locks. Events, Telegram delivery, and prize withdrawals have their own D1 databases.

The API router lists the exact HTTP methods and paths eligible for read-only execution. These requests check the primary gameplay database before and after the handler and return maintenance if either check fails, the application is inactive, or the epoch or generation changes. They create no admission rows. Keep handlers that need writes, room calls, Queues, Workflows or background tasks on the regular admission path.

Current timer starts live in the invite object's `match_state_timer_starts_canonical` table. Preserve verified local-layout metadata, writer guards, receipts, and retained outcomes. [Canonical timer storage](../scripts/deploy-cloudflare.md#canonical-timer-storage) defines initialization, replay, and release requirements.

Worker and portable-runtime callers use typed domain repositories for matches, sessions, wagers, events, leases, Telegram delivery, and prize withdrawals. Event and session plans preserve their existing guarded commit stages. Compatibility codecs retain the exact persisted path encodings and replay digests; legacy-shaped test adapters live only with the tests.

Wager mutations require a `WagerWriteRepository` supplied inside the reservation runtime's admitted callback. Base gameplay repositories expose wager reads; required write capabilities supplement the existing runtime admission and SQL guards.

Rematch preparation reads both participants through the existing match-record batch API, sharing routing, authority checks, and room reads. Join and ensure-match operations retain their scalar reads so an existing participant match can return without reading the opponent.

To cancel a proposal, the browser includes its `pendingMatchId` in `POST /rematches/end` and preserves that condition on retry. The Worker checks the proposer and match under the invite lock. If acceptance won the race, the Worker returns HTTP 409 with `rematch-no-longer-pending` and the browser reopens the accepted match. Ending a completed series omits `pendingMatchId`.

Preserve existing login IDs, applied SQL migrations, immutable snapshots, imported legacy match records, rating completions, source digests, and both event receipt stages. The data epoch is 1; the [canonical cleanup report](reports/canonical-cleanup-2026-11-01.md) records the completed cutover and retained evidence. Typed timestamp and counter commands resolve before persistence and digest calculation; stored compatibility formats do not authorize rewriting historical data.

## Browser sessions and profile recovery

Persistent browser sessions use five-minute Worker access tokens. Refresh and revocation are coordinated in D1. Session creation and refresh accept `bootstrapIdentity=1`, independently of game or event bootstrap parameters, to return the full verified public profile from one read-only canonical lookup. An authoritative missing owner returns `profile: null`; unavailable enrichment preserves the session token. `GET /auth/identity` retries profile reads without repair writes. `POST /auth/profile/sync` provides explicit canonical profile repair and restoration, including the exceptional Apple/X missing-username repair.

Browser DevTools exposes `auth:restore-start`, `auth:local-ready`, `auth:session-ready`, `auth:identity-ready`, and `auth:name-committed` marks. `auth:name-visible` is a guarded two-animation-frame approximation after the verified label commits, not an exact paint measurement. Session responses expose `session`, `identity` when requested, and `total` in `Server-Timing`, alongside existing game/event phases. No timing telemetry is uploaded.

Canonical ownership changes create catch-up work atomically in D1. The scheduled sweep recovers Queue dispatch. Completed jobs stay absent; do not reset request IDs or replay cursors. `mons-link-auth-recovery-data1` owns idempotent profile recovery. Investigate a stuck job without deleting it or purging its Queue.

Auth recovery reports `done`, `continued`, or `deferred`. A confirmed page or phase advance sends one immediate continuation before acknowledging the current message. Waiting, contention, uncertain commits, and failed continuation sends retain the 60-second retry. Continuations do not update the job clocks: the game and final-job quiet periods still require 60 seconds, and initial dispatch, bounded page sizes, single-consumer concurrency, and stale-job recovery remain unchanged.

`AUTH_MUTATIONS_DISABLED` is the tracked auth maintenance switch. Change it through candidate upload and explicit promotion. Auth intents are consume-once and revision-fenced; do not manually edit active rows.

The five-minute auth cleanup sweep processes at most 1,000 rows per deletion or compaction phase, ordered by age and ID. Retention periods and replay dependencies remain enforced; any remaining backlog continues on the next scheduled sweep.

### Auth recovery quarantine

The recovery sweep quarantines malformed jobs by their raw profile ID and `CAST(revision AS TEXT)` token in `PROFILE_DB.profile_auth_recovery_quarantine_canonical`. It retains the canonical job unchanged and skips that revision on later sweeps; a changed revision is eligible again. Raw identifiers and snapshot comparisons preserve database bytes, including BLOBs and invalid UTF-8. Quarantine logs identify jobs using `profileIdHex` and `revisionHex`. Deleting a completed canonical job also removes its quarantine marker.

Healthy scan rows carry only their ordinary fields and raw key metadata. Malformed rows receive a primary reread with a full byte-preserving observation before quarantine. A row repaired before that reread waits until the next sweep; a repair after it prevents the stale quarantine write.

Inspect retained jobs with this read-only query against `PROFILE_DB`:

```sql
SELECT hex(quarantine.profile_id) AS profile_id_hex, quarantine.reason,
       hex(quarantine.revision_token) AS revision_token_hex,
       quarantine.quarantined_at_ms, jobs.*
FROM profile_auth_recovery_quarantine_canonical AS quarantine
JOIN profile_auth_recovery_jobs_canonical AS jobs USING (profile_id)
ORDER BY quarantine.quarantined_at_ms, quarantine.profile_id;
```

Repair quarantined data only under the canonical profile maintenance procedure below, preserving job IDs, source IDs, and existing replay cursors. A reviewed repair must bump the canonical job revision so recovery can reconsider it; do not manually edit active rows or clear markers to force retries.

## Setup

```sh
npm ci
npm ci --prefix cloud/runtime
npm ci --prefix cloud/admin
npm run check:all
```

The complete gate requires Node.js `^24.22.0 || ^26.12.0` and needs no Java or external database emulator. Release commands use the pinned Cloudflare CLI and Vite builds, isolate developer environment files, and preserve encrypted Cloudflare secrets. The compatibility `cloud/workers/api/release.env` stays empty.

Portable runtime code and shared contracts are authored in `cloud/runtime/src/`. After changing source, run `npm run generate:runtime` and commit the emitted CommonJS modules and declarations with it. `npm run watch:runtime` keeps those outputs current during development. `npm run check:runtime` lints and typechecks the source and verifies generated output freshness; it also runs before frontend builds, API upload dry-runs, and API candidate uploads. Existing Worker, admin, browser, and Node import paths continue to consume the generated files.

## Backend telemetry

Automatch retains its `automatch_timing` logs and `Server-Timing` headers. Rating updates, known event mutation POST routes, and scheduled recovery emit `d1_timing` logs without changing response headers. New scopes sample once at 10%; unsampled scopes use the original bindings and log only terminal exceptions or HTTP 5xx responses, with `d1: null`. Cloudflare's configured log sampling still applies independently.

D1 metrics aggregate calls, failures, client latency, and available SQL duration and row counts by database binding and phase. One batch counts as one call, with metadata summed across its statements. Canonical control reads and selected automatch, rating, and event point reads use a single-row helper backed by `all`, retaining result metadata without changing SQL, session routing, or query counts. Native `first`, `raw`, and other calls without result metadata remain visible through coverage counts; row totals describe only observed metadata. Concurrent calls can make summed latency exceed the scope's elapsed time. Metrics close when the main operation finishes, so eager background work may be partly included; telemetry does not wait for background completion. Telemetry logs contain fixed operation labels and numeric measurements, never SQL, parameters, result data, or exception messages.

Scheduled-task entries include their nested phases' D1 work. Task and nested-phase entries overlap and must not be summed; scope and database totals count each call once.

Recovery failure logs retain their existing event names and include the recovery scope, phase, validated record identifiers, and bounded error summaries. Malformed identifiers are omitted in favor of the item index; successful auth and projection quarantine reports identify retained records in hexadecimal. Reports never include record payloads or stacks, and logging failures do not interrupt recovery. Each failed repair or claim is reported before dispatch, so a later Queue failure cannot hide it. Successful work still dispatches before accumulated record failures are raised, with enqueue failures retaining precedence. Telegram sweep failures retain all failed lanes as aggregate causes.

Profile-game automatch, event, profile-link, and rating recovery, plus Telegram automatch and rating recovery, read at most two ten-record pages per stream during each five-minute Cron. The malformed automatch profile-outbox scan has its own two-page budget. Event Telegram retains its existing 100-record limit; auth recovery and event-progress limits are unchanged. Page reads preserve each stream's original cutoff, concurrency, claim timestamps, and admission guards.

Continuation excludes the exact raw identities already scanned before applying the SQL limit, including rows discarded during inspection. It proceeds only after dispatch succeeds and a full page supplies distinct bounded identities. Oversized keys stop continuation after the current page is processed normally. No cursor or continuation message is persisted. Failed records remain recoverable; healthy work continues within the bounded scan, and a scan, admission, or Queue failure stops that stream while independent streams finish. SQL statements inside a D1 batch and D1 binding calls are counted separately in the combined scheduled-budget tests.

Automatch outbox recovery uses the canonical scheduling fields and indexes while preserving stored payloads and deterministic ordering. Validate actual query plans when changing its recovery queries.

Healthy automatch recovery claims reuse the scanned outbox snapshot for their first attempt. Seeded writes assert the revision before the existing admission and resource guards; stale or unusable snapshots fall back to primary reads. Snapshots remain local to the sweep, reducing database round trips without changing Queue payloads, malformed-record repair, or scan limits.

Event rating and persisted-outbox recovery emit `event_progress_recovery_record_failed` with scope `event-progress`, source `rating` or `outbox`, the failing phase, and validated identifiers. Failed items retain their original errors while other items continue; stale outbox snapshots are benign no-ops and are not logged as failures.

## Canonical profile maintenance

Use the [coordinated profile and move controls](../scripts/deploy-cloudflare.md#canonical-profile-d1-maintenance) for freezes and resumes. Move submissions check the game database twice and reject changes to the move revision. A login acting for another login still requires live profile ownership verification.

```sh
npm run manage:profile-canonical -- --status
npm run manage:profile-canonical -- --audit
```

Ordinary commits check topology only for affected profiles, so unrelated corruption does not block healthy updates. `--audit` checks topology across the whole profile store with one read-only query and reports counts for inconsistent retiring-profile redirects, active profiles with redirects, and login owners, auth methods, or recovery jobs without an active profile. It exits unsuccessfully for any violation or unreadable result and does not change maintenance state.

Schema maintenance may require `--freeze`, affected Queue pauses, verification of drained admissions/leases, the reviewed D1 migration, and `PRAGMA foreign_key_check`. Resume only after required checks pass. The deployment guide contains store-specific commands. Routine code changes and compatible additive schema changes do not need this procedure. Never rewrite profile ownership, delete imported profile fields, or restore a coordinated database independently.

### Projection recovery quarantine

Scheduled recovery records malformed profile-link jobs in `PROFILE_DB.profile_link_catchup_quarantine_canonical` and malformed rating projections in `PROFILE_DB.rating_projection_recovery_quarantine_canonical`. The canonical job or rating row remains unchanged. A marker suppresses only the matching raw identifier and `CAST(revision AS TEXT)` token; rating markers also select one lane: `event-progress`, `profile-game`, or `telegram`. Other lanes and healthy records remain eligible. A changed revision is reconsidered, and canonical-row deletion cascades to its markers. Point reads, Queue processing, and mutation validation remain strict.

Quarantine writes compare the exact observed snapshot so a concurrent repair is not hidden. Successful reports use `loginUidHex` or `operationIdHex`, `revisionHex`, and, for ratings, `projectionKind`. Raw-key comparisons preserve BLOB and invalid UTF-8 identities. Read retained markers without modifying data:

```sql
SELECT hex(quarantine.login_uid) AS login_uid_hex,
       typeof(job.login_uid) AS login_uid_type,
       hex(quarantine.revision_token) AS revision_hex,
       hex(CAST(job.revision AS TEXT)) AS current_revision_hex,
       quarantine.reason, quarantine.quarantined_at_ms
FROM profile_link_catchup_quarantine_canonical AS quarantine
JOIN profile_link_catchup_jobs_canonical AS job USING (login_uid)
ORDER BY quarantine.quarantined_at_ms, hex(quarantine.login_uid);

SELECT hex(quarantine.operation_id) AS operation_id_hex,
       typeof(rating.operation_id) AS operation_id_type,
       quarantine.projection_kind,
       hex(quarantine.revision_token) AS revision_hex,
       hex(CAST(rating.revision AS TEXT)) AS current_revision_hex,
       quarantine.reason, quarantine.quarantined_at_ms
FROM rating_projection_recovery_quarantine_canonical AS quarantine
JOIN rating_updates_canonical AS rating USING (operation_id)
ORDER BY quarantine.quarantined_at_ms, hex(quarantine.operation_id),
         quarantine.projection_kind;
```

Repair canonical data only through the existing profile maintenance procedure, preserving job/request IDs, rating completions, replay state, and cursors. A reviewed repair must bump the canonical revision; do not delete markers or pending work to force retries.

## Gameplay and operators

Moves, takebacks, timer starts/claims, surrender, and rematches use authenticated Worker APIs and typed Durable Object mutations. Cumulative delivery preserves prefixes, replay, status, and timer fences. Pending downstream effects remain durable and recover through the existing alarm.

Each alarm processes up to 20 due timer effects in order. If a record fails validation, the room logs `canonical_match_effect_invalid`, keeps the original payload pending, and retries it after one minute while continuing with valid records. A concurrent repair keeps its own deadline.

Timer markers and match updates commit in one local transaction, preserving the first deadline for each highest turn across retries, takebacks, and eviction. Follow the [timer storage requirements](../scripts/deploy-cloudflare.md#canonical-timer-storage) when changing or releasing this behavior.

`GET /matches/snapshot?playerId=…&matchId=…` resolves D1 routing and reads the exact canonical or archived match. An absent route returns `match: null`; unavailable canonical state is an error. Public historical pairs come solely from D1 and never backfill on reads.

```sh
npm run manage:match-state -- --status
npm run manage:match-state -- --inspect-admissions --directory <new-private-output-directory>
npm run manage:invite-source -- --status
npm run manage:automatch-state -- --status
npm run inspect:state -- --domain match-discovery
npm run inspect:state -- --domain match-presentations
npm run inspect:state -- --domain wagers
npm run inspect:state -- --domain event-receipts
```

Match inspection reads its import identity from D1 and writes an immutable protected report; original migration files are not required. Completed migration phases and source-proof operations are rejected. Invite and automatch inspection/reconciliation retain exact canonical-record evidence and current D1 recovery safeguards. Do not clear unexplained admissions or locks.

## Live delivery and appearance

Paired games use one `mons-game-v2` WebSocket at `/invites/:inviteId/matches/:matchId/live`. The room sends one initial snapshot per channel (`metadata`, `matches`, `wagers`, `reaction`) and wraps subsequent channel updates in `{ channel, message }`. All four share one heartbeat and session. Each keeps its own payload rules and delivery limits. Matches and appearances follow the selected match. Reactions span the invite.

Authenticated players submit `{ type: "move", id, command }` after all four snapshots arrive. Only the sender receives the corresponding `move-result` with that ID. On disconnect, timeout or temporary unavailability, the browser can send the exact command to `POST /matches/move`. Both routes check the player's current permission, rate limit and move authority before the room commits the action. Spectators cannot submit moves.

The command identifies the confirmed action count for one player and includes digests of their history and board position. Each pending action carries its input and resulting position. The room checks the history prefix and the position at the point where committed actions end. This distinguishes a takeback from a duplicate even when both lead to the same position. An exact retry of a move committed before a timer claim succeeds without another write. The claim still blocks any new suffix.

The published match revision covers both players. For an append, the room sends one delta to all eligible viewers when it is smaller than the full snapshot. Changes to players, timers, status or other fields use full snapshots. A heartbeat includes the latest revision so the browser can discover a lost final update. A gap triggers an HTTP snapshot request. Older responses cannot replace a newer board. See the [upgrade and rollback procedure](../scripts/deploy-cloudflare.md#multiplayer-protocol-upgrades).

For a consecutive move, the room can combine the committed player record with the cached opponent record. It checks the canonical source revision, epoch, invite metadata and player identities before publishing. Missing or inconsistent cached state triggers a canonical read of both records.

Overlapping connections to the same match can share a refresh while wager reads continue independently. Before accepting a socket, the room checks that the match snapshot is less than one second old and the wager read started less than five seconds ago. A metadata refresh does not extend the life of a wager snapshot. The room also checks that the snapshots agree on the invite revision and that the viewer still has access. A move that finishes during a reconnect restores a missing repair deadline and preserves an earlier one.

Pending games use individual sockets. On pairing, each channel keeps its working connection until its first valid shared snapshot arrives. During this handoff the shared connection handles proactive token renewal. If the handshake fails, each individual channel checks its original renewal deadline and immediately reauthenticates if due. Session expiry still applies on the server. Clients can continue using the individual v2 match endpoint if the shared socket is unavailable.

The Worker, browser and live smoke check require an initial appearance for every player with a match record or a registered proposal for that rematch. The browser holds an early reaction snapshot until the first metadata and match snapshots confirm who must appear. An incomplete snapshot triggers fallback. A proposal with only the proposer's record can still open normally.

Game bootstrap checks access before contacting the room. When invite metadata needs refreshing, one request per room can prefetch the guarded invite in its RPC admission batch. Other callers proceed through their own admissions and can start the normal read if they arrive first. Only the original request can use the prefetched rows. When a migration ID needs additional validation, the room skips the prefetch and reads the guarded invite after admission.

The room repeats the guarded read if admission saw a transition, the metadata was refreshed or invalidated, or the prefetch expired. It checks the five-second expiry both before and after validating the source revision and pending transitions on the primary. If the selected match is missing, the room can return current metadata in the same reply so the Worker can recheck access and select again.

If a match read loses the response to its admission batch or deferred insert, the room checks the original operation ID and application controls on the primary. It can resume an exact running admission or retry a confirmed missing insert under the same ID, with at most three insert attempts in total. Recovery discards any prefetch. The room can serve a fresh cached match and performs a guarded invite read only when metadata needs refreshing. Unconfirmed or conflicting admissions prevent room work and retain their evidence.

Gameplay migration `0043_room_admission_receipts.sql` must precede the Worker update. A recovered room read records its operation ID atomically with child cleanup while the parent is still running. The final retry check also records a confirmed absence. Both inserts check this receipt so late delivery cannot reopen the child. Each cleanup examines at most 32 receipts, starting at the current operation's random UUID and wrapping to the first key as needed. It removes only receipts whose parents have stopped running. A retry that observes a changed migration ID must revalidate the application controls before inserting. Keep the table on rollback.

Game sessions stage new player records in the room before D1 commits. Creation invalidates cached and in-flight invite reads immediately, so the room checks the pending transition before publishing another match snapshot. The final D1 batch publishes the new snapshot routes, appearance registrations and invite changes together. Recovery uses the same batch. A player can have a committed record before accepting a rematch.

Invite metadata uses `/invites/:inviteId/metadata` and its `mons-invite-metadata-v1` socket. Wager snapshots use `/invites/:inviteId/wagers` and `mons-invite-wagers-v1`. Individual match updates use `mons-match-sync-v2`. These channels have separate revisions, admission checks, and broadcasts in the same Durable Object.

Paired invites allow spectators. Pending open invites require authentication; pending private invites require canonical host ownership. Metadata never exposes passwords, another login's operation ID, or private wager bookkeeping. The browser discards stale revisions and recovers through bounded HTTP reads when sockets are unavailable.

Reaction and presentation sockets use `mons-reactions-v2` with an explicit match ID. Existing v2 hibernating attachments remain valid; retired v1 reaction sockets close on their next room wake without changing stored reactions. Metadata, wager, and match sockets retain their separate protocols. Registered actor existence and canonical Durable Object state are required for appearance reads. Appearance updates preserve operation-ID replay and expected revisions; immutable historical appearances do not change when live cosmetics change.

Match mutations notify subscribers immediately; the server checks for missed match notifications every five seconds. HTTP cache freshness and browser fallback retain their one-second interval. The shared alarm handles session expiry and socket refreshes before delivering pending durable effects. Timer claims return after their durable commit and notification scheduling; downstream delivery runs through the alarm. Preserve its namespace, records, revisions, and per-channel ownership. `smoke:invite-lifecycle`, `smoke:reactions`, and `smoke:invite-metadata` verify the corresponding canonical behavior. Lifecycle checks own their temporary sessions and games and clean them up.

### Multiplayer admission benchmark

Run the local benchmark from the repository root with the API runtime fixtures. It uses isolated Cloudflare Workers, Durable Objects and D1 databases. It does not contact production.

```sh
VITE_BENCHMARK_ADMISSION=1 npm run test:api:runtime -- admissionBenchmark.test.ts --reporter verbose
```

Each run measures warm HTTP bootstrap through JSON decoding, then WebSocket upgrades with 16 and 128 spectators already connected. Each case uses five warm-up batches and 50 measured batches. Guests connect individually and spectators connect four at a time. Timing stops at the upgrade response. Every socket must then receive all four welcome snapshots. A separate guest connection counts socket lookups and attachment reads without instrumenting the timed requests.

For a before-and-after comparison, run the same benchmark file on both revisions, alternate the order on an otherwise idle machine, and compare median p50 and p95 across runs. The [browser delivery benchmark](../scripts/deploy-cloudflare.md#browser-delivery-benchmark) measures moves after admission.

## Events, wagers, and withdrawals

Event control supports `d1` and `frozen`. The event-progress Workflow owns scheduled starts and retriable synchronization; existing instances retain their IDs, payloads, and versioned code during compatible releases. Event mutation intents and both receipt stages preserve exact replay and cross-database consistency. Never bulk-delete admissions or detach pending intents.

After a confirmed match end, the client synchronizes the event immediately without waiting for rating processing. `GET /events/:eventId/socket` uses `mons-event-updates-v1` and a separate `EventUpdates` Durable Object to announce committed event revisions to authenticated viewers. Notifications carry the event ID, database epoch, and revision; `/events/snapshot` remains authoritative. The client shares one socket per viewed event, refreshes from the primary on newer hints, and retains two-second polling for recovery. Notification failures do not undo committed event transitions.

`GET /events/prizes` always returns a page of up to 100 assignments within the response-size budget. Every page includes `nextCursor`, which is an opaque continuation token or `null`; send the token as `?cursor=…`. Pages retain one canonical profile, database epoch, and revision; a changed snapshot returns HTTP 409. The browser assembles a complete `ProfileEventPrizesSnapshot` from the wire `ProfileEventPrizesPageResponse` pages before updating inventory, carries D1 bookmarks between pages, and can restart once within the 30-second deadline.

Scheduled-event recovery discovers up to 800 urgent candidates and reads a 100-event background page using `EVENT_DB.event_scheduled_recovery_cursor`. Indexed reminder-window reads and bounded prize-catalogue lookups put announcements due within ten minutes ahead of ordinary or overdue starts. Missing announcement schedules take priority over matching checkpointed outboxes, so repeated sweeps make progress through deferred reminders. Urgent recovery runs independently of cursor and background reads; a failed recovery query preserves the cursor while available work still runs.

Execution reserves 10 call-budget units per start plus 40 per eligible announcement, including retry headroom. Urgent work has 4,500 units and background work has a separate 1,000, so announcement fan-out is bounded and urgent traffic cannot starve the background cursor. Only an affordable ordered prefix runs; the cursor stops before deferred records and wraps only after the final page is fully traversed. Individual attempted failures retain their existing retry behavior. Canonical records, outboxes, Workflow identities, and admission guards remain intact. Checkpoint revision comparisons protect overlapping sweeps; do not reset the cursor to replay announcements.

Scheduled-event recovery, persisted progress outboxes, and rating recovery run independently with reserved concurrency of ten, five, and five records respectively. Each sweep serializes work targeting the same Workflow ID and retains its write admission until every recovery task settles.

For each selected urgent or background page, the sweep checks scheduled starts, prize announcements, and Sunday reminders in one indexed D1 read. It skips matching outboxes only while their next reconciliation is still in the future. Other jobs use the existing guarded batch to insert a missing outbox and read the stored row for dispatch. If the page lookup fails, the sweep uses the guarded path for that page and preserves the cursor for replay.

Rediscovery preserves the original JSON, queue times, and reconciliation deadline, including older three-hour reminders. Event creation and updates still commit their announcement markers atomically with the event. New Workflow instances are inspected directly from the creation result. Duplicate creation results use the existing lookup fallback.

Transition recovery decodes up to 100 pending intents individually. A malformed intent remains pending and keeps its event fenced. The sweep logs `event_transition_recovery_invalid_intent`, continues with valid entries on the page, and reports the failure at the end. Investigate retained records without clearing the fence or rewriting the intent.

Progress-outbox recovery uses `event_progress_outboxes_canonical.next_reconcile_at_ms`, independently of the stored outbox JSON and Workflow parameters. A confirmed waiting Workflow more than ten minutes before execution is checked again at the earlier of one hour later or ten minutes before execution. Other nonterminal states, unconfirmed or recreated instances, and provider failures remain eligible at the next five-minute Cron boundary. Initial producer dispatch remains immediate after durable persistence.

Scheduled starts, announcements, and persisted-outbox recovery share this eligibility check. Checkpoints compare the exact observed payload and permit a concurrent urgent result to shorten a later check. Completion only removes the observed outbox; a checkpoint cannot recreate an acknowledged row. Changed outbox writes reset eligibility, including writes from older Worker versions, while identical upserts preserve it. Admission and snapshot guards remain enforced. Do not manually postpone checkpoints to hide failed work.

Malformed progress-outbox quarantine archives and removes only the exact observed ID and stored JSON in one admitted D1 batch. A concurrent replacement remains pending and leaves any existing archive untouched. Archive fields and event associations retain their existing format. Non-text outbox IDs remain untouched without blocking healthy recovery; other unsupported malformed storage still fails closed.

`PROFILE_DB.invite_wager_states_canonical` owns proposals, agreements, settlement state, and resolution markers. Reserved balances, consumed operation tombstones, pending settlements, and replay records are current application data. Current wager incidents use `manage:wager-reservations` and canonical-profile maintenance. Reconcile uncertain effects before settling an expired admission.

`WAGER_SETTLEMENT_QUEUE` sends initial and deferred settlement retries to `mons-link-wager-settlement-data1`, with exhausted retries retained in `mons-link-wager-settlement-data1-dlq`. The consumer preserves profile and reservation admission checks and runs independently of Telegram delivery. Inspect the settlement DLQ during recovery; preserve operation IDs and reconcile canonical state before replaying a specific task. Queue ownership and release checks are in [wager settlement delivery](../scripts/deploy-cloudflare.md#wager-settlement-delivery).

Prize withdrawals retain D1 leases, destination identity, signed transaction bytes, exact signature recovery, and completion records. Freeze affected storage before a schema change or terminating an instance. The read-only withdrawal Workflow preflight validates wallet identity and RPC access without sending a transaction. Never manually rewrite assigned prizes or replay a possibly completed transfer.

Completed-withdrawal cleanup checks admission and profile prize revisions even when an assignment is absent or belongs to a different prize. These no-op checks leave prize revisions, timestamps, and cached history validators unchanged. Matching removals retain the existing guarded deletion and advance the prize revision once; generic prize transactions retain their original commit behavior.

## Telegram recovery and announcements

Telegram delivery is authored in `cloud/runtime/src/telegram/`. The delivery engine is the public facade; typed state transitions, delivery control, manual recovery, desired operations, sends, and cleanup have separate modules. Stored records retain their original fields and compatibility behavior. Retry proofs, send-in-flight markers, receipts, and gate ownership remain durable recovery evidence; an uncertain send still requires an explicit reviewed recovery action.

Event Telegram projection runs through `mons-link-telegram-projection-data1`. Every supported API or Workflow mutation writes `EVENT_DB.event_telegram_projection_outboxes_canonical` and increments the generation in `event_telegram_projection_state_canonical` atomically with the event update. The five-minute Worker schedule recovers pending markers; all event mutations pass through the canonical Worker repository.

Event creation accepts `telegramAnnouncements` with three required booleans: `invite` sends the initial invite, `matches` sends event start and match updates, and `results` sends final results. The creation UI defaults all three to false. Omitting the settings defaults all three to false. Canonical event records require these settings; `announceOnTelegram` is not an accepted event field.

When `invite` is false, joins and postponements cannot send an invite. A confirmed delivery receipt for `event:<event-id>:upcoming`, with instance `event:<event-id>:upcoming:v2` and destination `community`, permits edit-only updates; a missing message is never replaced automatically. Manual invite sending remains a separate future operation. That sender must record the canonical delivery receipt and enqueue event projection after confirmation to refresh participants immediately; otherwise the next event mutation picks it up. Start/match updates and final results work independently of invite delivery.

The Queue operator bridge credential is provisioned in the protected local file `/Users/ivan/.config/mons-link/secrets/telegram-queue`. Pass its path explicitly with `--bridge-secret-file`; commands require this explicit credential and use no environment fallback.

Delivery and recovery records live in the `TELEGRAM_DB` D1 database. Ambiguous sends remain `uncertain` and are never retried automatically. Preview and execute one reviewed recovery action through the signed Worker command endpoint:

```sh
npm run recover:telegram -- --message-key <key> --action confirm-send-absent --bridge-secret-file /Users/ivan/.config/mons-link/secrets/telegram-queue
npm run recover:telegram -- --message-key <key> --action confirm-send-absent --bridge-secret-file /Users/ivan/.config/mons-link/secrets/telegram-queue --execute
```

Use `confirm-send-applied --message-id <telegram-message-id>` when Telegram created the message, or `abandon` to retain the audit record and stop delivery.

New Sunday Mons reminders send automatically four hours before the scheduled event start. Previously queued three-hour reminders retain their original schedule, and participant updates preserve the heading of already-sent messages. Rollback versions must support both retained schedules. Only scheduled events with `isSundayMons === true` and a valid start time qualify; prizes are not required. The standalone HTML message goes to the community destination with notifications enabled and link previews disabled:

```text
sunday mons in 4 hours!

https://mons.link/event/{eventId} <tg-emoji emoji-id="5355002036817525409">&#11088;</tg-emoji>
```

The reminder includes the same participant list as the event-created message once at least two participants have joined. Both lists update as scheduled-event participants or their appearance change and freeze when the event starts. Reminder edits work independently of invite announcements and never replace a missing or deleted message.

To refresh an already sent reminder, submit exactly `{"kind":"event-reminder-refresh","eventId":"<event-id>"}` to `POST /internal/telegram/command` with the existing Telegram bridge timestamp and signature headers. The command accepts only a scheduled eligible Sunday Mons event with a confirmed reminder receipt; it returns `202` with the projection request ID and message key, or `409` when the event or receipt is ineligible. It adopts the saved reminder message under `event:<event-id>:reminder` without changing its original announcement receipt. Repeated refreshes remain edit-only. A `dispatch-deferred` response means the durable projection outbox is pending recovery by the existing sweep.

Sunday Mons prize announcements send automatically one hour before the scheduled event start and additionally require prizes in the shared catalog. The album keeps catalog prize order and spoiler-covers every photo. Its first caption uses the lowercased, HTML-escaped catalog collection name inside a Telegram spoiler, followed by `starting in 1 hour` and the event link with the same automatch custom emoji. Both notifications operate independently of the invite, matches, and results settings, and an eligible prize event can receive both.

Each catalog prize can set `telegramImageUrl` for its announcement photo; omitted overrides use `imageUrl`. The website overlay and inventory always use `imageUrl`, with `imageWidth` and `imageHeight` describing that website image.

`EVENT_PROGRESS_WORKFLOW` sleeps until each notification's target; the existing event progress sweep discovers eligible events and recovers pending dispatches. Event changes persist eligible scheduling markers atomically before dispatch. Events first discovered after a notification's target skip that notification; previously scheduled jobs have a 60-second delivery grace period. Before sending, the workflow checks the canonical event and any required prize catalog entry under the event lease. A postponement can schedule a new job for each unsent notification; superseded jobs do nothing.

Each event has one permanent delivery identity per notification kind. A confirmed reminder or prize album never resends, including after postponement. Only safely retryable Telegram failures can retry within the grace period; timeouts, interrupted sends, and ambiguous responses block automatic retries to prevent duplicates. Historical manual prize receipts remain valid. These announcements have no manual send trigger and require no separate announcement bridge credential. Telegram D1 enforces delivery uniqueness per event and notification kind. Compatible announcement and reminder changes use the routine API release path; publish the event-progress Workflow definition when its code or dependencies change.

## Other admin tools

Canonical profile admin readers require an explicit `CLOUDFLARE_API_TOKEN` scoped to Account D1 Read for `PROFILE_DB`. They accept `frozen` and `active` and never use an interactive Cloudflare login token. Use a separate read-only operator token supplied through the process environment; do not place it in arguments or logs.

List profile addresses:

```sh
npm --prefix cloud/admin start -- --out-eth /secure/eth-addresses.txt --out-sol /secure/sol-addresses.txt
```

At least one output path is required. Address exports create new mode-`0600` files and refuse to overwrite an existing path; stdout contains counts only.

Publish GP, MP, or shooting-star leaderboard messages through the Queue bridge:

```sh
node --experimental-strip-types cloud/admin/topGpWithEmojis.ts 25 --bridge-secret-file /Users/ivan/.config/mons-link/secrets/telegram-queue
node --experimental-strip-types cloud/admin/topMpWithEmojis.ts 25 --bridge-secret-file /Users/ivan/.config/mons-link/secrets/telegram-queue
npm --prefix cloud/admin run shooting:alert -- --bridge-secret-file /Users/ivan/.config/mons-link/secrets/telegram-queue
```
