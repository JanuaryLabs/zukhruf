# Request logging is one middleware that reads the request through Hono's context storage

Amended on 2026-12-29 by [ADR 0015](./0015-the-route-template-stands-for-the-address-of-a-request.md): `path` shows the route template, not the address.

Amended on 2026-12-29 (#11950): `clientLogs()` drops `audit` and each key that starts with `_` from a client's event, because evlog's `emit()` keeps an event that has them whatever the sampling says, and it keeps the client's `durationMs` and `duration`. `requestLogging()` gives evlog an `enrich` that does nothing when the config has none, so the event of a `log.fork()` reaches the sink plugins.

Amended on 2026-12-17 (#6717) when unit 4 was built: `clientLogs({ config, budget, clock })` takes the app's evlog config, as `requestLogging(config)` does, and reads no process-wide plugin state (Ezz); its body is evlog/http's batch, an array of `{ event }`. Hono 5 resets the route index when `next()` returns (honojs/hono#4424), and its `routePath(c, -1)` names the last matched route, not the one that answered, so the route is recorded at the first write of `c.res` (Ezz). An incoming `x-request-id` that fails Hono's own check (at most 255 characters of `[\w\-=]`) is replaced by a fresh id on the response and on the wide event.

Status: Accepted 2026-12-17 (backlog #6717).

Decision-makers: Ezz on one middleware ("One middleware", 2026-12-17) and on Hono's context storage ("always assume that we use context storage from Hono", 2026-12-17); the zukhruf session of 2026-12-17 on the rest.

A request needs four steps in one order: evlog's middleware, then Hono's `requestId()` that echoes evlog's id, then the route template after the handler, then 499 for a request that the client left. Meddit registers them as separate middleware in that order (`apps/backend/src/app.ts:38-62`); the template registers its own request id instead (`packages/nx/src/generators/node-app/files.ts:221-242`). An evlog plugin cannot do these steps: its request context holds only the method, the path, the request id and the headers, never the Hono `Context` (`dist/audit-*.d.mts:5-14`), so it cannot call `routePath()` or set a response header.

## Decision

`requestLogging(config)` of `@zukhruf/evlog/hono` is one middleware that runs the four steps in the fixed order. The app registers `contextStorage()` before it. Every Hono part of the package reads the request with `getContext()` or `tryGetContext()` and takes no `Context` parameter: `wideEventRoute()`, `nameAuthOperation()` and the route template.

`clientLogs({ budget, clock })` is a Hono route on the contract of evlog's Nuxt ingest route (`runtime/server/routes/_evlog/ingest.post.mjs`): a same-origin check, a payload check, `source: 'client'` on each event, and the `onClientLog` hook of each plugin, plus an event budget for each time window. evlog has no ingest route for Hono.

## Considered Options

- **Separate exports (`routeTemplate()`, `evlogRequestId`), ordered by the preset.** An app can register them in the wrong order, or leave one out.
- **A `Context` parameter on each Hono function.** Every app registers Hono's context storage, so the parameter only adds a way to pass the wrong context.

## Consequences

- An app's `onError` never logs the error: evlog's middleware logs `c.error` (`dist/hono/index.mjs:55`).
- An excluded route still gets evlog's no-op logger (`dist/hono/index.mjs:48-50`), so the type of `log` is required, not optional.

## Confirmation

- Meddit `apps/backend/src/app.ts:38-62, 170-176`; `apps/backend/src/auth.ts:160-171` (`tryGetContext()`).
- ASP.NET Core `UseHttpLogging()` and Serilog `UseSerilogRequestLogging()`: one call for request logging.
