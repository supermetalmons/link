# Shared browser and backend rules

`@mons/shared` is the canonical home for deterministic, side-effect-free rules
used by the React browser app, the Cloudflare API Worker, and portable backend
modules.

Edit TypeScript in `cloud/runtime/src/shared/`. Vite resolves the public
subpaths in this package's export map to those sources for both the
frontend and the API Worker.

Root `npm ci`, `npm run check:runtime`, and the package's `prepack` hook build
the CommonJS modules and declarations used by Node. Git ignores both outputs.
Run `npm run generate:runtime` from the repository root to refresh them before
running a Node script directly.

Keep shared modules:

- checked TypeScript compiled to browser-safe CommonJS and declarations;
- free of DOM, storage, network, and process-specific behavior;
- split into direct subpath imports such as `@mons/shared/mining`;
- explicit about policy differences, such as local versus UTC mining dates or
  strict client versus tolerant server normalization.

React state, Worker bindings and queues, database transactions, persistence,
logging, and other I/O stay in their runtime adapters. When a rule is needed by
multiple runtimes, add it here first and make each runtime delegate to it.
