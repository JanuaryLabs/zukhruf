import { Command } from '../index.ts';

/** A Node process that runs `source`, with an empty environment. */
export const node = (source: string) =>
  new Command(process.execPath, ['-e', source], { clock: globalThis, env: {} });

/**
 * The arguments of a Node process that runs `source` as a module, which can
 * import this package from its source as the tests do.
 */
export const moduleArgs = (source: string) => [
  ...process.execArgv.filter((flag) => flag.startsWith('--conditions')),
  '--input-type=module',
  '-e',
  source,
];
