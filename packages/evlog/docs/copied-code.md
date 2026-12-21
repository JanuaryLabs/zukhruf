# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## Tests in two places

**`serve`: a Hono app over a fresh config that extends `serverPreset()`, with its own capture drain, given to `initLogger()`.**

- Places: `src/server-preset.test.ts` and `src/hono/request-logging.test.ts` (#6717).
- Same: the config (`extends: serverPreset()`, `service: 'api'`, `silent: true`, one `drainPlugin('capture')` that pushes each event), the call to `initLogger(toLoggerConfig(config))`, and the return of the app and its events.
- Changed: the middleware each file tests. `server-preset.test.ts` mounts evlog's own `evlog(toMiddlewareOptions(config))`, so the preset is proven without this package's Hono parts; `request-logging.test.ts` mounts `contextStorage()` and `requestLogging(config)`, and takes the routes to `exclude`.
- Not counted: the `serve` of `src/remote-sink.test.ts`, `src/better-auth/better-auth.test.ts` and `src/hono/client-logs.test.ts`, which build other apps (a sink, better-auth's handler, the client route with no `initLogger()`).
- Rule: mirror every fix in both copies and name both files in the commit. Extract at a third test file that mounts a middleware over the same config.

## Code copied from evlog

**The client-error rule: an error with a 4xx status is not an issue.**

- Source: evlog 2.40.1 `dist/adapters/sentry.mjs:81-89` (`getErrorRecord`, `isClientError`), with the level check of l.453. evlog does not export it.
- Copy: `src/sentry/sentry-issues-drain.ts` `isClientError` and `isIssue` (ADR 0011).
- Same: the status is `error.status`, then `error.statusCode`, then the event's `status`, and 400-499 is a client error; only `error` and `fatal` events are issues.
- Changed: nothing.
- Rule: mirror each change of evlog's rule. Delete the copy when evlog can send issues without logs, or exports the rule.

## A helper copied from another package

**`isRecord`: a value that is an object and not `null`, as a `Record<string, unknown>`.**

- Places: `packages/eslint/src/unknown-values.ts` and `packages/evlog/src/sentry/sentry-issues-drain.ts`.
- Same: the three lines. evlog's `isPlainObject` of `evlog/toolkit` is not the same test: it refuses an object whose prototype is not `Object.prototype`, and evlog's client-error rule takes any object.
- Rule: a three-line helper in two packages of different dependencies stays copied; extract it at a third package that needs it.
