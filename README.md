# mons.link

mons.link is a browser game backed by Cloudflare sessions, D1, SQLite Durable Objects, and two Cloudflare Workers.

## Project map

| Path                 | Responsibility                                                    | Runtime                  |
| -------------------- | ----------------------------------------------------------------- | ------------------------ |
| `src/`               | React UI, game orchestration, sessions, assets, and API clients   | Vite / browser           |
| `test/`              | Client behavior and contract tests                                | Node                     |
| `cloud/runtime/`     | `@mons/runtime` portable backend logic                            | Worker and Node          |
| `cloud/shared/`      | `@mons/shared` browser-safe rules and API contracts               | Browser, Worker and Node |
| `cloud/workers/api/` | API Worker, Durable Objects, D1 schemas, Queues, and Workflows    | Cloudflare               |
| `cloud/tests/`       | Portable runtime behavior tests                                   | Node                     |
| `cloud/admin/`       | Explicit canonical D1 reads and signed operator commands          | Node                     |
| `scripts/`           | Validation, candidate releases, smokes, and maintenance operators | Node                     |

## Runtime architecture

The frontend Worker serves `mons.link`; the API Worker serves `api.mons.link`. Persistent sessions live in `AUTH_STATE_DB`, with five-minute Worker-issued access tokens. `PROFILE_DB.profile_login_owners_canonical` maps login IDs to canonical profiles. Startup requests `bootstrapIdentity=1` with session creation or refresh to read the verified profile alongside the token, before loading the main application. `GET /auth/identity` provides the same read-only profile lookup. `POST /auth/profile/sync` provides explicit canonical profile repair and restoration. Startup uses the verified identity route; unavailable inline enrichment falls back to a read-only identity request.

The per-invite `InviteReactions` Durable Object owns active matches, timer claims, reactions, and live appearance. Match routes and archived records remain in gameplay D1. A missing route returns `match: null`. An existing route with unavailable canonical state returns a retryable error.

The browser plays a move immediately, saves it in the tab and sends it over the authenticated game socket. HTTP retries use the same command. The [invite room](cloud/workers/api/src/matchRound.ts) owns one ordered action log per round. It checks the confirmed prefix, applies each new action with `mons-rules` and compares the resulting position with every supplied checkpoint for those actions. Play requires both seats, and a rematch requires both players’ approval. If a player record is temporarily missing, the browser holds the queued moves until it can verify the pair. A wrong seat, illegal move, invalid undo or incorrect position rejects the whole batch. The browser archives the rejected branch locally, retains both players’ confirmed histories, and restores the board. A rejection cancels an End Match request that depended on the rejected move. The control stays disabled until the conflict clears.

The browser and room use [ordered rounds](cloud/README.md#ordered-round-delivery) when the API advertises support. A snapshot carries the action log, both saved positions and a result. Each move advances one cursor shared by both players and spectators. Takebacks advance the cursor too. The [browser verifier](src/game/orderedReplay.ts) checks the turn boundaries, checkpoints and winner before accepting the board. [Live round recovery](src/connection/liveRoundSync.ts) holds input as soon as a heartbeat or a later update reveals a missing revision. While the browser catches up, it can show verified moves from a slower HTTP response. It keeps input blocked until it reaches the announced revision and verifies both saved positions, even across a reconnect. The [gameplay checks](scripts/deploy-cloudflare.md#gameplay-and-delivery-verification) exercise both protocols.

The browser sends live updates, reconnects, restored journals and background reads through [round recovery](src/connection/moveRecovery.ts). The [round reconciler](src/connection/roundReconciliation.ts) checks both players, histories and revisions. A partial snapshot can raise the observed revision without confirming either player’s moves. A full HTTP or socket update at the same revision can supply a missing seat or correct a snapshot that failed verification. A snapshot waiting on local storage also remains open to correction until the journal and board accept it. A delayed update that fills a missing seat can still establish a surrender or timer claim while the browser waits for a newer revision. Repeated partial copies of a verified ending leave it visible at its original revision. Once the result covers all outstanding evidence, an End Match request waiting on that check can resume.

When a required player record stays missing for four consecutive live board checks, the [match channel](src/connection/matchSyncChannel.ts) waits 5, 10, 20 and then 30 seconds between checks. A newer revision or the missing record restores fast recovery. Longer server cooldowns still apply.

The [delivery state machine](src/connection/moveMachine.ts) uses the [move reducer](src/connection/moveState.ts) to keep the acknowledged position, pending actions and projected position together. A takeback advances the action history even when the position repeats. Checking [input eligibility](src/connection/moveDeliveryState.ts) is read-only. Starting an action lets the browser [reconcile newly available tab storage](src/connection/moveStorage.ts). After a missing invite or failed background recovery requires readmission, only activation of the matching writable session can release delivery. Wakes, retry timers and storage reads cannot do so.

Each live round [reuses its last inspection](src/connection/matchCompletion.ts) across admission, reconciliation and board setup, including retries of a disputed pair. Each update must preserve the confirmed prefix and the revision must never go backwards. Only an ongoing, verified game can supply a starting position for later moves. If a correction changes the variant, both saved positions and the confirmed moves must agree with the replay. The browser installs the corrected game and its history, archives incompatible queued moves, and uses the replayed variant for the next command.

The board takes ownership of the complete game, including undo history, only when it needs to install a position. A spectator reconnecting to the same round can keep the existing board. The verifier keeps an independent position so queued moves cannot change the server baseline. It replays only new moves when the histories extend the same round with the same seats and variant. Divergent histories, ambiguous variants and takebacks that need earlier positions trigger a full replay.

The [game session](src/game/gameSessionState.ts) tracks connection, rematch and [round result](src/game/roundResult.ts) separately from the selected board view. A provisional result records the winner, reason and pending wager animation together. Verification hides the result until play resumes or the ending is confirmed. A matching correction can keep an unplayed animation. A timer win received while viewing an archive is displayed on return to the live board.

Timer starts and claims follow the submitting session across reconnects to the same round. The browser checks the server deadline again when the tab wakes. While a surrender or timer win awaits the final moves, the browser blocks moves and wager changes and keeps both stakes visible. If repeated snapshots fail to resolve the result, automatic retries slow to one every 30 seconds and **Retry Loading Result** becomes available.

Each full game route change creates a fresh browser controller and SVG renderer. The renderer owns its layers, animations, timers and input listeners. A matching invite can resume the waiting animation from its last frame and deadline. Reconnecting to the current game preserves the controller and selected move. Opening an event overlay keeps the controller. Clicking the Event button also dismisses move history and clears its selection.

Each session owns a [board view](src/game/boardView.ts) that selects the live round, a pending rematch screen, or an archived round. Move history can follow the latest position or stay on a numbered move in the selected round. The live game continues to advance in the background. Reconnecting to the same round reloads the selected move if its position changed. If a takeback removes that move or makes it the last one, the board resumes following play. Closing history in an archive returns to that round’s final position.

While viewing an earlier move, the board blocks play and wager changes and hides the final result. The live clock continues to run. An archived round shows its own players, score and wagers even when opened in a fresh tab during a pending rematch. Once the final score is available, the round keeps that score in the series when you switch archives. Returning to live play restores the current players and clock.

The series navigator reads scores through `GET /matches/scores?inviteId=…&indices=0,1,2`. Each request covers up to 16 rounds of one invite in a single archive query. Index zero is the original game. The browser runs at most two batches at once and retries missing scores after the three-second cache cooldown, up to eight times per series update. Full histories load on selection.

The Worker saves both scores and, when verified, the host color with each new or replaced archive. If replay cannot determine a score, the Worker records that outcome and omits the round from score batches. The same query returns full histories to the Worker only for missing, outdated or invalid summaries. Those rounds are replayed without writing to D1. Bump `SCORE_VERSION` in [historicalMatchesD1.ts](cloud/workers/api/src/historicalMatchesD1.ts) when replay changes how scores or host colors are derived.

The [round cache](src/game/rematchHistory.ts) orders overlapping reads by when the browser sent them. A history request waits for a later score batch covering that round. A mismatch in points or player colors triggers a fresh read. A selection makes at most three requests, including retries for a miss and a conflicting score. Local history can stand in while a rematch is pending. When the archive arrives, the board keeps the selected move and orientation or shows the final position if the move no longer exists.

For legacy rounds and archives the browser and Worker [recover turn order from the two player records](cloud/shared/src/match-replay.ts), including takebacks. Legacy live recovery requires a saved position matching the final replay. If replay reaches a scoring win with moves left over, it accepts the result only when all remaining moves belong to the loser and the winner’s saved position matches the replay. Those extra moves stay in the original record. The Worker also checks that both saved positions occurred during replay before archiving a transition.

Live play, recovery, archives and settlement share [outcome checks](cloud/shared/src/match-protocol.ts). When a win is disputed, the browser hides the provisional result. Play can resume once a newer verified position includes all acknowledged moves. If the turn is unchanged, the timer keeps its elapsed cooldown and observed deadline. A timer win or surrender, even in a partial response, holds play until an ending verifies. A newer active copy cannot release the hold or prevent a corrected result at that revision. If a reconnect drops confirmed moves from a finished round, the browser keeps the verified result visible while requesting a fresh snapshot.

### Browser clients

[createConnection](src/connection/connectionClients.ts) builds one set of clients per browser app. [Connection](src/connection/connectionRuntime.ts) coordinates admission, reconnects, login changes and teardown. Call the feature clients directly for authentication, profiles, events, navigation, invites, automatch, matches, wagers and mining. The [browser entry point](src/connection/connection.ts) supplies the [game session](src/game/gameConnectionPort.ts) with the operations it needs. The renderer receives only match identity and the player metadata updater.

Navigation invalidates the old board's callbacks. Pending invite creation and the move, surrender and End Match deliveries can outlive that board. Profile teardown clears account data. Keep those lifetimes separate when adding features.

### Round recovery

[SessionRecovery](src/connection/moveRecovery.ts) connects the live board to the move queue and any saved End Match request. [Round reconciliation](src/connection/roundReconciliation.ts) compares incoming snapshots with the latest revision and both players’ confirmed histories. It tracks optimistic moves separately. A higher revision cannot erase a confirmed action, even when a takeback returns the board to a previous position.

The [delivery controller](src/connection/moveDelivery.ts) translates HTTP and socket errors into [typed failure reasons](src/connection/moveFailure.ts). Each event produces the next state and an ordered list of effects. The controller applies the state first, then runs the effects, such as archiving a rejected queue before saving its replacement. The [snapshot reader](src/connection/moveReader.ts) shares one read across callers and cancels pending verification delays on suspension. [Transition tests](test/moveMachine.test.mjs) exercise retry limits, late replies, readmission and storage conflicts without a network or clock.

If the browser cannot read a required record, it remembers new server evidence and shows Retry. A retry or an unchanged socket snapshot can recheck storage without an HTTP request. If the saved history is ahead, the existing channel fetches a current pair before play resumes. Play can start in memory if storage is unavailable and there is no known work to recover.

The browser releases detached [move journals](src/connection/moveJournals.ts) and rematch deliveries once their work settles. It remembers up to eight recent rounds so a stale bootstrap cannot undo an acknowledged move, takeback or ending. While storage is unreadable, the browser remembers each distinct rejection by players, starting position and rejected move. Once it can check the journal, it drops a matching saved queue and clears those rejection records. A deliberate retry or a replacement guest’s move survives. A move recovered before startup invalidates a prefetched board for that invite.

When a move is queued, the [journal](src/connection/moveJournal.ts) saves both players’ identities, confirmed histories and the latest revision. If writing the separate checkpoint fails, the browser includes it in the journal so a reload can still verify the players and revision. Reconnecting preserves acknowledgements that arrive during the read. If the browser cannot delete a delivered queue, it tries to replace it with the acknowledged position and an empty queue so a reload cannot resend the move. After a definitive rejection the browser archives the rejected actions and saves the confirmed position with an empty queue. A reload keeps play blocked until a verified board includes the confirmed moves. After `match-invalid`, both saved positions must occur in the legal replay. If saving a rejection fails, the browser tries to remove the old queue and retains the decision in memory until it can save again. A server reply that the game has ended keeps recovery active until a verified result arrives.

After navigation, retries and final verification check both seats, even if a single-player read started before the player left. A successful check only applies to the immediate send. An unchanged board at the end of the retry window keeps the normal cooldown. If the journal identifies the opponent, a missing guest or a stale snapshot of a different guest holds the queued moves. Before the first pairing, the browser can retry the opening move unless verification or End Match is pending.

A newer invite revision naming a different guest clears the old pairing’s displayed wagers and series state and triggers a fresh board read. Transient failures during that read get up to three retries after 1, 2 and 4 seconds. The browser waits for connectivity, tab visibility and any longer server cooldown. A queued surrender keeps the latest invite revision seen for its players. Readmission retries conflicting older snapshots. A newer guest cancels queued surrenders and End Match requests immediately, including requests waiting for a token. A verified replacement pair at or above the saved match revision archives the old branch and cancels dependent actions. For a finished journal without a saved opponent, recovery requires a current room response confirming there is no recorded result or active claim and a legal replay of both positions.

A matching result keeps the pending wager animation, even when the two player records arrive separately. A corrected result replaces the provisional position and archives undelivered moves locally. When a result overrides a queued move, the tab also keeps the verified players, revision and histories with the finished journal. This lets a reload request the result again if its first snapshot is stale. If the series ends while Play Again waits for verification, the browser returns to the current board unless the player has selected an archive. The live round refreshes event and navigation data once.

The archive and its score summary follow settlement rules for resignations and timer victories. Replay can advance past stale positions or retain a later saved score when the move history ends early. A saved position must belong to the variant selected by replay. If the variant is ambiguous or replay cannot resolve conflicting winners, the browser and Worker omit the round and preserve the original records.

The archive and its score row use the host color verified by the round's replay, even when the series metadata assigns the host a different color. Play Again keeps that color with the live score while the next round is pending. For legacy rounds with duplicate colors, replay tries both assignments and uses the unique legal one. When replay cannot establish the host's color, the board, result markers and navigator all use the series seats. They keep the same player order while a spectator waits for the live players to load.

Spectators keep the previous board, player identities and avatars on screen until both players’ records arrive. They then follow the approved rematch automatically, even when the same update announces the end of the series. The player who proposed a rematch also returns to live play if they opened an archive before approval.

Selecting or reselecting an archive after approval keeps that archive open while the new round loads. Selecting the loading round once returns you to live play when both records arrive. You can reselect the archive before then to stay there. The player order stays the same whichever request finishes first. Changing seats updates profile links without moving the archived players, and reactions appear beside the sender.

A live round keeps both players’ confirmed histories, the final snapshot, outstanding timer commands and rating refreshes. Reconnecting replaces the socket and subscriptions and discards stale profile reads. A different participant, role or round starts with fresh state. When a new session takes over the same login, outstanding board repairs keep their revision requirements and confirmed moves. Timer commands and profile refreshes belong to the session that started them. The browser reconciles outstanding moves for the current player and match without waiting for another click. If a result is pending, the displayed board stays read-only and can retry until the final moves arrive or the replacement session joins the match.

The browser derives the board controls from the session phase, player role, turn, result and current view. When a spectator becomes a player or an approved rematch loads, move history stays available while play and wager controls wait for both players’ records. A filled invitation no longer offers Join Game. The Timer cooldown uses elapsed time as well as the device clock so a backward clock correction cannot extend the wait, even across remounts and history views. The match timer controller checks the server deadline for claiming victory.

Timer starts, victory claims and rematch proposals capture their match before waiting for authentication or queued moves. Switching matches cancels these commands if they have yet to be sent.

One [delivery service](src/connection/matchCommandDelivery.ts) per connection keeps move journals, [queued surrenders](src/connection/surrenderDelivery.ts) and End Match requests alive across navigation. It scopes moves and surrenders to the login, invite, match and player. An End Match request belongs to the login and invite and records its target round. Only a writable session for the matching player can resume moves that require readmission.

Before applying a snapshot, sending a command or handling a late reply, the browser checks the saved move queue and both players’ histories. If another page in the tab changed them, the browser reconciles the two versions first. An acknowledgement confirms only its own moves. Later moves and takebacks stay queued. A replacement guest’s moves belong to a separate game even if the opening is identical.

If the browser can write to tab storage but cannot read it, it can save a rejection or game-over reply separately under `:outcome`. Recovery applies that reply only to the exact saved queue and checkpoint, then clears it when the journal is updated. A deferred acknowledgement advances the checkpoint while End Match waits for both players’ histories.

A queued resignation rechecks the players, moves and result after authentication. If the game already ended, the browser verifies the result. Once the server confirms a resignation, a failed storage lookup cannot cancel the player’s queued End Match.

### End Match

[RematchEndDelivery](src/connection/rematchEndDelivery.ts) owns one request per login and invite. The browser updates the controls immediately. It keeps the original players, round, invite revision and operation ID in [tab storage](src/connection/rematchEndRecord.ts).

- **Close the series** targets the latest approved round. A proposal from the other player leaves that target unchanged. A newer approval supersedes the old request. If a legacy request lacks the action type, a newer proposal from the same player also supersedes it.
- **Cancel my proposal** sends the exact pending match ID without opening a move journal. If approval wins the race, cancellation expires and the approved game remains playable.

**Waiting.** A restored series close must wait for the move journal, even when the saved request has no resignation checkpoint. If the journal contains a winning move, its acknowledgement releases the close once the client has verified the required history. A finished journal without a result checkpoint requires a verified ending. The browser can confirm both the journal and the close from the same snapshot after navigation. A rejected move cancels its dependent close. Discarding a previously rejected move from storage leaves a fresh request intact.

After navigation or an incomplete snapshot, the browser checks both seats before releasing dependent actions. After three inconclusive background reads, move delivery sleeps until readmission. End Match and Play Again also wait for a pending resignation or another verified ending. The browser never resends an uncertain resignation.

While a resignation is unresolved, the saved request carries `afterSurrender` and a checkpoint with the observed revision and both confirmed histories. Socket updates and HTTP reads both advance this checkpoint. A missing guest identity or an incomplete ending leaves the request pending. An older response cannot override a newer verified position or release a request waiting for a complete result. A replacement session for the same login can still use the board’s verified ending for End Match and Play Again.

When tab storage becomes readable, the browser checks the move journal and End Match together. An empty lookup lets the browser recheck the current board immediately. If the saved checkpoint is ahead of the displayed result, the browser hides that result and holds both end-of-round actions until it verifies both players’ histories at the required revision or later. The same rule applies on reconnect and after a session change under the same login. On wake, a detached journal saves outstanding rejections or finishes and checks both players before sending recovered moves.

If the move journal is empty and only the End Match lookup fails, the browser can queue a close for a verified ending. It waits for the lookup before sending the close or allowing Play Again. When combining repeated requests, it checks the action, round and players and keeps the strongest result evidence and the longer compatible queued history. An unsent repeat uses the saved operation ID. An in-flight or uncertain write keeps its original ID.

If moves are still in flight when the player resigns and requests End Match, the request also saves the player's queued history in `queuedThrough`. This lets a reload distinguish earlier moves from resumed play. Acknowledgements and verified socket echoes advance the confirmed checkpoint before the move journal clears. Once the checkpoint catches up, the browser discards `queuedThrough`. Confirmed play beyond that history cancels the old request and leaves a fresh close intact, even if the socket misses the update. A duplicate opening or a partial result cannot establish resumed play.

**Ready.** A verified ending clears the resignation checkpoint. End Match and Play Again use the [same round checks](src/connection/moveRecovery.ts) on click and immediately before sending. If a newer snapshot omits a confirmed move, both actions wait for a compatible result. An accepted close resumes with its original operation ID. A canceled Play Again requires a fresh click.

Failed reads and incomplete snapshots before either action share three retries after 1, 2 and 4 seconds. An unchanged metadata response keeps that limit in place. A newer invite revision, a verified ending or an explicit wake can resume delivery. An uncertain write retries with the same operation ID and doubles its delay up to 60 seconds. Intervening read failures and wakes preserve that backoff. Longer server cooldowns still apply.

If a save fails, the browser keeps the request in memory. Reload recovery requires a successful save. If cleanup fails after leaving the game, the tab releases the delivery and keeps only the operation ID or cancellation details until it can check the storage key.

Cleanup checks the operation ID. A cancellation can also retire an obsolete request for an earlier proposal or a matching legacy request that lacks the action type. If storage is full, the browser tries to remove the ambiguous record to prevent a reload from turning it into a series close. A valid close for the latest approved round stays intact.

The browser sends the original round ID on every End Match attempt, including after a reload. The server checks the target under the invite lock. If another device wins the race by approving a rematch, the browser clears the obsolete close or cancellation. It keeps checking invite metadata across reconnects until it sees a newer approved round, the end of the series, a change of players or a change in which player the login represents. A proposal alone leaves the approved round unchanged. If the approved round is already on screen, play resumes without reloading the board.

If a saved End Match request settles before the first board loads, the browser discards any older prefetch for that invite. Once loading is underway, the browser applies the delayed result to the matching board and keeps the player identity established by that load. Switching invites or signing in as someone else discards the delayed update.

### Gameplay storage

Timer starts use verified local storage in the invite object. Fresh rooms initialize atomically; existing rooms require verified layout metadata and permanent writer guards. See [canonical timer storage](scripts/deploy-cloudflare.md#canonical-timer-storage) for its invariants and release checks.

Move and surrender APIs authorize the canonical actor and use typed Durable Object mutations. Cumulative moves and takebacks preserve replay, timer fences, and committed downstream effects. Browser journals survive same-match reconnects and reloads. Session transitions coordinate create-only match effects with D1 invite metadata, receipts, and outboxes.

The invite room commits a match completion receipt and schedules its alarm in the same transaction as a confirmed finish. It settles ratings, wagers, and event progression even after both players disconnect. The browser refreshes event and navigation views after the final gameplay write and shows payouts confirmed by wager snapshots. See [match completion](cloud/README.md#match-completion) for delivery and recovery.

When a live rated game ends, the browser checks `POST /ratings/read` up to three times for that round after the player’s identity is verified. The active board also accepts newer ratings from profile and leaderboard reads. If the last check fails or returns `pending`, the board checks both players’ cached ratings and the verified player’s saved rating. A reconnect to the same round preserves the current request, deadline and remaining attempts. Changing games or sessions cancels the refresh. Opening a finished game from history skips it.

[Player ratings](src/utils/playerRatings.ts) keeps one server snapshot per canonical profile. Match results, profile lookups and leaderboard rows use the same comparison. The newer profile revision wins unless games played or mana would decrease. Early surrenders can change the rating without changing either counter. When a response lacks a revision, as during sign-in or an API rollback, request start order breaks ties at equal counters.

The verified player can also see a newer rating saved in another tab. That local value stays out of the shared server cache. Profile verification owns the player’s name and appearance independently of rating updates. The board, matching cards and leaderboard rows can refresh their stats in place. Rank order changes on the next leaderboard read.

Invite metadata, automatch, profile-game discovery and projections, wagers and reservations, events, prize withdrawals, and Telegram delivery use D1. Scheduled sweeps and Queues recover durable work. Historical match pairs, rating-completion records, existing IDs, applied SQL migrations, and serialized receipt formats remain application data and must be preserved.

### Material balances

The Island and wager controls use the same [inventory store](src/services/inventoryStore.ts). A balance pairs the player’s total materials with all holds across linked logins. A wager preview changes only what the player sees. Removing it cannot confirm a balance or clear a pending check.

Sending, accepting or cancelling an offer requires a full balance check. A valid [Worker receipt](cloud/workers/api/src/gameplayRoutes/wagers.ts) can satisfy that check immediately. Otherwise [wager polling](src/connection/wagerInventory.ts) verifies the balance, even after a reconnect, rematch or return home. With an older Worker, the client reads the profile between two matching holds snapshots. Until verification, an acknowledged stake can reduce the displayed amount, but a cancellation cannot release other holds.

The board and the request handler use the inventory store’s readiness status. A change to your stake in another tab blocks new stakes until verification succeeds. An ordinary background read failure leaves a verified balance usable. Accept sends the amount shown when you clicked as the maximum the Worker can reserve.

While mining, the rock disappears in the current tab. Only confirmed drops change the balance. The rock date tells the store whether a wager receipt already includes those drops. A profile refresh with identical data preserves that evidence. If a payout changes the total while old holds remain, the display keeps the last paired amounts plus confirmed drops until the server verifies the new pair.

Each HTTP attempt records its own read order. The cache preserves newer writes from other tabs and clears the previous player's data when the profile changes.

## Setup and development

Use a Node.js version matching `^24.22.0 || ^26.12.0`:

```sh
npm ci
npm start
```

Copy `.env.example` to `.env.local` only when local overrides are needed. Developer environment files and credentials are not release inputs. Both Workers use typed `cloudflare.config.ts` configuration and the pinned Cloudflare CLI. Root `npm ci` installs the API, admin tools, runtime and shared workspaces together. Run `npm run build:api` to build the API. The frontend uses Vite directly because `cf build` expects a project inside the workspace. Both produce `.cloudflare/output/v1/` artifacts consumed by `cf` releases.

Edit portable logic in `cloud/runtime/src/` and shared rules in `cloud/shared/src/`. Node and Vite load the same TypeScript files through the linked workspaces. After `npm ci`, you can run tests and Node scripts directly after editing either package.

The `tsc` command uses TypeScript 7 through `@typescript/native`. Vite uses the TypeScript 6 compiler API in its checker thread so restarting or closing the dev server also stops the watcher. Linting and tests use the same API through the `typescript` import. Update both aliases together. ESLint 10 uses `@eslint/compat` for the import, React and accessibility plugins until they support its rule API directly.

Before running browser tests or `npm run check:all`, install the Chromium headless shell for the pinned Playwright version with `npx playwright install chromium --only-shell`. Repeat after a Playwright upgrade. Set `MONS_BROWSER_EXECUTABLE` to use an existing Chromium or Chrome executable instead.

## Commands

| Command                                    | Purpose                                                                                  |
| ------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `npm start`                                | Start Vite development mode.                                                             |
| `npm run check`                            | Run client lint, typecheck, and tests.                                                   |
| `npm run test:browser:smoke`               | Run the browser checks included in `check:all` against local Vite servers.               |
| `npm run test:browser`                     | Run every browser suite, one file at a time.                                             |
| `npm run test:multiplayer`                 | Build the API and run two players and a spectator against a local Worker.                |
| `npm run build`                            | Validate and build the frontend into Cloudflare Build Output.                            |
| `npm run check:api`                        | Validate Worker formatting, lint, types, tests, generated bindings, and upload dry-run.  |
| `npm run check:tooling`                    | Validate deployment, maintenance, admin, and architecture tooling.                       |
| `npm run test:runtime`                     | Run portable runtime tests.                                                              |
| `npm run typecheck:runtime`                | Typecheck both portable workspaces without emitting files.                               |
| `npm run check:runtime`                    | Lint and typecheck both portable workspaces and typecheck their tests.                   |
| `npm run check:unused`                     | Check unused files, exports, types, and dependencies, including production reachability. |
| `npm run check:all`                        | Run the complete repository gate.                                                        |
| `npm run inspect:state -- --domain wagers` | Inspect wager activation, maintenance, and retained state.                               |
| `npm run manage:match-state -- --status`   | Inspect canonical gameplay authority and retained evidence.                              |
| `npm run manage:invite-source -- --status` | Inspect invite authority and unresolved-work counts.                                     |
| `npm run upload:api`                       | Upload an API candidate without sending production traffic.                              |
| `npm run deploy -- preview`                | Build, validate, and upload a frontend candidate.                                        |
| `npm run repo-clean`                       | Apply the documented destructive branch/worktree cleanup policy.                         |

Production release and maintenance procedures are in [Cloudflare deployment](scripts/deploy-cloudflare.md). Telegram recovery and admin operations are in [cloud operations](cloud/README.md). The [canonical cleanup report](cloud/reports/canonical-cleanup-2026-11-01.md) preserves the completed migration history and evidence.

No build or test command implies a release. Public reaction sockets use `mons-reactions-v2` with an explicit match ID. Stored historical formats remain supported independently of retired client protocols. `repo-clean` deletes non-kept branches, worktrees, and stashes; inspect its documented policy before use.

## Package boundaries

`@mons/shared` contains browser-safe rules and wire contracts. `@mons/runtime` imports those rules and provides portable backend logic to the Worker and Node tools. Import public subpaths such as `@mons/shared/events` and `@mons/runtime/eventCommands`. Add a subpath to its package's export map when another workspace needs it. Point each export at its source file. Use explicit `.ts` extensions for relative imports and TypeScript syntax that Node can strip. The packages are private npm workspaces and must stay linked when running Node tools. Provider-specific historical values are confined to compatibility codecs, applied migrations, and explicit regression guards.

The [endpoint registry](cloud/shared/src/api-contracts.ts) defines each HTTP method and path with its request, response, route group, admission policy and validation. The [Worker matcher](cloud/workers/api/src/apiRoutes.ts) extracts raw path parameters. Handlers decode them and check query values after dispatch. Choose `read` only for a read-only operation with no background work. Other ordinary requests use `operation`, including reads that can update state. `move` and `release` have dedicated admission paths. Provide a body validator for JSON commands or select `handler` when the handler must parse the body itself. Bind new route groups in the [router](cloud/workers/api/src/router.ts). Gameplay and event handlers receive checked requests and can normalize them before execution.

During `check:all`, the API dry run calls `check:runtime` to check the packages, generate Worker bindings and typecheck the runtime tests. Later checks reuse the bindings. The coverage check follows explicit compiler commands and verifies that strict projects cover the portable sources, tests and configuration files.

## Client test fixtures

The [invite session fixture](test/fixtures/inviteSession.ts) provides a connection, simulated channels, storage and API doubles. `setOnline(false)` changes the browser’s online flag. Channels stay open and API calls can still succeed. Simulate transport failures separately. Use `setOnline(true)` followed by `wake()` to signal a return online.

Use `blockStorage()` or `blockStorage("missing")` to simulate an inaccessible or missing store. Each returns a restore function. Use `setBootstrapMatch` to supply a snapshot or transform the pair returned by the next and subsequent board loads.

For more specific failures, configure the fixture’s injected `services`. Prefer assertions on outgoing requests, saved records and the current board. The [write lifetime tests](test/matchWrites.test.mjs) also use `writes.counts()` to check that detached work is released.

The multiplayer regression tests use `expectFailure` for known bugs. `npm run test:client` runs these cases and reports `EXPECTED FAILURE` when the designated assertion fails. A different error or an unexpected pass fails the run. Remove the expectation when fixing the bug.

## Browser tests

For component tests, define a typed harness in `test/fixtures/` and expose it on `window` with `typeof harness`. Register the harness and any Vite replacement modules as test entries in [knip.json](knip.json). See [BottomControls](test/bottomControls.browser.mjs) for a suite with multiple configurations.

Create a [component fixture](test/support/componentFixture.ts) once per module configuration. It starts Vite and Chromium on first use and closes each case’s browser context on completion, failure or timeout. Suites that use a shared browser directly can use [openTestContext](test/browserViteServer.mjs) to register the same cleanup with the test runner.

Set the viewport, storage, clock and request handlers per case. The fixture blocks external requests unless the case handles them. Replacement paths are relative to `src/` and apply to imports made by application code, so a test double can import the real implementation directly.

Game tests live in feature suites under `test/`. To run only the profile reconnect cases, use `node --test test/profileReconnect.browser.mjs` from the repository root. Each game suite shares a server and Chromium process. Each call to [`fixture`](test/support/gameFixture.ts) creates a fresh browser context and [simulated game room](test/support/gameRoom.ts). Open additional tabs in that context when a test needs shared storage.

With `healthyCoreSockets: true`, every connected tab receives metadata and wager updates for its invite. Match updates go only to sockets for that round. Closing a tab removes its subscriptions. A returning tab gets the latest snapshots. Legacy wager sockets wait for the first publication when no initial wagers are supplied. The [multi-tab smoke test](test/inviteAdmission.browser.mjs) gives the returning tab an older position at sign-in so it must catch up from the socket before the next move.

Use `moveAttempts` to check what the client sent over a live socket. It records well-formed move commands, including rejected ones. The fixture calls `onMove` only when the invite, current round and player match the socket.

The startup benchmark stays in `test/gameLoading.browser.mjs`. Set `MONS_LOADING_BENCHMARK=1` and point `MONS_LOADING_BUILD` at the built frontend directory containing `index.html` to run it. Each sample starts its own server and browser.

The browser smoke tests exercise session restoration, spectator recovery, reconnects, match teardown, navigation, automatch, menu bindings and prize layout. They use local fixtures and run against the working tree even when benchmark or build overrides are set. The smoke command rejects Node test filters and sharding.

The [local multiplayer check](scripts/check-multiplayer.ts) runs the working tree in three isolated Chromium contexts against the built API in Miniflare. Each run uses fresh local D1 databases, a SQLite invite room, a local projection queue and temporary anonymous sessions. The test drops a move acknowledgement, verifies the HTTP retry recognizes the committed move, disconnects and reconnects the player, then checks resignation and a rematch. It holds a move until the sender sees it, supplies an incorrect position and verifies that the board rolls back.

During the rematch, the opponent opens a second tab. Both tabs must receive the same move over their own sockets and show the same board. The test closes the newer tab and checks that the remaining tab receives the takeback. When the second tab reopens, its initial socket snapshot must match the full state after Undo, including both players’ move histories. The test repeats the move with a reload before Undo. The check fails if either opponent tab requests an HTTP match snapshot during this sequence. The spectator reopens the original round to verify the resignation still appears. `check:all` reuses the API bundle from its dry run. The standalone command rejects Node test filters and sharding. No Cloudflare credentials or live services are needed for this test.

To include a case, mark it with `smoke: true` using `browserTest` from `test/support/browserTest.ts` and include its suite in `test:browser:smoke`. The runner checks that every listed file exists before starting any suite. Each suite must report at least one passing smoke test. The gate rejects missing results, failed tests, and any test or suite marked `skip`, `todo`, or `expectFailure`.

## Unused-code checks

`npm run check:unused` runs pinned Knip against the complete repository, then checks production-only file reachability. Both passes must be clean. Tests count as consumers in the first pass; the second catches application modules kept alive only by tests. Duplicate aliases are outside this gate's scope.

`knip.json` lists browser and Web Worker entrypoints, Cloudflare's Worker exports, executable operator/admin commands, the Vite event-metadata build plugin, test runners, and browser-injected harnesses and Vite replacements. Keep this list aligned with actual consumers; do not add whole source directories as entries to suppress findings. Explicit production entries also appear in the full graph, so redundant-pattern hints are hidden; unused-code findings still fail the command.

Knip resolves both workspace export maps directly to source. The shared package’s public subpaths remain supported entrypoints.

Each `@knipExternal` exception documents a consumer that Knip cannot see. A generated TypeScript probe uses `shinyCardModels.UndoIntent`. New exceptions require a concrete consumer. `scripts/unused-code.test.ts` verifies clean entrypoints and source mapping, seeded unused files/exports/dependencies, and test-only module detection.
