import type { AuditableLogger } from 'evlog';
import { createMiddlewareLogger, isPlainObject } from 'evlog/toolkit';
import { createLoggerStorage } from 'evlog/toolkit/storage';

// The id of evlog's Hono storage (dist/hono/index.mjs:5): evlog shares one
// AsyncLocalStorage per id (globalRegistry getSharedStorage), so useLogger()
// of evlog/hono returns this logger inside the work, as it does in a request.
const { storage } = createLoggerStorage('withWideEvent() work.', 'evlog:hono');

// The work answers no client, so a 4xx on its error is the answer of an upstream
// that it called. evlog's sinks take a 4xx in error.status or error.statusCode
// for a client's mistake (isClientError of evlog/sentry opens no issue for it),
// so it goes to error.response.status, where axios, ky and Octokit have it.
function moveUpstreamStatus(error: unknown): void {
  if (!isPlainObject(error)) return;
  const status = Number(error.status ?? error.statusCode);
  if (!(status >= 400 && status < 500)) return;
  delete error.status;
  delete error.statusCode;
  error.response = { status };
}

// createMiddlewareLogger() needs a method and a path, and every sink names an
// event by them, as evlog's own eve integration names a turn (eve/index.mjs:516).
// The work is no HTTP request: INTERNAL is OpenTelemetry's span kind for work
// that serves no remote caller, and the path is the name of the work (ADR 0005).
export async function withWideEvent<T>(
  name: string,
  work: (log: AuditableLogger) => Promise<T>,
): Promise<T> {
  let failure: { ownStatus: unknown } | undefined;
  const { logger, finish } = createMiddlewareLogger({
    method: 'INTERNAL',
    path: name,
    // evlog 2.41.0's finish() writes the status of the thrown error over the
    // event's own, so a status that the work set itself is put back.
    enrich({ event }) {
      if (failure === undefined) return;
      if (failure.ownStatus === undefined) delete event.status;
      else event.status = failure.ownStatus;
      moveUpstreamStatus(event.error);
    },
  });
  let result: T;
  try {
    result = await storage.run(logger, () => work(logger));
  } catch (error) {
    failure = { ownStatus: logger.getContext().status };
    await finish({ error });
    throw error;
  }
  await finish();
  return result;
}
