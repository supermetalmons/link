import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { readCfOAuthToken, resolveCloudflareToken } from "./cloudflare/auth.ts";

function fixture(token: string | undefined = "fixture-oauth-token") {
  const calls: unknown[] = [];
  return {
    calls,
    auth: {
      setProfile(profile: string) {
        calls.push(["profile", profile]);
      },
      setTemporaryAllowed(allowed: boolean) {
        calls.push(["temporary", allowed]);
      },
      async getOAuthTokenFromLocalState() {
        calls.push(["read-or-refresh"]);
        return token;
      },
    },
    profiles: {
      resolve(input: { cwd: string }) {
        calls.push(["resolve", input.cwd]);
        return "work";
      },
      configs: {
        exists(profile: string) {
          calls.push(["exists", profile]);
          return true;
        },
      },
    },
  };
}

test("Cloudflare OAuth resolution selects the directory profile and refreshes only its existing token", async () => {
  const f = fixture();
  assert.equal(
    await readCfOAuthToken("/fixture/project", f.auth, f.profiles),
    "fixture-oauth-token",
  );
  assert.deepEqual(f.calls, [
    ["resolve", "/fixture/project"],
    ["exists", "work"],
    ["profile", "work"],
    ["temporary", false],
    ["read-or-refresh"],
  ]);
});

test("missing cf profile fails without reading a different profile", async () => {
  const f = fixture();
  f.profiles.configs.exists = () => false;
  await assert.rejects(
    readCfOAuthToken("/fixture", f.auth, f.profiles),
    /cf auth login/,
  );
  assert.deepEqual(f.calls, [["resolve", "/fixture"]]);
});

test("OAuth resolution rejects absent and malformed credentials with sanitized diagnostics", async () => {
  for (const token of ["", "private\ncredential", "x".repeat(16 * 1024 + 1)]) {
    const f = fixture(token);
    await assert.rejects(
      readCfOAuthToken("/fixture", f.auth, f.profiles),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /authentication unavailable/);
        assert.ok(!error.message.includes("private"));
        return true;
      },
    );
  }
  const f = fixture();
  f.auth.getOAuthTokenFromLocalState = async () => {
    throw new Error("private-provider-response");
  };
  await assert.rejects(
    readCfOAuthToken("/fixture", f.auth, f.profiles),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes("private-provider-response"));
      return true;
    },
  );
});

test("an explicit process token bypasses profile lookup and validates its value", async (t) => {
  const original = process.env.CLOUDFLARE_API_TOKEN;
  t.after(() => {
    if (original === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = original;
  });
  process.env.CLOUDFLARE_API_TOKEN = "fixture-api-token";
  assert.equal(
    await resolveCloudflareToken({ cwd: "/does-not-exist", timeoutMs: 1 }),
    "fixture-api-token",
  );
  process.env.CLOUDFLARE_API_TOKEN = "private\ninvalid";
  await assert.rejects(resolveCloudflareToken(), /authentication unavailable/);
});

test("OAuth child preserves the keyring session environment without inheriting unrelated credentials or injection settings", () => {
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--input-type=module",
      "--eval",
      `
      import assert from "node:assert/strict";
      import childProcess from "node:child_process";
      import { EventEmitter } from "node:events";
      import { syncBuiltinESMExports } from "node:module";
      const session = {
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/session-bus",
        XDG_RUNTIME_DIR: "/fixture/runtime",
        DISPLAY: ":42",
      };
      Object.assign(process.env, session, {
        CLOUDFLARE_AUTH_PROFILE: "work",
        CLOUDFLARE_AUTH_USE_KEYRING: "true",
        CLOUDFLARE_API_BASE_URL: "https://untrusted.invalid",
        UNRELATED_CREDENTIAL: "fixture-secret",
        NODE_OPTIONS: "--import /fixture/injection.mjs",
        NODE_PATH: "/fixture/injection",
      });
      delete process.env.CLOUDFLARE_API_TOKEN;
      let calls = 0;
      childProcess.fork = (_module, args, options) => {
        calls++;
        assert.deepEqual(args, ["--resolve-token"]);
        assert.deepEqual(options.stdio, ["ignore", "ignore", "ignore", "ipc"]);
        for (const [key, value] of Object.entries(session)) {
          assert.equal(options.env[key], value, key);
        }
        assert.equal(options.env.CLOUDFLARE_AUTH_PROFILE, "work");
        assert.equal(options.env.CLOUDFLARE_AUTH_USE_KEYRING, "true");
        for (const key of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_BASE_URL", "UNRELATED_CREDENTIAL", "NODE_OPTIONS", "NODE_PATH"]) {
          assert.equal(options.env[key], undefined, key);
        }
        const child = new EventEmitter();
        child.kill = () => true;
        queueMicrotask(() => {
          child.emit("message", { token: "fixture-oauth-token" });
          child.emit("exit", 0);
        });
        return child;
      };
      syncBuiltinESMExports();
      const { resolveCloudflareToken } = await import(${JSON.stringify(new URL("./cloudflare/auth.ts", import.meta.url).href)});
      assert.equal(await resolveCloudflareToken(), "fixture-oauth-token");
      assert.equal(calls, 1);
      `,
    ],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 0, child.stderr);
});
