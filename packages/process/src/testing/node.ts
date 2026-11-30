import { Command } from '../index.ts';

/** A Node process that runs `source`, with an empty environment. */
export const node = (source: string) =>
  new Command(process.execPath, ['-e', source], { clock: globalThis, env: {} });
