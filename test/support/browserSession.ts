import assert from "node:assert/strict";
import type { Page, Request } from "playwright";
import type { SessionTokenResponse } from "@mons/shared/session-auth";
import { jsonRecord, present, stringValue } from "./gameData.ts";

export function fixtureSessionId(request: Request, sessions: Set<string>) {
  if (new URL(request.url()).pathname === "/auth/session/anonymous") {
    const sessionId = stringValue(jsonRecord(request.postDataJSON()).sessionId);
    sessions.add(sessionId);
    return sessionId;
  }
  const sessionId = stringValue(
    present(request.headers().authorization).split(".")[1],
  );
  assert.ok(sessions.has(sessionId));
  return sessionId;
}

export function sessionTokenResponse(
  sessionId: string,
  uid: string,
): SessionTokenResponse {
  const exp = Math.floor(Date.now() / 1000) + 300;
  const payload = JSON.stringify({
    sub: uid,
    sid: sessionId,
    iat: exp - 300,
    exp,
  });
  return {
    ok: true,
    uid,
    sessionId,
    accessToken: `header.${Buffer.from(payload).toString("base64url")}.signature`,
    accessExpiresAtMs: exp * 1000,
  };
}

export async function seedSession(
  page: Page,
  sessionId: string,
  uid: string,
  cachedName?: string,
) {
  await page.evaluate(
    ({ sessionId, uid, cachedName }) =>
      new Promise<void>((resolve, reject) => {
        if (cachedName !== undefined) {
          localStorage.setItem("mons:data:v1:loginId", JSON.stringify(uid));
          localStorage.setItem(
            "mons:data:v1:profileId",
            JSON.stringify("cached-before-canonical-merge"),
          );
          localStorage.setItem(
            "mons:data:v1:username",
            JSON.stringify(cachedName),
          );
        }
        const open = indexedDB.open("mons-link-sessions-v1", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("state");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const database = open.result;
          const transaction = database.transaction("state", "readwrite");
          transaction.objectStore("state").put(
            {
              generation: crypto.randomUUID(),
              revision: 1,
              initialized: true,
              session: {
                sessionId,
                uid,
                refreshSecret: "a".repeat(42) + "A",
                revokeSecret: "b".repeat(42) + "A",
              },
              revocations: [],
            },
            "current",
          );
          transaction.oncomplete = () => {
            database.close();
            resolve();
          };
          transaction.onerror = () => reject(transaction.error);
        };
      }),
    { sessionId, uid, cachedName },
  );
}
