import { definePlugin } from 'evlog';

// evlog's serializer keeps a fixed list of keys (serialize-error-*.mjs:5-16),
// and an enricher never sees the original error, so these keys of Node's fs,
// net and child-process errors are copied while the error is still live
// (ADR 0006, until evlog keeps them itself).
const NODE_ERROR_KEYS = [
  'errno',
  'syscall',
  'path',
  'exitCode',
  'signalName',
  'command',
] as const;

type Scalar = string | number;

function ownScalar(error: Error, key: string): Scalar | undefined {
  const value = Object.getOwnPropertyDescriptor(error, key)?.value;
  return typeof value === 'string' || typeof value === 'number'
    ? value
    : undefined;
}

function member(error: unknown): Record<string, Scalar> {
  if (!Error.isError(error)) return { message: String(error) };
  const code = ownScalar(error, 'code');
  return {
    name: error.name,
    message: error.message,
    ...(code !== undefined && { code }),
  };
}

function nodeKeys(error: Error): Record<string, unknown> | undefined {
  const keys: Record<string, unknown> = {};
  for (const key of NODE_ERROR_KEYS) {
    const value = ownScalar(error, key);
    if (value !== undefined) keys[key] = value;
  }
  if (error instanceof AggregateError) {
    keys.errors = error.errors.map(member);
  }
  return Object.keys(keys).length === 0 ? undefined : keys;
}

// logger.error() merges the serialized error into a plain-record `error` that
// the context already holds (audit-*.mjs:1464), so the keys given as the
// context's `error` land beside evlog's own name, message, stack and code, as
// pino-std-serializers keeps them on `err` (lib/err.js:24-37).
export const nodeErrorKeysPlugin = definePlugin({
  name: 'node-error-keys',
  extendLogger(logger) {
    const logError = logger.error.bind(logger);
    logger.error = (error, context) => {
      const keys = Error.isError(error) ? nodeKeys(error) : undefined;
      if (keys === undefined) {
        logError(error, context);
        return;
      }
      const own: unknown = context?.error;
      const merged =
        typeof own === 'object' && own !== null && !Array.isArray(own)
          ? { ...own, ...keys }
          : keys;
      logError(error, { ...context, error: merged });
    };
  },
});
