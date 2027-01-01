import assert from "node:assert/strict";
import path from "node:path";
import type { BrowserContextOptions, Page, Route } from "playwright";
import type { Plugin } from "vite";
import {
  createSharedViteBrowser,
  openTestContext,
} from "../browserViteServer.mjs";
import { createComponentResolver } from "./componentModules.ts";

type FixturePage = {
  route: string;
  harness: string;
  html?: string;
  replacements?: Record<string, string[]>;
};

type CaseOptions = {
  context?: BrowserContextOptions;
  setup?: (page: Page) => Promise<unknown>;
  externalRequest?: (route: Route) => Promise<void> | void;
  query?: URLSearchParams;
  timeout?: number;
};

const repository = path.resolve(import.meta.dirname, "../..");

export function componentPage({
  route,
  harness,
  html = '<div id="root"></div>',
  replacements = {},
}: FixturePage): Plugin {
  return {
    name: "component-fixture",
    enforce: "pre",
    configureServer(vite) {
      vite.middlewares.use((request, response, next) => {
        if (request.url?.split("?", 1)[0] !== route) return next();
        response.setHeader("Content-Type", "text/html");
        response.end(
          `${html}<script type="module" src="/test/fixtures/${harness}"></script>`,
        );
      });
    },
    resolveId: createComponentResolver(repository, replacements),
  };
}

export function createComponentFixture({
  ready,
  ...config
}: FixturePage & { ready: () => boolean }) {
  const acquire = createSharedViteBrowser({
    configFile: false,
    optimizeDeps: { entries: ["test/fixtures/" + config.harness] },
    plugins: [componentPage(config)],
  });

  return async (
    run: (page: Page) => Promise<void>,
    options: CaseOptions = {},
  ) => {
    const { browser, origin } = await acquire();
    await using context = await openTestContext(browser, options.context);
    context.setDefaultTimeout(options.timeout ?? 15_000);
    await context.route("**/*", (route) => {
      if (new URL(route.request().url()).origin === origin)
        return route.continue();
      return options.externalRequest
        ? options.externalRequest(route)
        : route.abort();
    });
    const page = await context.newPage();
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    const url = new URL(config.route, origin);
    if (options.query) url.search = options.query.toString();
    await options.setup?.(page);
    await page.goto(url.href, { waitUntil: "domcontentloaded" });
    if (errors.length) throw errors[0];
    await Promise.race([
      page.waitForFunction(ready, null, { polling: 50 }),
      page.waitForEvent("pageerror").then((error) => {
        throw error;
      }),
    ]);
    try {
      await run(page);
    } catch (error) {
      if (errors.length) throw new AggregateError([error, ...errors]);
      throw error;
    }
    assert.deepEqual(errors, []);
  };
}

export function serveCdnImage(route: Route) {
  if (new URL(route.request().url()).origin !== "https://cdn.lil.org")
    return route.abort();
  return route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="blue"/></svg>',
  });
}
