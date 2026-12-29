import { docker } from './engine.ts';

/**
 * The socket of the engine that the run selects, when that engine is a local
 * unix:// host. Undefined when it is not, as on a run on an SSH engine: a test
 * that needs the local engine skips there.
 */
export function localEngineSocket(): string | undefined {
  return docker.host.startsWith('unix://')
    ? docker.host.slice('unix://'.length)
    : undefined;
}

/** The `skip` option of a test that needs the local engine of the run. */
export function skipWithoutLocalEngine(
  engineSocket: string | undefined,
): string | false {
  return engineSocket === undefined
    ? 'the engine of the run is not a local unix:// engine'
    : false;
}
