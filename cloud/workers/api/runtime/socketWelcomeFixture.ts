import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, vi } from "vitest";
import { rawApplicationRoom } from "./applicationRoomFixture.ts";

export async function socketAdmissionRows() {
  const { results } = await env.PROFILE_GAMES_DB.prepare(
    "SELECT * FROM application_data_admissions WHERE kind IN ('http', 'rpc') ORDER BY operation_id",
  ).all();
  return results;
}

export async function expectFailedSocketWelcome(
  room: DurableObjectStub,
  request: Request,
  { failClose = false } = {},
) {
  const raw = rawApplicationRoom(room);
  const fail = vi.fn(() => {
    throw new Error("welcome-unavailable");
  });
  const close = vi.fn(() => {
    throw new Error("close-unavailable");
  });
  await runInDurableObject(raw, (_instance, state) => {
    const register = state.acceptWebSocket.bind(state);
    vi.spyOn(state, "acceptWebSocket").mockImplementationOnce(
      (socket, tags) => {
        register(socket, tags);
        vi.spyOn(socket, "send").mockImplementationOnce(fail);
        if (failClose) vi.spyOn(socket, "close").mockImplementationOnce(close);
      },
    );
  });
  const before = await socketAdmissionRows();
  const response = await room.fetch(request);
  expect(fail).toHaveBeenCalledOnce();
  if (failClose) expect(close).toHaveBeenCalledOnce();
  expect(response.status).toBe(503);
  expect(response.webSocket).toBeNull();
  await response.arrayBuffer();
  await runInDurableObject(raw, (_instance, state) => {
    expect(state.getWebSockets()).toHaveLength(0);
  });
  expect(await socketAdmissionRows()).toEqual(before);
}
