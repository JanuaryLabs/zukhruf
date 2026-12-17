import { type EnrichContext, enricherPlugin } from 'evlog';

// The level follows the status, as the OpenTelemetry HTTP conventions say
// (ADR 0002): a 5xx is an error, returned or thrown; a thrown 4xx is a warning,
// though evlog's Hono middleware logs every error that onError handled at
// error; a returned 4xx keeps the level of its log calls. A 4xx keeps its
// error's name, message, status and cause, without the stack: the client sent
// it, so no line of the server is at fault. An enricher runs after emit and
// before the sinks, with a mutable event; an event of no request has no status.
function levelFromStatus(context: EnrichContext): void {
  const status = context.response?.status;
  if (status === undefined) return;
  const { event } = context;
  if (status >= 500) {
    event.level = 'error';
  } else if (status >= 400) {
    if (event.level === 'error') event.level = 'warn';
    if (typeof event.error === 'object' && event.error !== null) {
      Reflect.deleteProperty(event.error, 'stack');
    }
  }
}

export const levelFromStatusPlugin = enricherPlugin(
  'level-from-status',
  levelFromStatus,
);
