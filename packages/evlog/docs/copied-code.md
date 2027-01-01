# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## Tests in two places

**`serve`: a Hono app over a fresh config that extends `serverPreset()`, with its own capture drain, given to `initLogger()`.**

- Places: `src/server-preset.test.ts` and `src/hono/request-logging.test.ts` (#6717).
- Same: the config (`extends: serverPreset()`, `service: 'api'`, `silent: true`, one `drainPlugin('capture')` that pushes each event), the call to `initLogger(toLoggerConfig(config))`, and the return of the app and its events.
- Changed: the middleware each file tests. `server-preset.test.ts` mounts evlog's own `evlog(toMiddlewareOptions(config))`, so the preset is proven without this package's Hono parts; `request-logging.test.ts` mounts `contextStorage()` and `requestLogging(config)`, and takes the routes to `exclude`.
- Not counted: the `serve` of `src/remote-sink.test.ts`, `src/better-auth/better-auth.test.ts` and `src/hono/client-logs.test.ts`, which build other apps (a sink, better-auth's handler, the client route with no `initLogger()`).
- Rule: mirror every fix in both copies and name both files in the commit. Extract at a third test file that mounts a middleware over the same config.

## Code in two places

**`summaryOfBareEvent`: the text of an event that is no request, its message, else its `event`.**

- Places: `src/google-cloud/cloud-logging-drain.ts` and `src/opentelemetry/send-events-to-opentelemetry.ts` (#12169).
- Same: the order of the two fields.
- Changed: with neither, Cloud Logging gets the name of the service, and an OpenTelemetry record has no body.
- Rule: mirror every fix in both copies and name both files in the commit. Extract at a third place that gives an event its text.
