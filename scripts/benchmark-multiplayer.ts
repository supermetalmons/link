import assert from "node:assert/strict";
import { resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Browser, type Page } from "playwright";
import { Game, type Color } from "mons-rules";
import {
  GAME_SOCKET_PROTOCOL,
  ORDERED_GAME_SOCKET_PROTOCOL,
  GameSocketHandshake,
  isGameSocketMessage,
} from "@mons/shared/game-socket";
import {
  MATCH_MOVE_PATH,
  type MoveCommand,
  type SubmitMoveResponse,
} from "@mons/shared/game-sessions";
import type { MatchSyncDelta } from "@mons/shared/match-sync";
import { moveDeliveryStorageKey } from "../src/connection/moveDelivery.ts";
import { createReleaseRuntime } from "./cloudflare/release.ts";
import {
  benchmarkApi,
  benchmarkSite,
  readBenchmarkMatch,
  withBenchmarkSeries,
  type BenchmarkParticipant,
} from "./cloudflare/benchmarkSeries.ts";

export { withBenchmarkSeries };

const fixtureLength = 105;

async function candidateAssets() {
  const release = createReleaseRuntime("frontend");
  const root = release.projectRoot;
  await release.validateArtifacts(root, await release.readIdentity());
  const receipt = release.readReceipt(root);
  assert(
    receipt &&
      typeof receipt === "object" &&
      "artifactSha256" in receipt &&
      receipt.artifactSha256 === release.digestArtifacts(root),
    "Prepare the frontend dry-run first.",
  );
  return resolve(root, ".cloudflare/output/v1/workers/default/assets");
}

type MatchSnapshots = { attempts: number; recoveryBytes: number };
type MatchDelivery = {
  update: string;
  updateCount: number;
  initialRevision: number;
  snapshots: MatchSnapshots;
};
type Uploads = { ws: number; http: number; upload: number };
type Frame = MatchDelivery &
  Uploads & {
    totals: Uploads;
    command: string;
    click: number;
    send: number;
    ack: number;
    receive: number;
    visible: number;
    ackBytes: number;
    dropped: boolean;
    hinted: boolean;
    replayed: boolean;
  };
type Fault = "send" | "ack" | "reload" | "update" | null;

declare global {
  interface Window {
    delivery: Frame;
    observeMove: (selector: string) => void;
    moveConfirmed: () => boolean;
    gameProtocols: string[];
    gameWelcome: string[] | null;
    disconnectGameSocket: () => void;
  }
}

export function instrument({
  actor,
  fault,
  movePath,
  matchUrl,
  gameProtocol,
}: {
  actor:
    | (Pick<MoveCommand, "inviteId" | "matchId" | "playerId"> & {
        journalKey: string;
      })
    | null;
  fault: Fault;
  movePath: string;
  matchUrl: string;
  gameProtocol: string;
}) {
  const time = () => performance.timeOrigin + performance.now();
  const bytes = (data: string) => new TextEncoder().encode(data).length;
  const gameUrl = matchUrl.replace(/^http/, "ws") + "/live";
  const moveUrl = new URL(movePath, matchUrl).href;
  const snapshotUrl = matchUrl + "/snapshot";
  let measuring = false;
  const beforeReload =
    fault === "reload" && sessionStorage.getItem("benchmark-reloaded");
  const { snapshots, totals }: { snapshots: MatchSnapshots; totals: Uploads } =
    beforeReload
      ? JSON.parse(beforeReload)
      : {
          snapshots: { attempts: 0, recoveryBytes: 0 },
          totals: { ws: 0, http: 0, upload: 0 },
        };
  if (fault === "reload" && !beforeReload)
    window.addEventListener("pagehide", () => {
      if (measuring)
        sessionStorage.setItem(
          "benchmark-reloaded",
          JSON.stringify({ snapshots, totals }),
        );
    });
  const recordUpload = (row: Frame, transport: "ws" | "http", data: string) => {
    const size = bytes(data);
    for (const counts of [row, totals]) {
      counts[transport]++;
      counts.upload += size;
    }
  };
  let initialRevision = -1;
  let updateCount = 0;
  let ackBytes = 0;
  const reset = () => ({
    totals,
    command: "",
    click: 0,
    send: 0,
    ack: 0,
    receive: 0,
    visible: 0,
    upload: 0,
    update: "",
    updateCount,
    initialRevision,
    ackBytes,
    http: 0,
    ws: 0,
    dropped: false,
    hinted: false,
    snapshots,
    replayed: false,
  });
  window.delivery = reset();
  const trackCommand = (row: Frame, command: MoveCommand) => {
    if (
      !actor ||
      command?.v !== 2 ||
      command.inviteId !== actor.inviteId ||
      command.matchId !== actor.matchId ||
      command.playerId !== actor.playerId
    )
      return false;
    const serialized = JSON.stringify(command);
    if (!row.command) {
      const saved = sessionStorage.getItem(actor.journalKey);
      const pending = saved && JSON.parse(saved)?.pending;
      if (
        pending?.length !== 1 ||
        command.actions?.length !== 1 ||
        command.actions[0]?.[0] !== pending[0].moveFen ||
        command.actions[0]?.[1] !== pending[0].fen
      )
        return false;
      row.command = serialized;
    }
    return row.command === serialized;
  };
  const matchesResult = (result: SubmitMoveResponse) =>
    actor &&
    result?.ok === true &&
    result.inviteId === actor.inviteId &&
    result.matchId === actor.matchId &&
    result.actorUid === actor.playerId &&
    (result.outcome === "applied" || result.outcome === "already-applied") &&
    Object.keys(result).length === 5;
  window.moveConfirmed = () =>
    window.delivery.ack > 0 &&
    !Object.keys(sessionStorage).some((key) => key.includes(":pending-moves:"));
  window.gameProtocols = [];
  window.gameWelcome = null;
  window.addEventListener(
    "click",
    (e) => {
      if (e.isTrusted) window.delivery.click = time();
    },
    true,
  );
  const originalFetch = window.fetch;
  window.fetch = async (...args) => {
    const [input, options] = args;
    const url = new URL(
      input instanceof Request ? input.url : input,
      document.baseURI,
    );
    const move =
      url.origin + url.pathname === moveUrl &&
      (
        options?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase() === "POST";
    const row = window.delivery;
    let tracked = false;
    if (move) {
      row.send ||= time();
      const data =
        typeof options?.body === "string"
          ? options.body
          : await (
              input instanceof Request && !options?.body
                ? input.clone()
                : new Request(url, options)
            ).text();
      recordUpload(row, "http", data);
      tracked = trackCommand(row, JSON.parse(data));
    }
    const snapshot = measuring && url.origin + url.pathname === snapshotUrl;
    if (snapshot) snapshots.attempts++;
    const recovery = snapshot && row.hinted;
    const response = await originalFetch(...args);
    if (recovery && response.ok) {
      snapshots.recoveryBytes = bytes(await response.clone().text());
    }
    if (tracked && response.ok) {
      const ack = time();
      const result = await response.clone().json();
      if (matchesResult(result)) {
        row.replayed = result.outcome === "already-applied";
        row.ack = ack;
      }
    }
    return response;
  };
  window.WebSocket = class extends WebSocket {
    #welcome: string[] = [];
    #droppedUpdate?: Pick<MatchSyncDelta, "inviteId" | "matchId" | "revision">;
    #sent: { row: Frame; id: string } | null = null;

    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      this.addEventListener("open", () =>
        window.gameProtocols.push(this.protocol),
      );
      if (this.url !== gameUrl) return;
      const channels = new Set<string>();
      this.addEventListener("close", () => {
        if (window.gameWelcome === this.#welcome) window.gameWelcome = null;
      });
      this.addEventListener("message", (event) => {
        const data: unknown = event.data;
        if (this.protocol !== gameProtocol) return;
        if (typeof data !== "string" || !data.startsWith("{")) return;
        const msg = JSON.parse(data);
        if (channels.size < 4) {
          this.#welcome.push(data);
          if (msg.message?.type === "snapshot") {
            channels.add(msg.channel);
            if (msg.channel === "matches")
              initialRevision = msg.message.snapshot?.revision;
          }
          if (channels.size === 4) {
            window.gameWelcome = this.#welcome;
            window.disconnectGameSocket = () => this.close();
            measuring = true;
          }
          return;
        }
        const row = window.delivery;
        if (
          this.#droppedUpdate &&
          msg.channel === "matches" &&
          msg.message.type === "revision" &&
          msg.message.inviteId === this.#droppedUpdate.inviteId &&
          msg.message.matchId === this.#droppedUpdate.matchId &&
          msg.message.revision === this.#droppedUpdate.revision
        )
          row.hinted = true;
        if (msg.type === "move-result") {
          const receivedAt = time();
          ackBytes += bytes(data);
          row.ackBytes = ackBytes;
          if (
            this.#sent?.row !== row ||
            msg.id !== this.#sent.id ||
            Object.keys(msg).length !== 3 ||
            !matchesResult(msg.result)
          )
            return;
          this.#sent = null;
          if (fault === "ack") {
            fault = null;
            row.dropped = true;
            event.stopImmediatePropagation();
            return;
          }
          row.replayed = msg.result.outcome === "already-applied";
          row.ack = receivedAt;
        }
        if (
          msg.channel === "matches" &&
          ["snapshot", "delta"].includes(msg.message.type)
        ) {
          row.receive ||= time();
          row.update = data;
          row.updateCount = ++updateCount;
          if (fault === "update") {
            fault = null;
            this.#droppedUpdate = msg.message.snapshot ?? msg.message;
            row.dropped = true;
            event.stopImmediatePropagation();
          }
        }
      });
    }
    override send(data: Parameters<WebSocket["send"]>[0]) {
      if (
        window.gameWelcome === this.#welcome &&
        typeof data === "string" &&
        data.startsWith("{")
      ) {
        const { type, id, command } = JSON.parse(data);
        if (type !== "move") return super.send(data);
        const row = window.delivery;
        row.send ||= time();
        if (
          typeof id === "string" &&
          /^[a-zA-Z0-9_-]{1,64}$/.test(id) &&
          trackCommand(row, command)
        ) {
          if (fault === "send" || (fault === "reload" && !beforeReload)) {
            fault = null;
            row.dropped = true;
            return;
          }
          this.#sent = { row, id };
        }
        super.send(data);
        recordUpload(row, "ws", data);
        return;
      }
      super.send(data);
    }
  };
  window.observeMove = (selector) => {
    if (document.querySelector(selector))
      throw Error("Expected an empty destination");
    const row = (window.delivery = reset());
    const observer = new MutationObserver(() => {
      if (!document.querySelector(selector)) return;
      observer.disconnect();
      requestAnimationFrame(() => {
        if (document.querySelector(selector)) row.visible = time();
      });
    });
    observer.observe(document.querySelector("#itemsLayer")!, {
      subtree: true,
      attributes: true,
      childList: true,
    });
  };
}

export class ExpectedUploads {
  private ws = 0;
  private http = 0;
  private upload = 0;

  add(row: Uploads, fault: Fault) {
    if (fault === "reload") {
      assert.equal(row.ws + row.http, 1, "Expected one restored move");
    } else {
      assert.equal(
        row.ws,
        Number(fault !== "send"),
        "Unexpected socket move count",
      );
      assert.equal(
        row.http,
        Number(fault === "send" || fault === "ack"),
        "Unexpected HTTP move count",
      );
    }
    this.ws += row.ws;
    this.http += row.http;
    this.upload += row.upload;
  }

  verify(totals: Uploads) {
    assert.equal(totals.ws, this.ws, "Unexpected cumulative socket move count");
    assert.equal(
      totals.http,
      this.http,
      "Unexpected cumulative HTTP move count",
    );
    assert.equal(
      totals.upload,
      this.upload,
      "Unexpected cumulative upload bytes",
    );
  }
}

type GameProtocol =
  typeof GAME_SOCKET_PROTOCOL | typeof ORDERED_GAME_SOCKET_PROTOCOL;
type Viewer = {
  page: Page;
  flipped: boolean;
  uploads: ExpectedUploads;
  protocol: GameProtocol;
};
type MoveUpdate = "delta" | "snapshot";
type Target = {
  site: string;
  api: string;
  fetcher: typeof fetch;
  expectedUpdate?: MoveUpdate;
  protocol?: GameProtocol;
  assets?: string | null;
  configurePage?(page: Page): Promise<void>;
};

async function startPage(
  browser: Browser,
  {
    site,
    api,
    assets,
    configurePage,
    protocol = ORDERED_GAME_SOCKET_PROTOCOL,
  }: Target,
  inviteId: string,
  viewer: BenchmarkParticipant,
  color: Color | null,
  fault: Fault,
): Promise<Viewer> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await configurePage?.(page);
  const scope = {
    loginUid: viewer.session.uid,
    inviteId,
    matchId: inviteId,
    playerId: viewer.session.uid,
  };
  await page.addInitScript(instrument, {
    actor: color
      ? { ...scope, journalKey: moveDeliveryStorageKey(scope) }
      : null,
    fault: color === (fault === "update" ? null : "white") ? fault : null,
    movePath: MATCH_MOVE_PATH,
    matchUrl: `${api}/invites/${inviteId}/matches/${inviteId}`,
    gameProtocol: protocol,
  });
  const seed = site + "/__manual-benchmark";
  await page.route(seed, (r) =>
    r.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  await page.goto(seed);
  await page.evaluate(
    (session) =>
      new Promise<void>((ok, fail) => {
        localStorage.setItem(
          "mons:data:v1:loginId",
          JSON.stringify(session.uid),
        );
        localStorage.setItem("mons:data:v1:isMuted", "true");
        localStorage.setItem(
          "mons:data:v1:preferredAssetsSet",
          JSON.stringify("Pixel"),
        );
        localStorage.setItem("mons:data:v1:animatedMonsEnabled", "false");
        const open = indexedDB.open("mons-link-sessions-v1", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("state");
        open.onerror = () => fail(Error("Could not open the session store"));
        open.onsuccess = () => {
          const db = open.result,
            tx = db.transaction("state", "readwrite");
          tx.objectStore("state").put(
            {
              generation: crypto.randomUUID(),
              revision: 1,
              initialized: true,
              session,
              revocations: [],
            },
            "current",
          );
          tx.oncomplete = () => {
            db.close();
            ok();
          };
          tx.onerror = () =>
            fail(Error("Could not initialize the session store"));
        };
      }),
    { uid: viewer.session.uid, ...viewer.creation },
  );
  if (assets)
    await page.route(site + "/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      const file = resolve(
        assets,
        path === "/" + inviteId ? "index.html" : "." + path,
      );
      if (!file.startsWith(assets + sep) || route.request().method() !== "GET")
        return route.abort();
      return route.fulfill({ path: file }).catch(() => route.abort());
    });
  await page.goto(site + "/" + inviteId, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    (player) =>
      (!player ||
        performance.getEntriesByName("main-game:interaction-ready").length >
          0) &&
      document.querySelector('#itemsLayer [data-asset-type="drainer"]') &&
      window.gameWelcome !== null,
    Boolean(color),
  );
  const { flipped, welcome } = await page.evaluate(() => {
    if (document.visibilityState !== "visible") throw Error("Hidden board");
    return {
      flipped:
        document
          .querySelector('#itemsLayer [data-asset-type="drainer"]')!
          .getAttribute("y") === "0",
      welcome: window.gameWelcome,
    };
  });
  assert(welcome, "Game socket closed during startup");
  const handshake = new GameSocketHandshake(inviteId, inviteId);
  for (const data of welcome) {
    const frame: unknown = JSON.parse(data);
    assert(
      isGameSocketMessage(frame, Buffer.byteLength(data)) &&
        handshake.accept(frame),
      "Invalid game socket welcome",
    );
    if (frame.channel === "matches" && frame.message.type === "snapshot")
      assert.equal(
        frame.message.schemaVersion,
        protocol === ORDERED_GAME_SOCKET_PROTOCOL ? 3 : 1,
        "Unexpected match welcome version",
      );
  }
  assert(handshake.complete, "Incomplete game socket welcome");
  return { page, flipped, uploads: new ExpectedUploads(), protocol };
}
type Path = { from: number; to: number; column: number };

function manaPath(game: Game): Path {
  const preview = game.preview([]);
  assert(preview.kind === "awaiting-start");
  const direction = game.activeColor === "black" ? -1 : 1;
  for (const position of preview.positions.toSorted(
    (a, b) => Math.abs(b.row - 5) - Math.abs(a.row - 5),
  )) {
    const { row, column } = position;
    if (![1, 2].includes((row - 5) * direction)) continue;
    const next = game.preview([{ kind: "position", position }]);
    if (
      next.kind === "awaiting-input" &&
      next.options.some(
        (o) =>
          o.action === "mana-move" &&
          o.input.position.column === column &&
          o.input.position.row === row + direction,
      )
    )
      return { from: row, to: row + direction, column };
  }
  throw Error("Missing legal mana move");
}

function* actions(game: Game, count: number) {
  const mana: Partial<Record<Color, Path>> = {};
  const drainer = {
    white: { from: 10, to: 9, column: 5 },
    black: { from: 0, to: 1, column: 5 },
  };
  let previous: Color | undefined;
  for (let i = 0; i < count; i++) {
    const color = game.activeColor;
    const isMana = !game.availableMoveCounts().monMoves;
    const path = isMana ? (mana[color] ??= manaPath(game)) : drainer[color];
    const { from, to, column } = path;
    const asset =
      (isMana ? "mana" : "drainer") + (color === "black" ? "B" : "");
    assert.equal(
      game.playFen(`l${from},${column};l${to},${column}`).kind,
      "complete",
    );
    yield {
      color,
      asset,
      from,
      to,
      column,
      select: isMana || previous !== color,
    };
    previous = color;
    path.from = to;
    path.to = from;
  }
}

function square(viewer: Viewer, x: number, y: number) {
  return `[x="${(viewer.flipped ? 10 - x : x) * 100}"][y="${(viewer.flipped ? 10 - y : y) * 100}"]`;
}

async function read(viewer: Viewer, sender = false) {
  await viewer.page.waitForFunction(
    (actor) =>
      window.delivery.visible > 0 &&
      window.delivery.receive > 0 &&
      (!actor || window.moveConfirmed()),
    sender,
  );
  return viewer.page.evaluate(() => window.delivery);
}

function verifySnapshots(snapshots: MatchSnapshots, expectRecovery: boolean) {
  assert.equal(
    snapshots.attempts,
    Number(expectRecovery),
    "Unexpected HTTP match snapshot attempt count",
  );
  if (expectRecovery)
    assert(
      snapshots.recoveryBytes > 0,
      "Expected a successful match snapshot after the revision hint",
    );
}

export function matchUpdateBytes(
  action: number,
  viewers: [MatchDelivery, MatchDelivery, ...MatchDelivery[]],
  recoveringSpectator?: MatchDelivery,
  expectedUpdate: MoveUpdate = "delta",
  protocol: GameProtocol = GAME_SOCKET_PROTOCOL,
) {
  for (const viewer of viewers) {
    verifySnapshots(viewer.snapshots, viewer === recoveringSpectator);
    const { update, updateCount, initialRevision } = viewer;
    assert(
      update && updateCount === action,
      "Expected one match update per action",
    );
    const frame: unknown = JSON.parse(update);
    assert(
      isGameSocketMessage(frame, Buffer.byteLength(update)) &&
        frame.channel === "matches" &&
        frame.message.type === expectedUpdate &&
        (frame.message.type === "snapshot"
          ? frame.message.snapshot.revision
          : frame.message.revision) ===
          initialRevision + action,
      `Expected a move ${expectedUpdate} for the next match revision`,
    );
    assert.equal(
      frame.message.schemaVersion,
      protocol === ORDERED_GAME_SOCKET_PROTOCOL
        ? 3
        : expectedUpdate === "snapshot"
          ? 1
          : 2,
      "Unexpected match update version",
    );
    assert(
      update === viewers[0].update,
      "Match update differs between viewers",
    );
  }
  return Buffer.byteLength(viewers[0].update);
}

async function verifyViewers(
  viewers: Viewer[],
  actions: number,
  recoveringSpectator?: Viewer,
) {
  const replyBytes = await Promise.all(
    viewers.map(async (viewer) => {
      const { connected, protocols, updateCount, snapshots, ackBytes, totals } =
        await viewer.page.evaluate(() => ({
          connected: window.gameWelcome !== null,
          protocols: window.gameProtocols,
          updateCount: window.delivery.updateCount,
          snapshots: window.delivery.snapshots,
          ackBytes: window.delivery.ackBytes,
          totals: window.delivery.totals,
        }));
      viewer.uploads.verify(totals);
      verifySnapshots(snapshots, viewer === recoveringSpectator);
      assert(connected, "Game socket closed during measurement");
      assert.deepEqual(
        protocols,
        [viewer.protocol],
        `Expected one ${viewer.protocol} connection per viewer. Reconnects and scheduled socket renewals invalidate the sample.`,
      );
      assert.equal(updateCount, actions, "Unexpected final match update count");
      return ackBytes;
    }),
  );
  return replyBytes.reduce((sum, bytes) => sum + bytes, 0);
}

function percentiles(values: number[]) {
  const ordered = values.toSorted((a, b) => a - b);
  const at = (p: number) =>
    Number(ordered[Math.ceil(p * ordered.length) - 1]!.toFixed(1));
  return { p50: at(0.5), p95: at(0.95) };
}

async function measure(
  game: Game,
  players: Record<Color, Viewer>,
  spectator: Viewer,
  count: number,
  fault: Fault,
  expectedUpdate: MoveUpdate = "delta",
) {
  const viewers = [players.white, players.black, spectator];
  const rows: (Pick<
    Frame,
    "ack" | "send" | "receive" | "upload" | "ws" | "http"
  > & {
    opponent: number;
    spectator: number;
    local: number;
    update: number;
  })[] = [];
  for (const { color, select, from, to, column, asset } of actions(
    game,
    count,
  )) {
    const actor = players[color];
    const opponent = players[color === "white" ? "black" : "white"];
    const cell = (y: number) =>
      actor.page.locator(".board-rect" + square(actor, column, y));
    if (select) await cell(from).click();
    const destination = (v: Viewer) =>
      `#itemsLayer [data-asset-type="${asset}"]` + square(v, column, to);
    await Promise.all(
      viewers.map((v) =>
        v.page.evaluate(
          (selector) => window.observeMove(selector),
          destination(v),
        ),
      ),
    );
    await cell(to).click();
    if (fault === "reload") {
      await actor.page.waitForFunction(() => window.delivery.dropped);
      const beforeReload = await actor.page.evaluate(() => {
        if (
          !Object.keys(sessionStorage).some((k) =>
            k.includes(":pending-moves:"),
          )
        )
          throw Error("Move was not persisted");
        return window.delivery;
      });
      verifySnapshots(beforeReload.snapshots, false);
      actor.uploads.verify(beforeReload.totals);
      await actor.page.reload({ waitUntil: "domcontentloaded" });
      await actor.page.waitForFunction(
        (selector) =>
          document.querySelector(selector) && window.moveConfirmed(),
        destination(actor),
      );
      const restored = await actor.page.evaluate(() => window.delivery);
      verifySnapshots(restored.snapshots, false);
      assert.equal(
        restored.command,
        beforeReload.command,
        "Restored command changed",
      );
      actor.uploads.add(restored, fault);
      matchUpdateBytes(
        1,
        await Promise.all([read(opponent), read(spectator)]),
        undefined,
        expectedUpdate,
        actor.protocol,
      );
      await verifyViewers([opponent, spectator], 1);
      const final = await actor.page.evaluate(() => window.delivery);
      actor.uploads.verify(final.totals);
      verifySnapshots(final.snapshots, false);
      return {
        actions: 1,
        restored: true,
        ws: restored.ws,
        http: restored.http,
      };
    }
    if (fault === "update") spectator.page.setDefaultTimeout(45_000);
    const [local, remote, watch] = await Promise.all([
      read(actor, true),
      read(opponent),
      read(spectator),
    ]);
    assert(
      local.click > 0 &&
        local.send >= local.click &&
        [local, remote, watch].every((row) => row.receive >= local.click),
    );
    const update = matchUpdateBytes(
      rows.length + 1,
      [local, remote, watch],
      fault === "update" ? watch : undefined,
      expectedUpdate,
      actor.protocol,
    );
    const dropped = rows.length === 0 ? fault : null;
    actor.uploads.add(local, dropped);
    actor.uploads.verify(local.totals);
    opponent.uploads.verify(remote.totals);
    spectator.uploads.verify(watch.totals);
    if (fault === "update") {
      assert.equal(watch.dropped, true);
      assert.equal(watch.hinted, true);
      await verifyViewers(viewers, 1, spectator);
      return {
        actions: 1,
        spectatorRecoveredMs: watch.visible - local.click,
        snapshots: watch.snapshots.attempts,
        uploadBytes: local.upload,
        updateBytes: update,
        recoveryBytes: watch.snapshots.recoveryBytes,
      };
    }
    assert.equal(local.dropped, Boolean(dropped));
    assert.equal(local.replayed, dropped === "ack", "Unexpected move replay");
    rows.push({
      opponent: remote.visible - local.click,
      spectator: watch.visible - local.click,
      local: local.visible - local.click,
      ack: local.ack - local.click,
      send: local.send - local.click,
      receive: remote.receive - local.click,
      upload: local.upload,
      update,
      ws: local.ws,
      http: local.http,
    });
  }
  const socketReplies = await verifyViewers(viewers, rows.length);
  type Key = keyof (typeof rows)[number];
  const total = (key: Key) => rows.reduce((sum, row) => sum + row[key], 0);
  const timing = (key: Key) => percentiles(rows.map((r) => r[key]));
  return {
    variant: game.variant,
    actions: rows.length,
    ws: total("ws"),
    http: total("http"),
    milliseconds: {
      opponent: timing("opponent"),
      spectator: timing("spectator"),
      local: timing("local"),
      ack: timing("ack"),
      send: timing("send"),
      receive: timing("receive"),
    },
    jsonBytes: {
      upload: total("upload"),
      matchPerViewer: total("update"),
      socketReplies,
      lastUpload: rows.at(-1)!.upload,
      lastUpdate: rows.at(-1)!.update,
    },
  };
}

export type MultiplayerRound = {
  inviteId: string;
  white: Page;
  black: Page;
  spectator: Page;
  whiteUid: string;
  blackUid: string;
};

export async function runMultiplayer(
  browser: Browser,
  target: Target,
  count: number,
  fault: Fault,
  afterMoves?: (round: MultiplayerRound) => Promise<void>,
) {
  try {
    return await withBenchmarkSeries(
      target.fetcher,
      async (host, guest, spectator, inviteId) => {
        const match = await readBenchmarkMatch(target.fetcher, host, inviteId);
        const game = Game.fromFen(match.fen);
        assert(game);
        const hostWhite = match.color === "white";
        const open = (viewer: BenchmarkParticipant, color: Color | null) =>
          startPage(browser, target, inviteId, viewer, color, fault);
        try {
          const [white, black, watch] = await Promise.all([
            open(hostWhite ? host : guest, "white"),
            open(hostWhite ? guest : host, "black"),
            open(spectator, null),
          ]);
          const result = await measure(
            game,
            { white, black },
            watch,
            count,
            fault,
            target.expectedUpdate,
          );
          await afterMoves?.({
            inviteId,
            white: white.page,
            black: black.page,
            spectator: watch.page,
            whiteUid: (hostWhite ? host : guest).session.uid,
            blackUid: (hostWhite ? guest : host).session.uid,
          });
          return result;
        } finally {
          await browser.close();
        }
      },
    );
  } finally {
    if (browser.isConnected()) await browser.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      production: { type: "boolean" },
      v2: { type: "boolean" },
      candidate: { type: "boolean" },
      actions: { type: "string" },
      "drop-send": { type: "boolean" },
      "drop-ack": { type: "boolean" },
      "drop-update": { type: "boolean" },
      reload: { type: "boolean" },
    },
  });
  const fault = values["drop-send"]
    ? "send"
    : values["drop-ack"]
      ? "ack"
      : values["drop-update"]
        ? "update"
        : values.reload
          ? "reload"
          : null;
  const single = fault === "reload" || fault === "update";
  const count = Number(
    values.actions ?? (single ? 1 : fault ? 2 : fixtureLength),
  );
  assert(
    Boolean(values.production) !== Boolean(values.candidate) &&
      [
        values["drop-send"],
        values["drop-ack"],
        values["drop-update"],
        values.reload,
      ].filter(Boolean).length <= 1 &&
      (!single || count === 1) &&
      Number.isInteger(count) &&
      count > 0 &&
      count <= fixtureLength,
    "Choose --production or --candidate, optionally --v2, --actions 1..105 and one of --drop-send, --drop-ack, --drop-update or --reload",
  );
  const assets = values.candidate ? await candidateAssets() : null;
  const result = await runMultiplayer(
    await chromium.launch({ headless: true }),
    {
      site: benchmarkSite,
      api: benchmarkApi,
      fetcher: fetch,
      assets,
      protocol: values.v2 ? GAME_SOCKET_PROTOCOL : ORDERED_GAME_SOCKET_PROTOCOL,
    },
    count,
    fault,
  );
  console.log(
    JSON.stringify(
      { frontend: assets ? "candidate" : "production", fault, ...result },
      null,
      2,
    ),
  );
}
