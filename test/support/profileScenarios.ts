import { canonicalAppearance } from "../fixtures/canonicalData.mjs";
import type { CompletePlayerProfile } from "@mons/shared/profiles";
import type { MatchRatingStats } from "@mons/shared/ratings";
import type { Page } from "playwright";
import { deferred, hostId, withinDeadline } from "./gameData.ts";

export function storedRating(page: Page) {
  return page.evaluate(async () => {
    const { storage } = await import("/src/utils/storage.ts");
    return storage.getPlayerRatingSnapshot();
  });
}

export async function verifyDuringRatingRead(
  page: Page,
  settledHost: Required<MatchRatingStats>,
  whilePending: () => Promise<void>,
  uid = hostId,
  profileRevision?: number,
) {
  const verifyingStarted = deferred();
  const verify = deferred();
  await page.route("**/auth/methods/apple/verify", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    verifyingStarted.resolve();
    await verify.promise;
    await route.fulfill({
      headers: { "Access-Control-Allow-Origin": "*" },
      json: {
        ...canonicalAppearance(),
        ok: true,
        uid,
        profileId: settledHost.id,
        ...(profileRevision && { profileRevision, win: settledHost.win }),
        username: "Alicia",
        rating: 1500,
        nonce: settledHost.nonce,
        totalManaPoints: settledHost.totalManaPoints,
        linkedMethods: { apple: true, eth: false, sol: false, x: false },
        appleLinked: true,
        opId: "link-apple",
      },
    });
  });
  const linking = page.evaluate(async () => {
    const { connection } = await import("/src/connection/connection.ts");
    const { handleLoginSuccess } =
      await import("/src/connection/loginSuccess.ts");
    const { setAuthStatusGlobally } =
      await import("/src/connection/authentication.ts");
    const result = await connection.verifyAppleToken(
      "intent",
      "token",
      "settings",
    );
    if (!result.ok || !handleLoginSuccess(result))
      throw new Error("verification-rejected");
    setAuthStatusGlobally("authenticated");
  });
  try {
    await withinDeadline(verifyingStarted.promise, 5_000);
    await whilePending();
  } finally {
    verify.resolve();
    await linking;
  }
  await page
    .getByRole("button", { name: "Alicia", exact: true })
    .waitFor({ timeout: 5_000 });
}

export async function mockWagerPlayer(
  page: Page,
  profile: CompletePlayerProfile,
  withIsland: boolean,
) {
  const headers = { "Access-Control-Allow-Origin": "*" };
  const identity = { headers, json: { ok: true, profile } };
  await page.route("**/auth/identity", (route) => route.fulfill(identity));
  await page.route("**/profiles/lookup", (route) =>
    route.request().postDataJSON().id === hostId
      ? route.fulfill(identity)
      : route.fallback(),
  );
  if (withIsland)
    await page.route("**/rocks/island.webp", (route) =>
      route.fulfill({
        headers,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="210" height="130"/>',
      }),
    );
  return headers;
}
