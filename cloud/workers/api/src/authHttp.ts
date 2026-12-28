import type {
  ApiEndpoint,
  ApiJsonBody,
  ApiJsonStatus,
} from "@mons/shared/api-contracts";
import { AuthApiFailure } from "./authErrors.ts";
import {
  PROFILE_REVISION_HEADER,
  usesProfileRevisions,
} from "@mons/shared/data-contract";
const ALLOWED_AUTH_ORIGINS = new Set([
  "https://mons.link",
  "https://www.mons.link",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
]);
const AUTH_PREVIEW_HOST_PATTERN =
  /^[0-9a-f]{8}-mons-link\.lil-org\.workers\.dev$/;

export function isAllowedAuthOrigin(origin: string): boolean {
  if (ALLOWED_AUTH_ORIGINS.has(origin)) {
    return true;
  }
  try {
    const url = new URL(origin);
    return (
      url.origin === origin &&
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      AUTH_PREVIEW_HOST_PATTERN.test(url.hostname)
    );
  } catch {
    return false;
  }
}

export const AUTH_PATHS = new Set([
  "/auth/identity",
  "/auth/intents",
  "/auth/methods/apple/verify",
  "/auth/methods/eth/verify",
  "/auth/methods",
  "/auth/methods/sol/verify",
  "/auth/methods/unlink",
  "/auth/profile/sync",
  "/auth/x/flows",
  "/auth/x/flows/complete",
]);

export function getAuthCorsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin")?.trim() || "";
  if (origin && !isAllowedAuthOrigin(origin)) {
    throw new AuthApiFailure(403, "permission-denied", "origin-not-allowed");
  }
  const url = new URL(request.url);
  const headers = ["Authorization", "Content-Type"];
  if (url.pathname.startsWith("/wagers/"))
    headers.push("X-Mons-Wager-Storage-Version");
  if (usesProfileRevisions(url)) headers.push(PROFILE_REVISION_HEADER);
  headers.push("X-Mons-Data-Epoch");
  return {
    ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
    "Access-Control-Allow-Headers": headers.join(", "),
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

export function authPreflightResponse(headers: HeadersInit): Response {
  return new Response(null, {
    status: 204,
    headers: { ...headers, "Cache-Control": "no-store" },
  });
}

export function authJsonResponse<
  Key extends ApiEndpoint,
  Status extends ApiJsonStatus<Key>,
>(
  body: ApiJsonBody<Key, NoInfer<Status>>,
  status: Status,
  headers: HeadersInit,
): Response;
export function authJsonResponse(
  body: unknown,
  status: number,
  headers: HeadersInit,
): Response;
export function authJsonResponse(
  body: unknown,
  status: number,
  headers: HeadersInit,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...headers,
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
