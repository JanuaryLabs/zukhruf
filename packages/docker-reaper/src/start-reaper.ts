import {
  BindSourceNotFoundError,
  type Docker,
  type OutputChunk,
  type OwnedContainer,
  parseHost,
} from '@zukhruf/docker';

import { createContainer, discard } from './create-container.ts';
import { REAPER_LABEL } from './labels.ts';
import {
  READY,
  REAPER_SCRIPT,
  RESTART_POLICY,
  STOP_SIGNAL,
} from './reaper-script.ts';

const ENGINE_SOCKET = '/var/run/docker.sock';
const PROGRAM = '/reaper.sh';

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
  options: ReaperOptions,
  sources: Iterable<string>,
  cancel: AbortSignal,
): Promise<StartedReaper> {
  const results: string[] = [];
  for (const source of sources) {
    const result = await tryReaper(options, source, cancel);
    if (typeof result !== 'string') return result;
    results.push(`${source}: ${result}`);
  }
  throw new Error(
    `No socket lets a reaper reach the engine that runs it, so nothing would remove what this process leaves.\n${results.join('\n')}`,
  );
}

/** The reaper with this socket, or its answer when it is not ready. That one is then gone. */
async function tryReaper(
  options: ReaperOptions,
  source: string,
  cancel: AbortSignal,
): Promise<StartedReaper | string> {
  let container: OwnedContainer;
  try {
    container = await createReaper(options, source, cancel);
  } catch (error) {
    if (error instanceof BindSourceNotFoundError) return error.message;
    throw error;
  }
  try {
    const answer = await startAndAnswer(container, cancel);
    if (answer === READY) return { container, source };
    await container.remove({
      force: true,
      v: true,
      ref: false,
      signal: cancel,
    });
    return answer;
  } catch (error) {
    void discard(container);
    throw error;
  }
}

function createReaper(
  { docker, image, labels, owner }: ReaperOptions,
  source: string,
  cancel: AbortSignal,
): Promise<OwnedContainer> {
  return createContainer(
    docker,
    {
      Image: image,
      Entrypoint: ['sh'],
      // Each list of containers returns the command, so the program is a file.
      Cmd: [PROGRAM],
      Env: [`OWNER=${owner}`],
      Labels: { ...labels, [REAPER_LABEL]: owner },
      StopSignal: STOP_SIGNAL,
      HostConfig: {
        // `Binds` would make a folder at a path that is missing.
        Mounts: [{ Type: 'bind', Source: source, Target: ENGINE_SOCKET }],
        RestartPolicy: RESTART_POLICY,
      },
    },
    cancel,
  );
}

async function startAndAnswer(
  container: OwnedContainer,
  cancel: AbortSignal,
): Promise<string> {
  // The engine never ends the attach of a container whose start failed.
  const attachment = new AbortController();
  const signal = AbortSignal.any([cancel, attachment.signal]);
  try {
    await container.writeFiles([{ path: PROGRAM, data: REAPER_SCRIPT }], {
      ref: false,
      signal,
    });
    const output = await container.attach({ ref: false, signal });
    await container.start({ ref: false, signal });
    return await firstLine(output);
  } finally {
    attachment.abort();
  }
}

/** The output until its first line ends, or all of it when it ends before. */
async function firstLine(output: AsyncIterable<OutputChunk>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const { data } of output) {
    text += decoder.decode(data, { stream: true });
    const end = text.indexOf('\n');
    if (end !== -1) return text.slice(0, end);
  }
  return `its reaper ended with no answer: ${text}`;
}
