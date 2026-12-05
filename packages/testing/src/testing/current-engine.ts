import { lookup } from 'node:dns/promises';

import { Docker } from '@zukhruf/docker';
import { Command, ExitError } from '@zukhruf/process';

/** The engine that this process's context selects. */
export const engine =
  (await Docker.contexts({ environment: process.env })).find(
    (context) => context.current,
  )?.host ?? '';

export const proxyless = engine.startsWith('unix://')
  ? false
  : `the engine proxy forwards to a local unix:// engine only, not ${engine}`;

/**
 * The address of the host of `engine` where this machine reaches it: 127.0.0.1
 * for an engine on this machine; for an ssh:// engine, the address of the
 * `hostname` that `ssh -G` of this machine gives for its host, as this
 * machine resolves it.
 */
export async function engineAddress(): Promise<string> {
  if (!engine.startsWith('ssh://')) return '127.0.0.1';
  const config = await new Command('ssh', ['-G', new URL(engine).hostname], {
    env: process.env,
    clock: globalThis,
  }).run();
  if (config.exitCode !== 0) throw new ExitError('ssh -G', config);
  const hostname = /^hostname (.+)$/m.exec(config.stdout)?.[1];
  if (hostname === undefined)
    throw new Error(`ssh -G gave no hostname:\n${config.stdout}`);
  return (await lookup(hostname)).address;
}
