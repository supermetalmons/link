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

Play Again includes the intended `matchId` in `POST /rematches/propose`. The browser rechecks that round before each send. If a reply is lost and the socket already shows that round as pending or approved, the same session can retry the original operation ID and match ID to recover the receipt. Ending the series or moving to another round stops that retry.

Under the invite lock the Worker replays an identical receipt or checks the target before creating a round. If another tab already advanced the series, the Worker returns HTTP 409 with `rematch-target-changed` and the browser reloads the current match. Older clients can still omit the target.

End Match sends exactly one target to `POST /rematches/end`. The Worker checks it under the invite lock. A series close uses `approvedMatchId` (the invite ID for the original round). If the latest approved round differs, the Worker returns HTTP 409 with `rematch-target-changed`. A one-sided proposal leaves that target valid. Cancellation uses `pendingMatchId` and requires the actor's exact pending proposal. If acceptance won the race, the Worker returns HTTP 409 with `rematch-no-longer-pending`.

Both conflicts retire the saved request and trigger an invite refresh. Retries preserve the action, target and operation ID. Older tabs that omit both fields retain the original unconditional close behavior and receipt format.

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

Install the Chromium headless shell for the pinned Playwright version on first setup and after each Playwright upgrade. To skip the browser install, set `MONS_BROWSER_EXECUTABLE` to the path of an existing Chromium or Chrome executable.

```sh
npm ci
npx playwright install chromium --only-shell
npm run check:all
```

The complete gate requires Node.js `^24.22.0 || ^26.12.0` and needs no Java or external database emulator. Release commands use the pinned Cloudflare CLI and Vite builds, isolate developer environment files, and preserve encrypted Cloudflare secrets. The compatibility `cloud/workers/api/release.env` stays empty.

Root `npm ci` links the private workspaces. Node tools, tests and Vite read the same TypeScript files in `cloud/runtime/src/` and `cloud/shared/src/` through the package export maps. Run `npm run check:runtime` to check the packages and their tests. Both Worker builds run this check.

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

### Ordered moves

The [room](workers/api/src/matchStateStore.ts) validates socket and HTTP commands at the same write boundary. The room acknowledges committed retries even for historical one-sided registrations. Admission supplies the opponent from the invite. Both stored seats must match those players for new actions. The 20-second admission deadline is cleared on success and failure so it cannot delay room hibernation. A compact command can overlap a committed prefix. Only new actions run through the rules engine. Replays and superseded prefixes leave the log and revision unchanged. One transaction appends the accepted inputs, updates the acting player's record, advances the revision and seals any scoring win. The two writes share a writer context and each checks admission. The client receives a move update only after commit.

A proposed rematch requires both approvals before moves, timer starts or timer claims. For validated, gapless histories, admission uses the two series lengths. Sparse histories require an exact registration and a shared prefix. When a legacy seat already exists, acceptance assigns the opposite color to the joining player. The room preserves saved boards. Before approving an active rematch with saved positions, the API checks both positions with the same replay used to import a round. A missing seat uses the surviving seat’s position and an empty history. An inconsistent pair leaves the proposal pending. An unlisted historical round can recover an existing clock for the same players and turn, including a stored marker after eviction. It cannot start a fresh clock. When acceptance creates a seat, the room checks for existing clock evidence in the same creation transaction. If the room reports a clean clock for that round, approval needs no extra call. Otherwise, including when both seats already exist, the room verifies the pending session transition before cleanup. It clears pre-approval clocks, their markers and expired pending claims for the same pair in one transaction. A live pending claim delays approval until it settles or expires. Completed results stay intact. If a legacy seat is missing, its owner can recover it through `/matches/ensure`. A retry after approval cannot clear a later clock.

The revision row stores `move_log` and `turn_fen`. The room stores each location as a row and column using `A` through `K` for 0 through 10. A hyphen separates inputs within a turn, a pipe ends a turn and `z` records an undo. The [storage codec](workers/api/src/matchRoundStorage.ts) also reads uncompressed positions. Turns start with White and alternate. The two player histories are projections for snapshots, archives and existing consumers. A room keeps one verified game in memory, keyed by round, authority epoch and revision. It discards a speculative game on rejection or rollback. After eviction the room checks the projections against the log and rebuilds undo history from the start of the current turn, skipping moves canceled by takebacks. Timer starts and claims use the same verified position, including when an undo takes the board back before a player's join.

Both columns are null until the first accepted move on this version. For existing games, the room derives the variant from the board and requires both stored positions to occur in a legal replay, including the final position. This preserves older variant labels and positions copied when joining. During import the engine periodically restarts at a turn boundary to bound the history copied on undo. Only the current turn’s undo state enters the live cache. If an older record differs from the turn checkpoint after eviction, the room verifies the full replay against both the log and the checkpoint. An inconsistent position or an incomplete pair cannot accept new actions. Reads and rejected moves leave the original records intact. See [gameplay verification](../scripts/deploy-cloudflare.md#gameplay-and-delivery-verification) for compatibility and rollback.

When a finished journal lacks a readable checkpoint, a participant can request `?checkResult=1` on the match snapshot route. The room checks the current source revision, result and timer claim for a paired, active round. The API returns `unsealed: true` only if the room and the existing D1 invite read agree on the latest approved round and its players. The browser checks that the confirmation matches the same players, revision and positions, then verifies the round is still in progress. A v2 confirmation can match a v3 board. If both include an action log the logs must agree. Ordinary reads and socket snapshots omit this field.

### Match completion

The invite room records a verified scoring win, surrender, or terminal timer in `match_completions_canonical`. The result, match revision, writer outcome, and alarm commit together. The receipt keeps the winning and losing login IDs, completion time, and pending work for each destination. It also prevents later writes from changing the result. An exact move or surrender replay can still return success. A joining player inherits the starting board and variant with a fresh clock, status and personal move list. A surrender recorded before the join belongs only to the player who surrendered.

A command replay, a legacy rating or wager request, or a fresh sync of the latest approved game can recover a missing result. At a rematch boundary the room records any need for earlier results in `match_completion_recovery_canonical` and schedules its alarm in the same transaction. The alarm follows the invite's approved rounds, skipping unused numbers. It checks up to eight earlier pairs per pass and saves its position. A receipt, a missing local revision, a participant change, or an unconfirmed result stops that search. Imports without local revisions retain their explicit settlement and retry paths.

Each alarm can also deliver up to eight due matches. Delivery checks active storage authority, published routes, invite participants, and the recorded revision before resolving the pair again. A normal timer claim keeps its existing event delivery in `match_state_effects_canonical`. For an imported event match without a local revision, an explicit retry of a valid timer claim can restore missing event delivery without scheduling ratings or wagers.

A timer claim on a retained, unregistered rematch can trigger recovery of earlier approved rounds. The room flags the unregistered result for review. Earlier rounds must independently qualify for settlement, and unfinished rounds remain playable.

Ratings wait for history recovery and run in round order among the known results for each invite. The room rechecks rematch priority after reading profiles and serializes the final D1 write with match mutations. If an earlier result arrived during those reads, the rematch waits for it. Already applied ratings keep their original records. Completing or flagging one rating makes the next eligible rating runnable in the same transaction. Wagers and event progression can finish while ratings wait.

For every round with a local revision, only the room can initiate a rating or payout. If a room running an earlier version echoes a settlement request without processing it, the Worker returns a retryable error so the Queue retains the task. Queued tasks can finish cleanup for previously applied transfers.

The Queue can also finish a previously claimed proposal refund for a retained round absent from the invite's rematch list. It checks the original operation, participants and reservations. The room returns the match records and receipt status together without starting settlement for the missing round. The Queue releases holds only if that snapshot confirms a terminal result without a receipt or dispute. If the room read fails, the Queue retries with the same checks. Replaying a refund cannot initiate a payout.

`POST /ratings/read` authenticates the player or a linked login. It returns `pending` until D1 has committed the exact invite, round and pair. After that it returns each available player's current rating, game count, mana, win flag and `profileRevision` in the requested order. Reading this result never initiates settlement.

`POST /leaderboards/read` and `POST /profiles/lookup` include the same revision on each returned profile when the request sets `includeProfileRevision` to `true`. Login and profile ID lookups use the final canonical profile after any merge. The endpoints read the revision and stats from the same row. Compare revisions only within a single canonical profile ID.

Wager requests return a retryable `503 wager-settlement-pending` until a result is available. A confirmed D1 payout can be replayed as `already-resolved` while the alarm finishes another destination, provided no reservations for that round still need cleanup.

For a retained round missing from the rematch list, an explicit replay can release holds omitted from a completed settlement. The Worker checks the terminal result, participants, settlement operation and reservations before cleanup. Repeating the replay leaves other rounds’ holds intact and cannot initiate a payout.

The room accepts the same two rating participants in either order and preserves their stored order when resuming an expired lease. If the stored identity conflicts with the match, the room records `rating-identity-conflict` in `review_json.ratings`, leaves the original rating record intact, and releases the next eligible rating. A busy lease with matching participants remains retryable.

If admission fails before delivery begins, the room checks pending deadlines locally and rearms its alarm without delaying an earlier alarm.

Live claims, recovery, and newly attached evidence on a player or event retry use the same turn, participant and deadline checks. An opponent's earlier clock is compatible with an elapsed claimant timer, but cannot establish a timeout by itself. A migrated idle opponent can retain a start marker for the same turn if the committed claim matches the claimant's elapsed local timer. A newer marker still blocks recovery.

The untimed compatibility path applies only when neither player has timing evidence. Before an event replaces the only running clock in an imported player record with a finished marker, the room saves the clock locally. Recovery can use the claimant's local start marker to verify a later turn when an older Worker already replaced the running clock. Only an expired pending claim from an earlier turn of the same invite and player pair can be superseded. A retry that supplies only a finished marker retains the same-turn deadline. That deadline must have elapsed by the claim time and by any previously recorded completion time. An invalid retry leaves the original records unchanged.

The room checks verified scores, surrenders and timer claims for agreement. Conflicting results remain readable for game sync, with ratings, payouts and event delivery disabled. When the player records disagree on the winner, the review receipt has null winner and loser IDs. A conflict with separate timer evidence preserves the pair's reported result. Check `review_json.result` before treating any recorded winner as verified. A timer retry that commits a quarantine records that outcome even though the caller receives a conflict.

Pending timer effects on imported matches require a valid pair before dispatch. An exact retry of a committed event operation acknowledges its stored payload without applying it again or reinterpreting later game state.

For a disputed match without an archive, profile projection logs `historical_match_archive_descriptor_review` and removes that match from automatic retries. Requeue its archive descriptor after manual resolution. Existing archives remain intact and genuinely missing pairs still retry.

Look for `match_completion_retry` with the invite, match, attempt, and failed step. Retries back off from one second to one minute. Investigate repeated read failures against the invite, routes, and authority epochs. A history conflict records the affected match in `review_match_id` on the recovery row so verified newer results can proceed.

`match_completion_review` identifies work that cannot succeed by retrying. The room saves the reason for each affected destination in `review_json` and stops scheduling that work. A surrender can settle wagers even when neither position can supply a score for ratings. A conflict with the sealed result stops all remaining deliveries for that match. Inspect the receipt, archived pair, and domain records before any manual correction. Preserve the original operation IDs and reservation history.

### Match reads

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

### Ordered round delivery

An active `GET /release` advertises `X-Mons-Round-Sync: 3`. The browser then requests `mons-game-v3` or `mons-match-sync-v3` and adds `mons-round=3` to the game Accept header for match snapshots and game bootstraps, including inline session and automatch reads. Without that capability the browser uses v2. Both versions share the same move commands, acknowledgements, revision hints and journal.

The [room](workers/api/src/roundSync.ts) reads the log at the source revision of the two seats. A [v3 snapshot](shared/src/round-sync.ts) contains both seats, the decoded action log, the saved FEN for each color and a nullable result. A sealed result names the winner’s color and the reason (`score`, `surrender` or `timer`). The published revision orders snapshots and deltas independently of the source revision. After a consecutive commit the room sends the actor, base revision, global action offset, new inputs and resulting FEN. Changes to timers, seats or results require a full snapshot.

When the completion outbox commits a result review, the room drops the cached ordered result and retries any in-flight refresh for that match. Subsequent reads and socket welcomes use the player records at the same revision, just as they would after the room reloads. A review limited to ratings, wagers or event delivery leaves the verified result intact.

A v3 connection also accepts the existing player snapshots and deltas for incomplete seats and legacy histories without a matching log. The first accepted move can import such a history. The switch to ordered delivery starts with a snapshot. Both representations use the same published revision. At a fixed revision the browser can add the log or a missing seat and keeps accepted player records intact. The browser derives per-player histories for command proofs, saved moves and compatibility with older rounds.

## Live delivery and appearance

Paired games use one `mons-game-v3` or `mons-game-v2` WebSocket at `/invites/:inviteId/matches/:matchId/live`. The room sends one initial snapshot per channel (`metadata`, `matches`, `wagers`, `reaction`) and wraps subsequent channel updates in `{ channel, message }`. All four share one heartbeat and session. Each keeps its own payload rules and delivery limits. Matches and appearances follow the selected match. Reactions span the invite.

Authenticated players submit `{ type: "move", id, command }` after all four snapshots arrive. Only the sender receives the corresponding `move-result` with that ID. On disconnect, timeout or temporary unavailability, the browser can send the exact command to `POST /matches/move`. Both routes check the player's current permission, rate limit and move authority before the room commits the action. Spectators cannot submit moves.

The command identifies the confirmed action count for one player and includes digests of their history and board position. Each pending action carries its input and resulting position. The room checks the history prefix and the position at the point where committed actions end. This distinguishes a takeback from a duplicate even when both lead to the same position. An exact retry of a move committed before a timer claim succeeds without another write. The claim still blocks any new suffix.

The published match revision covers both players. For v2 viewers the room sends a player delta only if the append fits in fewer bytes than a full snapshot. A heartbeat includes the latest revision so the browser can discover a lost final update. A gap triggers an HTTP snapshot request. Older responses cannot replace a newer board. See the [upgrade and rollback procedure](../scripts/deploy-cloudflare.md#multiplayer-protocol-upgrades).

For a consecutive move, the room can combine the committed player record with the cached opponent record. It checks the canonical source revision, epoch, invite metadata and player identities before publishing. Missing or inconsistent cached state triggers a canonical read of both records.

Overlapping connections to the same match can share a refresh while wager reads continue independently. Before accepting a socket, the room checks that the match snapshot is less than one second old and the wager read started less than five seconds ago. A metadata refresh does not extend the life of a wager snapshot. The room also checks that the snapshots agree on the invite revision and that the viewer still has access. A move that finishes during a reconnect restores a missing repair deadline and preserves an earlier one.

Pending games use individual sockets. On pairing, each channel keeps its working connection until its first valid shared snapshot arrives. During this handoff the shared connection handles proactive token renewal. If the handshake fails, each individual channel checks its original renewal deadline and immediately reauthenticates if due. Session expiry still applies on the server. Clients can continue using the individual match endpoint if the shared socket is unavailable.

The Worker, browser and live smoke check require an initial appearance for every player with a match record or a registered proposal for that rematch. The browser holds an early reaction snapshot until the first metadata and match snapshots confirm who must appear. An incomplete snapshot triggers fallback. A proposal with only the proposer's record can still open normally.

Game bootstrap checks access before contacting the room. When invite metadata needs refreshing, one request per room can prefetch the guarded invite in its RPC admission batch. Other callers proceed through their own admissions and can start the normal read if they arrive first. Only the original request can use the prefetched rows. When a migration ID needs additional validation, the room skips the prefetch and reads the guarded invite after admission.

The room repeats the guarded read if admission saw a transition, the metadata was refreshed or invalidated, or the prefetch expired. It checks the five-second expiry both before and after validating the source revision and pending transitions on the primary. If the selected match is missing, the room can return current metadata in the same reply so the Worker can recheck access and select again.

If a match read loses the response to its admission batch or deferred insert, the room checks the original operation ID and application controls on the primary. It can resume an exact running admission or retry a confirmed missing insert under the same ID, with at most three insert attempts in total. Recovery discards any prefetch. The room can serve a fresh cached match and performs a guarded invite read only when metadata needs refreshing. Unconfirmed or conflicting admissions prevent room work and retain their evidence.

Gameplay migration `0043_room_admission_receipts.sql` must precede the Worker update. A recovered room read records its operation ID atomically with child cleanup while the parent is still running. The final retry check also records a confirmed absence. Both inserts check this receipt so late delivery cannot reopen the child. Each cleanup examines at most 32 receipts, starting at the current operation's random UUID and wrapping to the first key as needed. It removes only receipts whose parents have stopped running. A retry that observes a changed migration ID must revalidate the application controls before inserting. Keep the table on rollback.

The [game-session write planner](workers/api/src/gameSessionCodec.ts) groups changes by record and chooses the commit path once per batch. Direct D1 writes can span invites. Changes to an invite or a new player record require a recoverable transition for one invite. On a revision conflict the writer reuses the plan and timestamp, rereads current records, and recalculates the mutations and affected logins.

Game sessions stage new player records in the room before D1 commits. Creation invalidates cached and in-flight invite reads immediately, so the room checks the pending transition before publishing another match snapshot. The final D1 batch publishes the new snapshot routes, appearance registrations and invite changes together. Recovery uses the same batch. A player can have a committed record before accepting a rematch.

Invite metadata uses `/invites/:inviteId/metadata` and its `mons-invite-metadata-v1` socket. Wager snapshots use `/invites/:inviteId/wagers` and `mons-invite-wagers-v1`. Individual match updates use `mons-match-sync-v3` or `mons-match-sync-v2`. These channels have separate revisions, admission checks, and broadcasts in the same Durable Object.

Paired invites allow spectators. Pending open invites require authentication; pending private invites require canonical host ownership. Metadata never exposes passwords, another login's operation ID, or private wager bookkeeping. The browser discards stale revisions and recovers through bounded HTTP reads when sockets are unavailable.

Reaction and presentation sockets use `mons-reactions-v2` with an explicit match ID. Existing v2 hibernating attachments remain valid; retired v1 reaction sockets close on their next room wake without changing stored reactions. Metadata, wager, and match sockets retain their separate protocols. Registered actor existence and canonical Durable Object state are required for appearance reads. Appearance updates preserve operation-ID replay and expected revisions; immutable historical appearances do not change when live cosmetics change.

Match mutations notify subscribers immediately; the server checks for missed match notifications every five seconds. HTTP cache freshness and browser fallback retain their one-second interval. The shared alarm handles session expiry and socket refreshes before delivering pending durable effects. Timer claims return after their durable commit and notification scheduling; downstream delivery runs through the alarm. Preserve its namespace, records, revisions, and per-channel ownership. `smoke:invite-lifecycle`, `smoke:reactions`, and `smoke:invite-metadata` verify the corresponding canonical behavior. Lifecycle checks own their temporary sessions and games and clean them up.

### Multiplayer admission benchmark

Run the local benchmark from the repository root with the API runtime fixtures. It uses isolated Cloudflare Workers, Durable Objects and D1 databases. It does not contact production.

```sh
VITE_BENCHMARK_ADMISSION=1 npm run test:api:runtime -- admissionBenchmark.test.ts --reporter verbose
```

The default benchmark uses v3. Run the same command separately with `VITE_BENCHMARK_ADMISSION=v2` to measure the older protocol with independent rate limits. Each run measures warm HTTP bootstrap through JSON decoding, then WebSocket upgrades with 16 and 128 spectators already connected. Each case uses five warm-up batches and 50 measured batches. Guests connect individually and spectators connect four at a time. Timing stops at the upgrade response. Every socket must then receive all four welcome snapshots. A separate guest connection counts socket lookups and attachment reads without instrumenting the timed requests.

For a before-and-after comparison, run the same benchmark file on both revisions, alternate the order on an otherwise idle machine, and compare median p50 and p95 across runs. The [browser delivery benchmark](../scripts/deploy-cloudflare.md#browser-delivery-benchmark) measures moves after admission.

## Events, wagers, and withdrawals

Event control supports `d1` and `frozen`. The event-progress Workflow owns scheduled starts and retriable synchronization; existing instances retain their IDs, payloads, and versioned code during compatible releases. Event mutation intents and both receipt stages preserve exact replay and cross-database consistency. Never bulk-delete admissions or detach pending intents.

After a confirmed match end, the room schedules event progression independently of ratings. The browser refreshes the event read. `GET /events/:eventId/socket` uses `mons-event-updates-v1` and a separate `EventUpdates` Durable Object to announce committed event revisions to authenticated viewers. Notifications carry the event ID, database epoch, and revision. `/events/snapshot` remains authoritative. The client shares one socket per viewed event, refreshes from the primary on newer hints, and retains two-second polling for recovery. Notification failures do not undo committed event transitions.

`GET /events/prizes` always returns a page of up to 100 assignments within the response-size budget. Every page includes `nextCursor`, which is an opaque continuation token or `null`; send the token as `?cursor=…`. Pages retain one canonical profile, database epoch, and revision; a changed snapshot returns HTTP 409. The browser assembles a complete `ProfileEventPrizesSnapshot` from the wire `ProfileEventPrizesPageResponse` pages before updating inventory, carries D1 bookmarks between pages, and can restart once within the 30-second deadline.

Scheduled-event recovery discovers up to 800 urgent candidates and reads a 100-event background page using `EVENT_DB.event_scheduled_recovery_cursor`. Indexed reminder-window reads and bounded prize-catalogue lookups put announcements due within ten minutes ahead of ordinary or overdue starts. Missing announcement schedules take priority over matching checkpointed outboxes, so repeated sweeps make progress through deferred reminders. Urgent recovery runs independently of cursor and background reads; a failed recovery query preserves the cursor while available work still runs.

Execution reserves 10 call-budget units per start plus 40 per eligible announcement, including retry headroom. Urgent work has 4,500 units and background work has a separate 1,000, so announcement fan-out is bounded and urgent traffic cannot starve the background cursor. Only an affordable ordered prefix runs; the cursor stops before deferred records and wraps only after the final page is fully traversed. Individual attempted failures retain their existing retry behavior. Canonical records, outboxes, Workflow identities, and admission guards remain intact. Checkpoint revision comparisons protect overlapping sweeps; do not reset the cursor to replay announcements.

Scheduled-event recovery, persisted progress outboxes, and rating recovery run independently with reserved concurrency of ten, five, and five records respectively. Each sweep serializes work targeting the same Workflow ID and retains its write admission until every recovery task settles.

For each selected urgent or background page, the sweep checks scheduled starts, prize announcements, and Sunday reminders in one indexed D1 read. It skips matching outboxes only while their next reconciliation is still in the future. Other jobs use the existing guarded batch to insert a missing outbox and read the stored row for dispatch. If the page lookup fails, the sweep uses the guarded path for that page and preserves the cursor for replay.

Rediscovery preserves the original JSON, queue times, and reconciliation deadline, including older three-hour reminders. Event creation and updates still commit their announcement markers atomically with the event. New Workflow instances are inspected directly from the creation result. Duplicate creation results use the existing lookup fallback.

### Transition recovery quarantine

Scheduled recovery reads the oldest 100 eligible event intents and 10 eligible game-session intents per sweep. If decoding fails, the sweep logs `event_transition_recovery_invalid_intent` or `game_session_transition_recovery_invalid_intent`, processes the other entries on the page, and reports the failure. Subsequent sweeps exclude quarantined rows before applying the page limit. Failures while applying a decoded intent still retry normally.

`EVENT_DB.event_transition_quarantine_canonical` and `PROFILE_GAMES_DB.game_session_transition_quarantine_canonical` record the transition ID, decoder revision, reason and detection time. Each write requires a valid admission and the exact pending payload observed by the sweep. The intent stays pending with its original event fence or game-session reservations. Direct reads and operator checks still see it.

Recovery checks the stored transition and invite or event identifiers against the decoded payload. Event reads also check the expected revision. A direct event retry reads the identifiers, revision and original payload bytes in one query so it can compare the plan even if recovery commits immediately afterward. Sweeps read JSON as text and fetch the original bytes from the primary only when the text contains a replacement character. This distinguishes valid text from malformed UTF-8. The quarantine guard compares the original bytes so distinct malformed keys cannot collide. If a transition ID is invalid or padded with whitespace, the log identifies the entry by its zero-based `itemIndex` within that sweep.

If another worker completes a game-session transition before the byte read, the caller accepts the matching completed record without repeating the write. Committing an event deletes its intent. The event sweep counts a listed intent as processed when the primary confirms its key is gone. A changed owner, changed payload or failed read still reports an error and leaves the work eligible for retry.

Investigate using the transition ID and repair the decoder forward when appropriate. Bump the affected `decoderRevision` in [recoveryQuarantine.ts](workers/api/src/recoveryQuarantine.ts) to recheck retained payloads after a decoder fix. A changed payload or a transition leaving pending status automatically clears its marker. Never rewrite an intent, release its reservations or remove a marker to force retries.

### Progress outbox recovery

Progress-outbox recovery uses `event_progress_outboxes_canonical.next_reconcile_at_ms`, independently of the stored outbox JSON and Workflow parameters. A confirmed waiting Workflow more than ten minutes before execution is checked again at the earlier of one hour later or ten minutes before execution. Other nonterminal states, unconfirmed or recreated instances, and provider failures remain eligible at the next five-minute Cron boundary. Initial producer dispatch remains immediate after durable persistence.

Scheduled starts, announcements, and persisted-outbox recovery share this eligibility check. Checkpoints compare the exact observed payload and permit a concurrent urgent result to shorten a later check. Completion only removes the observed outbox; a checkpoint cannot recreate an acknowledged row. Changed outbox writes reset eligibility, including writes from older Worker versions, while identical upserts preserve it. Admission and snapshot guards remain enforced. Do not manually postpone checkpoints to hide failed work.

Malformed progress-outbox quarantine archives and removes only the exact observed ID and stored JSON in one admitted D1 batch. A concurrent replacement remains pending and leaves any existing archive untouched. Archive fields and event associations retain their existing format. Non-text outbox IDs remain untouched without blocking healthy recovery; other unsupported malformed storage still fails closed.

`PROFILE_DB.invite_wager_states_canonical` owns proposals, agreements, settlement state, and resolution markers. Reserved balances, consumed operation tombstones, pending settlements, and replay records are current application data. Current wager incidents use `manage:wager-reservations` and canonical-profile maintenance. Reconcile uncertain effects before settling an expired admission.

Fresh proposals, acceptances and first payouts require a registered round, even when both match records still exist. An exact replay can finish cleanup for a previously committed transfer. The room orders fresh stakes against match endings. It rechecks the game before publishing. Each proposal, acceptance, cancellation or decline commits its wager record and both players' affected holds in one guarded D1 batch. Publication verifies profile ownership, inventory revisions and existing holds across linked logins. A conflict starts a fresh calculation. A match that finishes first rejects the stake without a new hold.

A replayed offer requires a matching funded reservation. A settlement claim alone leaves both stakes outstanding. The Worker reads the transfer receipt alongside the wager and holds. A matching receipt permits replay after release. Older Workers could transfer materials before releasing both holds, so cleanup still protects each active stake. If releasing an abandoned hold or applying a pending adjustment would leave too little frozen, the Worker skips that change, blocks the round and returns `manual-review-required` on replay.

If both players' profiles merge after an explicit acceptance, an exact retry returns the recorded acceptance without creating another hold. Players sharing a profile cannot place a new wager or accept a new offer.

Legacy holds can predate a published proposal or survive a cancellation. A cancellation or decline receipt can release a stranded offer after a later agreement, preserving the reservations backing the agreement and other rounds. Recovery checks both players' send and accept IDs, including when the wager row is missing or only a marker and cancellation receipt remain. Closing an empty round marks both send IDs consumed. Accepting without a counteroffer marks the accepting player's unused send ID consumed in the same batch. These writes advance the affected balance revisions so an older Worker cannot reserve materials after closure. Replaying closure leaves the revisions unchanged.

Proposal settlement and legacy payout cleanup release both players' remaining holds in the same batch that completes the wager. If a proposal, adjustment, payout or cleanup detects a shortfall in a frozen balance, the Worker preserves the holds and blocks the round for manual review with `legacy-settlement-incomplete`. A later rematch can increase the frozen balance, so a higher balance alone cannot establish that the original reservation was funded. A payout checks the pending wager revision at commit. A late deficit report cannot override a committed transfer.

Before the first payout the Worker verifies the pending settlement fingerprint and checks both players' login owners against the recipients after following profile merges. Each player's stake must cover the agreed material and amount after adjustments. One guarded D1 batch transfers the materials, records the receipt and releases both players' holds. A concurrent balance or ownership change forces a fresh calculation. The wager can still show `settling` until the final acknowledgement. Replays finish any interrupted cleanup from older Workers without paying again. Queued transfers also check the canonical result. If writes are disabled, the queue defers outstanding repairs.

The room stops retrying a payout and records the reason in `review_json.wagers` when the wager needs manual review. Preserve holds until the original reservation and transfer evidence has been reconciled.

- `wager-settlement-uncertain` indicates a resolution marker alongside a live proposal or agreement.
- `wager-settlement-conflict` indicates a pending settlement that conflicts with the verified result or operation ID.
- `wager-reservation-lineage-invalid` indicates a mismatch between a wager and its reservation records. Before a transfer or cleanup, the Worker checks that each reservation belongs to the player and round that created it. This includes proposal replays, accepted agreements and interrupted settlements. If acceptance already offset a counteroffer, cleanup must account for that counteroffer before releasing anything. Missing or unrelated reservation IDs leave the disputed holds intact.

The live board and match history show a payout only after the wager snapshot confirms it. The browser can preview a proposal or acceptance while its request is pending. Only the invite room determines the winner and initiates settlement for current clients.

The browser tracks settlement by invite and match ID, including games that already ended when opened. A surrender, final move, and timer claim can overlap on the same round. The first confirmed ending lets the browser check settlement immediately. A verified rejection cancels only its own request. If no ending is confirmed, the browser waits for the remaining writes before checking an uncertain result. Other rounds can refresh independently.

If a player goes home before settlement, the browser checks `GET /invites/:inviteId/wagers` once per unresolved invite on each attempt. The match result can arrive before another tab's wager update, so the browser also checks rounds whose last snapshot showed no wager or only an opponent's offer. If the round affected the player, it reads inventory and holds together. A partial acceptance can reduce a hold before payout, and another game can keep the same amount frozen afterward. Retries use bounded backoff. Once the wager snapshot confirms settlement, only the balance read needs to succeed.

The browser keeps one inventory per signed-in profile. Match events invalidate the inventory. The active poll and the home screen share the same read, revision checks and publication path. If a rematch profile refresh changes the inventory while holds are active, the browser keeps the last paired balance on screen and requires a fresh balance read before wagering. A pending balance check survives navigation even when the last known holds are zero. Account changes discard old requests.

A client can append `?inventory=1` to the send, accept and cancel proposal routes. After a successful write or replay, the Worker reads the acting player’s current inventory and linked holds together and includes the result as `balance`. The read runs after the write completes and can include subsequent changes. If the read fails, the command still succeeds with `balance: null`. Older requests, declines and refusals keep their original response shapes.

The browser sends `maxCount` with `POST /wagers/proposals/accept` and keeps that limit across retries. Both players stake the smallest of the offer, the displayed limit and the accepter’s available amount after replacing any counteroffer. Older clients may omit `maxCount`. Deploy the API before the frontend because older Workers reject the extra field. The browser never retries without the limit.

The browser requests `POST /wagers/frozen/read?inventory=1` to read inventory and linked holds together. When an older Worker requires a separate profile read, the browser compares the holds and revision before and after it and retries if they changed. Live games and home share the wager endpoint's `Retry-After` deadline per login across invites, app resumes and Island opens. While a round awaits confirmation, home retries balance reads separately for observed holds, even when the wager update after an acceptance is rate limited. Balance retries stop when the holds clear or the retry budget runs out. The wager check keeps its original deadline. A spectator who navigated during mining reads a fresh profile after the write finishes.

Home displays retained holds against the inventory total read with them, plus confirmed mining drops. A separate profile or mining response can already include a payout, so the browser waits for the next joint balance read before displaying that payout. While holds or verification remain, opening Island or resuming the app can restart a failed check even after automatic retries stop. A successful read with no pending work or holds removes the listeners. Ongoing games require no background polling at home.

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
