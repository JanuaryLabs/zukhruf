import type { AuditableLogger } from 'evlog';
import { createMiddlewareLogger } from 'evlog/toolkit';
import { createLoggerStorage } from 'evlog/toolkit/storage';

// The id of evlog's Hono storage (dist/hono/index.mjs:5): evlog shares one
// AsyncLocalStorage per id (globalRegistry getSharedStorage), so useLogger()
// of evlog/hono returns this logger inside the work, as it does in a request.
const { storage } = createLoggerStorage('withWideEvent() work.', 'evlog:hono');

// createMiddlewareLogger() needs a method and a path, and every sink names an
// event by them, as evlog's own eve integration names a turn (eve/index.mjs:516).
// The work is no HTTP request: INTERNAL is OpenTelemetry's span kind for work
// that serves no remote caller, and the path is the name of the work (ADR 0005).
export async function withWideEvent<T>(
  name: string,
  work: (log: AuditableLogger) => Promise<T>,
): Promise<T> {
  const { logger, finish } = createMiddlewareLogger({
    method: 'INTERNAL',
    path: name,
  });
  let result: T;
  try {
    result = await storage.run(logger, () => work(logger));
  } catch (error) {
    await finish({
      error: Error.isError(error) ? error : new Error(String(error)),
    });
    throw error;
  }
  await finish();
  return result;
}
