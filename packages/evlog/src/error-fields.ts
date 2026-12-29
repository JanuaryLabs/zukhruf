import { definePlugin } from 'evlog';

// evlog's serializer keeps a fixed list of keys (serialize-error-*.mjs:5-16),
// and an enricher never sees the original error, so the error's own fields are
// copied while the error is still live (ADR 0010, until evlog keeps them). As
// Sentry's extraErrorData (extraerrordata.js:57) and winston's errors format
// (logform errors.js:33) do, the copy reads each own enumerable key, whatever
// library threw the error.

// Sentry's linkedErrors follows 5 causes (linkederrors.js:6). The bound also
// ends a cyclic chain, where evlog writes `[Circular]` over the deeper copies.
const CAUSE_DEPTH = 5;

// evlog serializes `cause` itself, and keeps `data` and `internal` only when
// the error's own toJSON shows them (serialize-error-*.mjs:24-28).
const DECIDED_BY_EVLOG = new Set(['cause', 'data', 'internal']);

type Scalar = string | number | boolean;
interface ErrorFields {
  [key: string]: Scalar | Scalar[] | ErrorFields | ErrorFields[];
}

function scalar(value: unknown): Scalar | undefined {
  switch (typeof value) {
    case 'string':
    case 'number':
    case 'boolean':
      return value;
    case 'bigint':
      return value.toString();
    default:
      return undefined;
  }
}

// A field leaves as a scalar or an array of scalars, as RemoteSink's
// AllowedFields lets a field leave: an object can hold a socket, a connection
// or a request, and a function is no data.
function field(value: unknown): Scalar | Scalar[] | undefined {
  if (!Array.isArray(value)) return scalar(value);
  const items: Scalar[] = [];
  for (const item of value) {
    const kept = scalar(item);
    if (kept === undefined) return undefined;
    items.push(kept);
  }
  return items;
}

// The value of a data property only: a getter is not run, as it can throw.
function scalarFields(error: Error): ErrorFields {
  const fields: ErrorFields = {};
  for (const key of Object.keys(error)) {
    if (DECIDED_BY_EVLOG.has(key)) continue;
    const value = field(Object.getOwnPropertyDescriptor(error, key)?.value);
    if (value !== undefined) fields[key] = value;
  }
  return fields;
}

function member(error: unknown): ErrorFields {
  if (!Error.isError(error)) return { message: String(error) };
  return { ...scalarFields(error), name: error.name, message: error.message };
}

function errorFields(error: Error, depth: number): ErrorFields {
  const fields = scalarFields(error);
  // The members of an AggregateError are not enumerable, so they are read by name.
  if (error instanceof AggregateError) {
    fields.errors = error.errors.map(member);
  }
  if (depth < CAUSE_DEPTH && Error.isError(error.cause)) {
    const cause = errorFields(error.cause, depth + 1);
    if (Object.keys(cause).length > 0) fields.cause = cause;
  }
  return fields;
}

// The context methods of a request logger, beside set() and error().
const LEVELS = ['trace', 'debug', 'info', 'warn', 'fatal'] as const;

// evlog 2.41.0 merges an error into the `error` that the event already holds
// (mergeInto), so a second one kept the fields of the first and doubled its
// arrays. Each error starts from an empty `error` here, and its own fields go
// in before evlog merges its name, message, stack, code and cause over them.
// Redaction runs after, over the whole event.
export const errorFieldsPlugin = definePlugin({
  name: 'error-fields',
  extendLogger(logger) {
    const set = logger.set.bind(logger);
    const logError = logger.error.bind(logger);

    // mergeInto() skips undefined and null and merges an object, so only a
    // scalar takes the place of the earlier error. With no earlier error
    // nothing is set, as set() warns when the event was already emitted.
    const dropEarlierError = () => {
      if (logger.getContext().error !== undefined) set({ error: '' });
    };
    const startError = (context?: Record<string, unknown>) => {
      const error = context?.error;
      if (!Error.isError(error)) return;
      dropEarlierError();
      set({ error: errorFields(error, 0) });
    };

    logger.set = (context) => {
      startError(context);
      set(context);
    };
    for (const level of LEVELS) {
      const write = logger[level].bind(logger);
      logger[level] = (message, context) => {
        startError(context);
        write(message, context);
      };
    }
    logger.error = (error, context) => {
      const given: unknown = context?.error;
      const beside =
        typeof given === 'object' &&
        !Array.isArray(given) &&
        !Error.isError(given)
          ? given
          : {};
      dropEarlierError();
      logError(error, {
        ...context,
        error: {
          ...beside,
          ...(Error.isError(error) ? errorFields(error, 0) : {}),
        },
      });
    };
  },
});
