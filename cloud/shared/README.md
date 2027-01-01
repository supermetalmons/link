# Shared browser and backend rules

`@mons/shared` is the canonical home for deterministic, side-effect-free rules
used by the React browser app, the Cloudflare API Worker, and portable backend
modules.

Edit TypeScript in `cloud/shared/src/`. Node, Vite and the API Worker load
these sources directly through the workspace export map. Use explicit `.ts`
extensions for relative imports. Check both portable packages with
`npm run typecheck:runtime` from the repository root.

Shared modules follow these rules.

- browser-safe TypeScript with erasable types
- free of DOM, storage, network, and process-specific behavior
- split into direct subpath imports such as `@mons/shared/mining`
- explicit about policy differences, such as local versus UTC mining dates or
  strict client versus tolerant server normalization.

React state, Worker bindings and queues, database transactions, persistence,
logging, and other I/O stay in their runtime adapters. When a rule is needed by
multiple runtimes, add it here first and make each runtime delegate to it.
