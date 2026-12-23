import { type Docker, type OwnedContainer, parseHost } from '@zukhruf/docker';

import { REAPER_LABEL } from './labels.ts';
import { REAPER_SCRIPT, RESTART_POLICY } from './reaper-script.ts';
import { ENGINE_SOCKET, type Program, startProgram } from './start-program.ts';

const PATH = '/reaper.sh';

export interface ReaperOptions {
  docker: Docker;
  image: string;
  labels: Readonly<Record<string, string>>;
  /** The id of the lease of the owner. */
  owner: string;
}

/** A reaper that answered that it reaches the engine that runs it. */
export interface StartedReaper {
  container: OwnedContainer;
  /** The path of the socket that it reaches the engine through. */
  source: string;
}

/**
 * The likely paths of the socket of the engine, which can have it at another
 * path than its client sees.
 */
export function likelySources(docker: Docker): ReadonlySet<string> {
  const client = parseHost(docker.host);
  return new Set([
    ENGINE_SOCKET,
    ...(client.kind === 'unix' ? [client.socketPath] : []),
  ]);
}

/** Starts the reaper of an owner with the first of the `sources` that works. */
export async function startReaper(
  { docker, image, labels, owner }: ReaperOptions,
  sources: Iterable<string>,
  cancel: AbortSignal,
): Promise<StartedReaper> {
  const program: Program = {
    path: PATH,
    script: REAPER_SCRIPT,
    body: {
      Image: image,
      Cmd: [PATH],
      Env: [`OWNER=${owner}`],
      Labels: { ...labels, [REAPER_LABEL]: owner },
      HostConfig: { RestartPolicy: RESTART_POLICY },
    },
  };
  const results: string[] = [];
  for (const source of sources) {
    const result = await startProgram(docker, program, source, cancel);
    if (typeof result !== 'string') return { container: result, source };
    results.push(`${source}: ${result}`);
  }
  throw new Error(
    `No socket lets a reaper reach the engine that runs it, so nothing would remove what this process leaves.\n${results.join('\n')}`,
  );
}
