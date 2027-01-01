import assert from "node:assert/strict";
import type { Page } from "playwright";

export const rateLimitedBootstrap = (seconds: number) => ({
  status: 429,
  headers: {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Retry-After",
    "Retry-After": String(seconds),
  },
  json: { ok: false, error: "resource-exhausted" },
});

export async function waitForSilentRetry(page: Page) {
  await page.waitForResponse(
    (res) =>
      res.status() === 429 &&
      new URL(res.url()).pathname.endsWith("/bootstrap"),
  );
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await page.getByText(/Couldn't load this game/).count(), 0);
}

export async function assertBoardAcceptsInput(page: Page) {
  await page.waitForFunction(
    () =>
      window.loadingProbe.populated !== null &&
      performance.getEntriesByName("main-game:interaction-ready").length > 0 &&
      performance.getEntriesByName("main-game:route-prepared").length > 0,
  );
  await page.evaluate(() => {
    document.addEventListener(
      "click",
      (event) => {
        window.loadingProbe.trustedInput = event.isTrusted;
        window.loadingProbe.firstInput = performance.now();
      },
      { once: true },
    );
  });
  await page.locator('.board-rect[x="500"][y="1000"]').click();
  await page.waitForFunction(
    () =>
      (document.querySelector("#highlightsLayer")?.childElementCount ?? 0) > 0,
  );
  assert.equal(
    await page.evaluate(() => window.loadingProbe.trustedInput),
    true,
  );
}

export async function navigateWithinApp(page: Page, path: string) {
  await page.evaluate((path) => {
    for (const name of [
      "main-game:interaction-ready",
      "main-game:route-prepared",
      "main-game:initial-view-ready",
    ])
      performance.clearMarks(name);
    history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, path);
  await page.waitForFunction(
    () => performance.getEntriesByName("main-game:route-prepared").length > 0,
  );
}

export function revokeNextRefresh(page: Page) {
  return page.route(
    "**/auth/session/refresh*",
    (route) =>
      route.fulfill({
        status: 401,
        headers: { "Access-Control-Allow-Origin": "*" },
        json: { ok: false, error: "session-revoked" },
      }),
    { times: 1 },
  );
}

export async function openHistoryAt(page: Page, index: number) {
  const popup = page.getByRole("button", { name: "Move History", exact: true });
  await popup.click();
  await page
    .getByText(String(index) + ".", { exact: true })
    .locator("../..")
    .click();
  await page
    .locator('[aria-current="step"]')
    .filter({ hasText: String(index) + "." })
    .waitFor();
  return popup;
}

export async function installGameStateProbe(page: Page) {
  await page.waitForFunction(() => window.loadingProbe.populated !== null);
  await page.evaluate(async () => {
    const { getGameControlsSnapshot } =
      await import("/src/game/gameControlsStore.ts");
    const { getBoardPlayerInfoOverlayState } =
      await import("/src/game/boardUiPort.ts");
    const { getWagerState } = await import("/src/game/wagerState.ts");
    const { getRematchSeriesNavigatorItems } =
      await import("/src/game/gameController.ts");
    const { matchClient } = await import("/src/connection/connection.ts");
    const { getLifecycleCounters } =
      await import("/src/lifecycle/lifecycleDiagnostics.ts");
    window.gameStateProbe = () => ({
      context: getGameControlsSnapshot().context,
      timer: getGameControlsSnapshot().presentation.gameControls.timer,
      playerInfo: getBoardPlayerInfoOverlayState(),
      wager: getWagerState(),
      selectedMatchId: getRematchSeriesNavigatorItems().find(
        (item) => item.isSelected,
      )?.matchId,
      activeMatchId: matchClient.getActiveMatchId(),
      counters: getLifecycleCounters(),
    });
  });
}

export async function canWagerInCurrentGame(page: Page) {
  return page.evaluate(async () => {
    const { deriveGameControlsView } =
      await import("/src/game/gameControlsModel.ts");
    const { getGameControlsSnapshot } =
      await import("/src/game/gameControlsStore.ts");
    return deriveGameControlsView(getGameControlsSnapshot())
      .canWagerInCurrentGame;
  });
}

export async function readReplacementState(page: Page) {
  return page.evaluate(async () => {
    const { sessionAuth } = await import("/src/session/sessionAuth.ts");
    const { connection } = await import("/src/connection/connection.ts");
    const { getMainGameLoadState } =
      await import("/src/game/mainGameLoadState.ts");
    const user = sessionAuth.currentUser;
    if (!user) throw new Error("loading-probe-session-user-missing");
    const token = await user.getIdToken();
    const segment = token.split(".")[1];
    if (!segment) throw new Error("loading-probe-token-segment-missing");
    const claims: unknown = JSON.parse(
      atob(segment.replace(/-/g, "+").replace(/_/g, "/")),
    );
    if (!claims || typeof claims !== "object" || !("sid" in claims))
      throw new Error("loading-probe-token-claims-invalid");
    const probePath = "/test/fixtures/loadingGlobals.ts";
    const { loadingConnectionInternals } = (await import(
      probePath
    )) as typeof import("../fixtures/loadingGlobals.ts");
    const context = connection.getActiveContextSnapshot();
    if (!context) throw new Error("loading-probe-context-missing");
    return {
      sessionId: user.sessionId,
      uid: user.uid,
      tokenSessionId: claims.sid,
      context,
      ...loadingConnectionInternals(connection),
      canPlay: getMainGameLoadState().canPlay,
    };
  });
}
