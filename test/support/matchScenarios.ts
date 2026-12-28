import { manaTurn } from "../fixtures/completedMatchPair.mjs";
import assert from "node:assert/strict";
import { Game } from "mons-rules";
import type { HistoricalMatchPair } from "@mons/shared/game-sessions";
import type { PublicMatchWagerState } from "@mons/shared/invite-wagers";
import type { Page, Route } from "playwright";
import type { LoadingOptions } from "./gameFixture.ts";
import {
  guestId,
  hostId,
  inviteId,
  jsonRecord,
  match,
  record,
  withinDeadline,
  type MatchSnapshot,
} from "./gameData.ts";

export function timerMatch(deadlineAtMs?: number) {
  const hostMatch = whiteOpening(
    [3, 4, 5, 6, 7].map((column) => `l10,${column};l9,${column}`),
  );
  if (deadlineAtMs !== undefined)
    hostMatch.timer = { state: "running", turnNumber: 2, deadlineAtMs };
  return { hostMatch };
}

export async function holdMatchRepair(page: Page, matchId: string = inviteId) {
  const repair = Promise.withResolvers<Route>();
  await page.route(
    `**/invites/${inviteId}/matches/${matchId}/snapshot`,
    (route) => repair.resolve(route),
    { times: 1 },
  );
  return {
    requested: repair.promise,
    async respond(update: Partial<MatchSnapshot>) {
      const route = await repair.promise;
      assert.equal(route.request().method(), "GET");
      await route.fulfill({
        json: { ok: true, snapshot: { ...match, matchId, ...update } },
      });
    },
  };
}

export function claimedTurn() {
  const { hostMatch: black, guestMatch: white } = manaTurn(4);
  const hostMatch: ReturnType<typeof record> = {
    ...white,
    version: 2,
    timer: { state: "running", turnNumber: 2, deadlineAtMs: Date.now() - 5000 },
  };
  const ended: ReturnType<typeof record> = {
    ...hostMatch,
    timer: { state: "finished" },
  };
  return { hostMatch, ended, guestMatch: { ...black, version: 2 } };
}

export async function acknowledgeTimerClaim(
  page: Page,
  matchId: string = inviteId,
) {
  await page.route("**/matches/timer/claim", (route) =>
    route.fulfill({ json: { ok: true } }),
  );
  await page
    .getByRole("button", { name: "Claim Victory", exact: true })
    .click();
  const repair = await holdMatchRepair(page, matchId);
  await page.getByText("Claim Victory", { exact: true }).click();
  await withinDeadline(repair.requested, 4000);
  await page
    .getByRole("button", { name: "Resign", exact: true })
    .waitFor({ state: "hidden", timeout: 4000 });
  return repair;
}

export async function assertResultPending(page: Page) {
  const controls = page.getByRole("button", {
    name: /^(Timer|Claim Victory|Resign|Play Again|Bot|Undo)$/,
  });
  await controls.first().waitFor({ state: "hidden", timeout: 2000 });
  assert.equal(await page.getByText(/^\d+s$/).isVisible(), false);
}

export async function assertCanProposeRematch(page: Page) {
  await Promise.all([
    page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        request.url().endsWith("/rematches/propose"),
      { timeout: 4000 },
    ),
    page
      .getByRole("button", { name: "Play Again", exact: true })
      .click({ timeout: 4000 }),
  ]);
}

export function whiteOpening(moves: string[]) {
  const game = new Game({ variant: "Classic" });
  for (const move of moves) {
    assert.equal(game.activeColor, "white");
    assert.equal(game.playFen(move).kind, "complete");
  }
  return {
    ...record("white"),
    fen: game.toFen(),
    flatMovesString: moves.join("-"),
  };
}

export async function confirmRejectedResignation(page: Page) {
  const [rejected, checked] = await Promise.all([
    page.waitForResponse("**/matches/surrender"),
    page.waitForResponse(`**/invites/${inviteId}/matches/${inviteId}/snapshot`),
    page.getByText("Resign", { exact: true }).click(),
  ]);
  assert.equal(rejected.status(), 503);
  const { snapshot } = jsonRecord(await checked.json());
  assert.equal(jsonRecord(jsonRecord(snapshot).hostMatch).status, "active");
}

export const agreedWager: PublicMatchWagerState = {
  schemaVersion: 1,
  state: "agreed",
  proposals: {},
  proposedBy: {},
  agreed: {
    material: "dust",
    count: 3,
    total: 6,
    proposerId: hostId,
    accepterId: guestId,
    acceptedAt: 1,
  },
  resolved: null,
  blocked: null,
};

export const historicalPair: HistoricalMatchPair = {
  matchId: inviteId,
  hostPlayerId: hostId,
  guestPlayerId: guestId,
  hostMatch: record("white"),
  guestMatch: record("black"),
};

export const rematchWithArchive: LoadingOptions = {
  healthyCoreSockets: true,
  holdExtras: false,
  initialMetadata: {
    hostColor: "black",
    hostRematches: { state: "open", indices: [1] },
    guestRematches: { state: "open", indices: [1] },
  },
  initialMatch: { matchId: inviteId + "1" },
  historicalPairs: [
    {
      ...historicalPair,
      hostMatch: record("black"),
      guestMatch: record("white"),
    },
  ],
};
