import { AsyncLocalStorage } from 'node:async_hooks';

import { logger } from '@nx/devkit';

type Logger = typeof logger;

/** The levels of the logger of @nx/devkit. */
export type Level = keyof Logger;

/** The calls of each level that a scope logged, each call its arguments, in call order. */
export type Logs = { [L in Level]: Parameters<Logger[L]>[] };

const real: Logger = { ...logger };

const scopes = new AsyncLocalStorage<Logs>();

function dispatcher<L extends Level>(
  level: L,
): (...args: Parameters<Logger[L]>) => void {
  return (...args: Parameters<Logger[L]>) => {
    const logs = scopes.getStore();
    if (logs) logs[level].push(args);
    else Reflect.apply(real[level], logger, args);
  };
}

Object.assign(logger, {
  warn: dispatcher('warn'),
  error: dispatcher('error'),
  info: dispatcher('info'),
  log: dispatcher('log'),
  debug: dispatcher('debug'),
  fatal: dispatcher('fatal'),
  verbose: dispatcher('verbose'),
} satisfies Logger);

/**
 * Runs `fn` in a scope of its own and returns what it logged through the
 * logger of @nx/devkit: the calls of `fn` and of each callback and promise
 * started in it are recorded here and never printed.
 *
 * The tests of a file run at the same time (ADR 0026), so a spy on the
 * process-wide logger catches the logs of another test (#6308). The load of
 * this module replaces each method of the logger, once for the whole process,
 * by one that records the call in the scope it runs in, or calls the real
 * method outside any.
 */
export async function captureLogs(fn: () => unknown): Promise<Logs> {
  const logs: Logs = {
    warn: [],
    error: [],
    info: [],
    log: [],
    debug: [],
    fatal: [],
    verbose: [],
  };
  await scopes.run(logs, fn);
  return logs;
}
