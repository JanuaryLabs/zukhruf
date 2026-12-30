import { stripVTControlCharacters } from 'node:util';

import {
  GatewayAuthenticationError,
  GatewayError,
  GatewayResponseError,
} from '@ai-sdk/gateway';
import {
  AISDKError,
  APICallError,
  EmptyResponseBodyError,
  LoadAPIKeyError,
  LoadSettingError,
  NoSuchModelError,
  TypeValidationError,
} from '@ai-sdk/provider';
import { RetryError, StreamProviderError } from 'ai';

import { redactSecrets } from '@zukhruf/errors';

import { errors } from './errors.ts';

/**
 * Why a model call failed, for the person who reads it. It does not say whether
 * to retry or to start another route (ADR 0030).
 */
export type ModelCallFailure =
  /** The host gave no key or no setting. */
  | { readonly kind: 'not-configured' }
  /** The provider object has no model of this id. */
  | { readonly kind: 'no-such-model'; readonly modelId: string }
  /**
   * The provider answered with an error. Its HTTP status is 400 or more. It is
   * undefined when the provider sent the error inside its stream and gave none,
   * or in the body of an answer with a 2xx status.
   */
  | { readonly kind: 'refused'; readonly statusCode: number | undefined }
  /** No answer came, or it broke off: the network, a timeout, or an empty response. */
  | { readonly kind: 'no-answer' };

/**
 * A model call that failed in a way that a person can fix: a key, a quota, a
 * model name, the network. `report` of `@zukhruf/errors` gives its message,
 * which holds the status and the provider's own words. The constructor writes
 * it from the failure and those words: it masks the known key shapes, removes
 * terminal codes and makes it one line of at most 400 characters. A key of
 * another shape stays in it. The error keeps no `cause`: the AI SDK's error
 * holds the request, the response and their headers, and a printer that walks
 * the causes would print them.
 */
export class ModelCallError extends Error {
  override readonly name = 'ModelCallError';

  static {
    errors.brandOperational(this, 'ModelCallError');
  }

  readonly failure: ModelCallFailure;

  /** `words` is what the provider or the AI SDK said, empty when it said nothing. */
  constructor(failure: ModelCallFailure, words: string) {
    super(printable(sentence(failure, words)));
    this.failure = failure;
  }
}

function sentence(failure: ModelCallFailure, words: string): string {
  const what = opening(failure);
  if (what === undefined) return words;
  return printable(words) === '' ? what : `${what}: ${words}`;
}

/** What failed, or undefined for a failure that the words alone say. */
function opening(failure: ModelCallFailure): string | undefined {
  switch (failure.kind) {
    case 'not-configured':
    case 'no-such-model':
      return undefined;
    case 'refused':
      return failure.statusCode === undefined
        ? 'The provider refused the model call'
        : `The model call failed with HTTP ${failure.statusCode}`;
    case 'no-answer':
      return 'The model call got no answer';
  }
}

/**
 * Gives the `ModelCallError` of what a call of `ai` threw, or undefined when it
 * is no failed model call: a bug, an answer that the SDK cannot use, an abort.
 *
 * Use it outside the call: `throw modelCallError(error) ?? error`. Inside, in a
 * middleware, it stops the retries of the AI SDK, which send only its own
 * errors again (ADR 0030).
 */
export function modelCallError(error: unknown): ModelCallError | undefined {
  if (error instanceof ModelCallError) return error;
  // The reason does not say what failed: `maxRetriesExceeded` also ends a call
  // whose last attempt threw a TypeError.
  if (RetryError.isInstance(error)) return modelCallError(error.lastError);
  if (LoadAPIKeyError.isInstance(error) || LoadSettingError.isInstance(error))
    return new ModelCallError({ kind: 'not-configured' }, error.message);
  if (NoSuchModelError.isInstance(error))
    return new ModelCallError(
      { kind: 'no-such-model', modelId: error.modelId },
      error.message,
    );
  if (GatewayError.isInstance(error)) return gatewayCallError(error);
  if (isReplacedGatewayError(error)) return gatewayNotConfigured();
  // The provider reported it, so it did answer, also when it gave no status.
  if (StreamProviderError.isInstance(error))
    return refused(error.statusCode, error);
  if (APICallError.isInstance(error)) {
    const { statusCode } = error;
    if (statusCode === undefined)
      return noAnswer(hasNoReason(error) ? withReason(error) : error);
    if (isOwnTimeout(error)) return noAnswer(error);
    if (statusCode >= 400) return refused(statusCode, error);
    // The status came, and the body did not, or the connection broke in it.
    if (
      error.isRetryable ||
      error.responseBody === '' ||
      EmptyResponseBodyError.isInstance(error.cause)
    )
      return noAnswer(error);
    if (statusCode >= 300) return undefined;
    // OpenRouter can send its error with a 200. Only an error object that the
    // provider sent is in `data`: an answer that the SDK cannot read sets none.
    return error.data === undefined
      ? refusedInBody(error)
      : refused(undefined, error);
  }
  return isBareFetchFailure(error) ? noAnswer(error) : undefined;
}

// `handleFetchError` of @ai-sdk/provider-utils 5.0.99 gives a fetch error with one of these codes back raw.
const UNREACHED = new Set<unknown>([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

/**
 * The `fetch` of Bun throws a `TypeError` that has the code itself, where Node
 * puts it in the cause. The lost database of a cache has the same codes on a
 * plain `Error`, and that is no failed model call.
 */
function isBareFetchFailure(error: unknown): error is TypeError {
  return error instanceof TypeError && UNREACHED.has(field(error, 'code'));
}

/**
 * The refusal in a 2xx body that a provider package did not look at, as the
 * embedding models of OpenRouter and of `@ai-sdk/openai-compatible` do not. The
 * body then fails their schema, and the AI SDK keeps it, parsed, in the cause.
 */
function refusedInBody({ cause }: APICallError): ModelCallError | undefined {
  if (!TypeValidationError.isInstance(cause)) return undefined;
  const answer = field(cause.value, 'error');
  // An answer that is no error can hold `error: null` or an empty object.
  const isError =
    typeof answer === 'object' && answer !== null
      ? Object.keys(answer).length > 0
      : Boolean(answer);
  if (!isError) return undefined;
  const words = typeof answer === 'string' ? answer : field(answer, 'message');
  return refused(undefined, {
    message: typeof words === 'string' ? words : '',
  });
}

/**
 * The AI SDK ends its "Cannot connect to API: " with the message of the cause
 * (`handleFetchError` of `@ai-sdk/provider-utils`), also when that is empty.
 */
function hasNoReason({ cause }: APICallError): boolean {
  return Error.isError(cause) && cause.message === '';
}

/**
 * Node tries each address of a host, and its AggregateError for all of them has
 * no message. The words of its members name the code, the address and the port.
 */
function withReason({ message, cause }: APICallError): ProviderError {
  if (cause instanceof AggregateError) {
    const tried = cause.errors.map((each) => field(each, 'message'));
    return { message: `${message}${tried.join(', ')}` };
  }
  const code = field(cause, 'code');
  const reason = typeof code === 'string' ? code : 'no reason given';
  return { message: `${message}${reason}` };
}

/**
 * The timeout middlewares of this package give a 408, so that the AI SDK sends
 * the call again, and no server sent it. Their cause is the signal's reason.
 */
function isOwnTimeout({ statusCode, cause }: APICallError): boolean {
  return (
    statusCode === 408 && Error.isError(cause) && cause.name === 'TimeoutError'
  );
}

/**
 * The gateway gives each failure a status, also one that no server sent: 401
 * with no key, 408 for a timeout of its own, 500 for a lost network and for a
 * bug in `fetch`. Its cause says which. A 401 whose cause is no answer of the
 * server comes from the search for the key: no key, or whatever the host's own
 * `apiKey` function threw.
 */
function gatewayCallError(error: GatewayError): ModelCallError | undefined {
  if (GatewayResponseError.isInstance(error))
    return modelCallError(error.cause);
  if (
    GatewayAuthenticationError.isInstance(error) &&
    error.cause !== undefined &&
    !APICallError.isInstance(error.cause)
  ) {
    return isMissingGatewayKey(error.cause)
      ? gatewayNotConfigured()
      : modelCallError(error.cause);
  }
  // @ai-sdk/gateway does not export this class.
  if (error.name === 'GatewayTimeoutError') return noAnswer(error);
  // A server can answer 2xx with an error, which the cause holds.
  return error.statusCode >= 400
    ? refused(error.statusCode, error)
    : modelCallError(error.cause);
}

function isMissingGatewayKey(cause: unknown): boolean {
  return (
    LoadAPIKeyError.isInstance(cause) ||
    // Of @vercel/oidc, which @ai-sdk/gateway does not export.
    (Error.isError(cause) && cause.name === 'VercelOidcTokenError')
  );
}

/**
 * `generateText` and its siblings replace a GatewayAuthenticationError by a
 * plain error, in production by an AISDKError, with no marker, status or cause
 * (`wrapGatewayError` of `ai`), so only the name is left.
 */
function isReplacedGatewayError(error: unknown): boolean {
  return (
    Error.isError(error) &&
    (error.name === 'GatewayAuthenticationError' ||
      (error.name === 'GatewayError' && AISDKError.isInstance(error)))
  );
}

function gatewayNotConfigured(): ModelCallError {
  return new ModelCallError(
    { kind: 'not-configured' },
    'The AI Gateway got no valid key: set the AI_GATEWAY_API_KEY environment variable.',
  );
}

/** What an error of the AI SDK says, and where it can hold a response body. */
type ProviderError = {
  readonly message: string;
  readonly data?: unknown;
  readonly responseBody?: string | undefined;
};

function refused(
  statusCode: number | undefined,
  error: ProviderError,
): ModelCallError {
  return new ModelCallError(
    { kind: 'refused', statusCode },
    providerWords(error),
  );
}

function noAnswer(error: ProviderError): ModelCallError {
  return new ModelCallError({ kind: 'no-answer' }, providerWords(error));
}

/**
 * The provider's words, and never a response body in their place. The provider
 * of OpenRouter puts `metadata.raw`, the body of its upstream, in the message
 * when that is not JSON. A short reason stays; for any other body the `message`
 * field beside it, which is OpenRouter's own, takes its place.
 */
function providerWords({ message, data, responseBody }: ProviderError): string {
  const answer = field(data, 'error');
  const raw = field(field(answer, 'metadata'), 'raw');
  const ownMessage = field(answer, 'message');
  const replacement = typeof ownMessage === 'string' ? ownMessage : '';
  const words =
    typeof raw === 'string' && raw !== '' && !isShortReason(raw)
      ? message.replace(raw, () => replacement)
      : message;
  const isBody =
    (responseBody !== undefined &&
      responseBody !== '' &&
      words.includes(responseBody)) ||
    /<(?:!doctype|html|head|body)\b/i.test(words);
  return isBody ? '' : words;
}

const REASON_LIMIT = 200;

/** One line of plain text: no page, and no JSON. */
function isShortReason(raw: string): boolean {
  const text = raw.trim();
  return text.length <= REASON_LIMIT && !/[\r\n<]|^[{[]/.test(text);
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

/**
 * A key with no brand and no label: a run of 32 or more letters and digits with
 * a digit, but not a request id, which a provider asks the person to quote. It
 * is not a shape of `redactSecrets`, as in a stack text it is most often a hash
 * or a name (ADR 0030).
 */
const BARE_KEY =
  /(?<![a-z0-9]|\breq_|\brequest id:? )(?=[a-z]*\d)[a-z0-9]{32,}/gi;

/**
 * What `stripVTControlCharacters` leaves and a terminal still obeys: a control
 * character outside a sequence that it knows, and the explicit direction
 * controls, which show text in another order (CVE-2021-42574). White space is
 * not here, because it becomes a space.
 */
const CONTROLS = /[[\p{Cc}--\s]\u202A-\u202E\u2066-\u2069]/gv;

const MESSAGE_LIMIT = 400;

/**
 * More than 400 printed characters need, each in its own 24-bit colour. The
 * rest is not read, because `stripVTControlCharacters` takes quadratic time on
 * commands with no end.
 */
const READ_LIMIT = 10_000;

/**
 * One line with no key and no terminal code. The codes go first, because one
 * inside a key hides it from the mask. The spaces go next, so the mask reads at
 * most one in a row, and the cut comes last, because a cut key has no known
 * shape.
 */
function printable(message: string): string {
  const clean = stripVTControlCharacters(message.slice(0, READ_LIMIT))
    .replace(CONTROLS, '')
    .replace(/\s+/g, ' ')
    .trim();
  const line = redactSecrets(clean).replace(BARE_KEY, '[redacted]');
  return line.length > MESSAGE_LIMIT
    ? `${line.slice(0, MESSAGE_LIMIT - 1)}…`
    : line;
}
