import {
  BindSourceNotFoundError,
  type Docker,
  type OutputChunk,
  type OwnedContainer,
  parseHost,
} from '@zukhruf/docker';

import { createContainer, discard } from './create-container.ts';
import { REAPER_LABEL } from './labels.ts';
import { READY, REAPER_SCRIPT } from './reaper-script.ts';

const ENGINE_SOCKET = '/var/run/docker.sock';
const PROGRAM = '/reaper.sh';

export interface ReaperOptions {
  docker: Docker;
  image: string;
  labels: Readonly<Record<string, string>>;
  /** The id of the lease of the owner. */
  owner: string;
}

/**
 * Starts the reaper of an owner. Resolves once the reaper answered that it
 * reaches the engine that runs it. The engine can have its socket at another
 * path than its client sees, so it tries each path that is likely.
 */
export async function startReaper(
  options: ReaperOptions,
  cancel: AbortSignal,
): Promise<void> {
  const client = parseHost(options.docker.host);
  const sources = new Set([
    ENGINE_SOCKET,
    ...(client.kind === 'unix' ? [client.socketPath] : []),
  ]);
  const results: string[] = [];
  for (const source of sources) {
    const answer = await tryReaper(options, source, cancel);
    if (answer === READY) return;
    results.push(`${source}: ${answer}`);
  }
  throw new Error(
    `No socket lets a reaper reach the engine that runs it, so nothing would remove what this process leaves.\n${results.join('\n')}`,
  );
}

/** The answer of a reaper with this socket. One that is not ready is gone when it resolves. */
async function tryReaper(
  options: ReaperOptions,
  source: string,
  cancel: AbortSignal,
): Promise<string> {
  let container: OwnedContainer;
  try {
    container = await createReaper(options, source, cancel);
  } catch (error) {
    if (error instanceof BindSourceNotFoundError) return error.message;
    throw error;
  }
  try {
    const answer = await startAndAnswer(container, cancel);
    if (answer !== READY)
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
      StopSignal: 'SIGKILL',
      HostConfig: {
        // `Binds` would make a folder at a path that is missing.
        Mounts: [{ Type: 'bind', Source: source, Target: ENGINE_SOCKET }],
        RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 },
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
