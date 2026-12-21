import { type EnrichContext, enricherPlugin } from 'evlog';

// The level follows the status, as the OpenTelemetry HTTP conventions say
// (ADR 0002): a 5xx is at least an error, returned or thrown, so a fatal event
// stays fatal; a 4xx at error is a warning, thrown or returned, since an
// enricher cannot tell the two apart (evlog's Hono middleware logs every error
// that onError handled at error).
// A 4xx keeps its error without the stack (its own fields and its causes',
// ADR 0010):
// the client sent it, so no line of the server is at fault. A unit of work of
// withWideEvent (method INTERNAL) answers no client, so its outcome is its
// level (ADR 0005), whatever status its error carries. An enricher runs after
// emit and before the sinks, with a mutable event; an event of no request has
// no status.
function levelFromStatus(context: EnrichContext): void {
  const status = context.response?.status;
  if (status === undefined || context.request?.method === 'INTERNAL') return;
  const { event } = context;
  if (status >= 500) {
    if (event.level !== 'fatal') event.level = 'error';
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
