import {
  type TransportMakeRequestResponse,
  type TransportRequestExecutor,
  createEventEnvelope,
  createTransport,
  getEnvelopeEndpointWithUrlEncodedAuth,
  makeDsn,
} from '@sentry/core';
import type { WideEvent } from 'evlog';
import { toSentryErrorEvent } from 'evlog/sentry';
import {
  DrainDeliveryError,
  type DrainFn,
  EVLOG_VERSION,
  defineDrain,
  sendEncodedDrainRequest,
} from 'evlog/toolkit';

const sdk = { name: 'evlog', version: EVLOG_VERSION };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// A client error (a thrown 404, 401 or validation 400) is expected traffic,
// not an issue: evlog's rule, error.status, then error.statusCode, then the
// event's status (evlog sentry.mjs:81-89; docs/copied-code.md).
function isClientError(event: WideEvent): boolean {
  const error = isRecord(event.error) ? event.error : {};
  const status = Number(error.status ?? error.statusCode ?? event.status);
  return status >= 400 && status < 500;
}

function isIssue(event: WideEvent): boolean {
  return (
    (event.level === 'error' || event.level === 'fatal') &&
    !isClientError(event)
  );
}

function answer(
  status: number,
  headers: Headers,
): TransportMakeRequestResponse {
  return {
    statusCode: status,
    headers: {
      'x-sentry-rate-limits': headers.get('x-sentry-rate-limits'),
      'retry-after': headers.get('retry-after'),
    },
  };
}

// The request function of @sentry/core's transport, over evlog's HTTP POST
// (its timeout, its User-Agent) with no retry of its own: the transport reads
// the status and the rate-limit headers of each answer, so a refusal is an
// answer here. httpPost gives a refusal its status and headers together, and
// a timeout neither (evlog http.mjs:149-154, 162-165).
function postThroughEvlog(url: string): TransportRequestExecutor {
  return async ({ body }) => {
    const { promise, resolve } =
      Promise.withResolvers<TransportMakeRequestResponse>();
    try {
      await sendEncodedDrainRequest(
        {
          url,
          headers: { 'Content-Type': 'application/x-sentry-envelope' },
          // serializeEnvelope types its bytes over any buffer; fetch sends
          // only an ArrayBuffer's, so bytes are copied into one.
          body: typeof body === 'string' ? body : new Uint8Array(body),
        },
        {
          label: 'Sentry',
          source: 'sentry',
          retries: 0,
          onResponse: (response) => {
            resolve(answer(response.status, response.headers));
          },
        },
      );
      return await promise;
    } catch (error) {
      if (
        error instanceof DrainDeliveryError &&
        error.status !== undefined &&
        error.headers !== undefined
      )
        return answer(error.status, error.headers);
      throw error;
    }
  };
}

// Sends each `error` and `fatal` event without a 4xx status as one Sentry
// error event, made by evlog's toSentryErrorEvent(), and nothing else:
// evlog's createSentryDrain({ issues: true }) also sends every event as a
// Sentry log, and has no option to stop it, so this drain stays until evlog
// has one (ADR 0011).
//
// @sentry/core builds the envelope and sends it through its transport, which
// keeps Sentry's rate limits. As in Sentry's SDKs, an event is sent once: one
// that Sentry refuses or rate-limits, one the transport holds back while a
// limit lasts, and one whose request fails, is lost. The batch rejects at its
// end with their count, so the sink reports them as dropped.
export function createSentryIssuesDrain(options: { dsn: string }): DrainFn {
  const dsn = makeDsn(options.dsn);
  // makeDsn gives undefined for a string that is not a DSN (@sentry/core
  // utils/dsn.ts, cacheOrigin.js:2916-2920).
  if (dsn === undefined) throw new TypeError('Invalid Sentry DSN');
  const transport = createTransport(
    // Sentry's clients give their recorder of client reports here; this drain
    // sends none, and counts each loss from the answer of send().
    { recordDroppedEvent: () => undefined },
    postThroughEvlog(
      getEnvelopeEndpointWithUrlEncodedAuth(dsn, undefined, sdk),
    ),
  );
  return defineDrain({
    name: 'sentry-issues',
    resolve: () => ({ dsn: options.dsn }),
    send: async (events, config) => {
      const lost: string[] = [];
      for (const event of events.filter(isIssue)) {
        try {
          const { statusCode } = await transport.send(
            createEventEnvelope(toSentryErrorEvent(event, config), dsn, {
              sdk,
            }),
          );
          // The transport answers {} when it sends nothing: the error
          // category is rate-limited (@sentry/core transports/base.ts,
          // fetch.js:451-454).
          if (statusCode === undefined) lost.push('rate-limited');
          else if (statusCode < 200 || statusCode >= 300)
            lost.push(`status ${statusCode}`);
        } catch (error) {
          // A timeout, or fetch's TypeError when no answer came (evlog
          // http.mjs:101-104, 162-165).
          if (!(
            error instanceof DrainDeliveryError || error instanceof TypeError
          ))
            throw error;
          lost.push(error.message);
        }
      }
      if (lost.length > 0)
        throw new DrainDeliveryError(
          `Sentry did not take ${lost.length} error event(s): ${lost.join(', ')}`,
          { retryable: false, rejected: lost.length },
        );
    },
  });
}
