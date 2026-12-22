import assert from "node:assert/strict";
import test from "node:test";
import { readSocketAdmission } from "../src/socketAdmission.ts";
import {
  socketTestIdentity,
  socketTestSessionHeaders,
} from "./socketTestSession.ts";

for (const headerPrefix of ["Match", "Metadata", "Wagers"] as const) {
  test(`${headerPrefix} admission normalizes participant and public spectator headers`, () => {
    const protocol = `${headerPrefix.toLowerCase()}-test`;
    const headers = new Headers({
      "Sec-WebSocket-Protocol": protocol,
      [`X-Mons-${headerPrefix}-Role`]: "host",
      [`X-Mons-${headerPrefix}-Revision`]: String(Number.MAX_SAFE_INTEGER),
      [`X-Mons-${headerPrefix}-Protected`]: "1",
      [`X-Mons-${headerPrefix}-Authenticated`]: "1",
      ...socketTestSessionHeaders(),
    });
    const read = (actorUid: string | null) =>
      readSocketAdmission(new Request("https://room.internal", { headers }), {
        headerPrefix,
        protocol,
        actorUid,
      });
    const participant = read("host-login");
    assert.equal(participant.status, "ok");
    if (participant.status !== "ok") return;
    assert.deepEqual(participant.admission, {
      role: "host",
      ip: "unknown",
      revision: Number.MAX_SAFE_INTEGER,
      passwordProtected: true,
      session: {
        authenticated: true,
        sid: socketTestIdentity("host-login").sid,
        authExpiresAtMs: Number(headers.get("X-Mons-Session-Expires-At")),
      },
    });
    headers.set(`X-Mons-${headerPrefix}-Role`, "spectator");
    headers.set(`X-Mons-${headerPrefix}-IP`, "x".repeat(64));
    headers.set(`X-Mons-${headerPrefix}-Authenticated`, "0");
    headers.delete("X-Mons-Session-Id");
    assert.equal(read("host-login").status, "invalid");
    const spectator = read(null);
    assert.equal(spectator.status, "ok");
    if (spectator.status !== "ok") return;
    assert.equal(spectator.admission.ip.length, 64);
    assert.deepEqual(spectator.admission.session, { authenticated: false });
  });
}
