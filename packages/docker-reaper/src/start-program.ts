import {
  BindSourceNotFoundError,
  type ContainerCreateRequest,
  type Docker,
  type HostConfig,
  type OutputChunk,
  type OwnedContainer,
} from '@zukhruf/docker';

import { createContainer, discard } from './create-container.ts';
import { READY, STOP_SIGNAL } from './engine-script.ts';

export const ENGINE_SOCKET = '/var/run/docker.sock';

/** A program with ENGINE_SCRIPT, for the container of a reaper or of a keeper. */
export interface Program {
  /** Where it is in the container. Each list of containers returns the command, so the program is a file. */
  path: string;
  script: string;
  body: ContainerCreateRequest & {
    HostConfig: HostConfig;
  };
}

/** The container of the program with this socket of the engine, or its answer when it is not ready. That one is then gone. */
export async function startProgram(
  docker: Docker,
  program: Program,
  source: string,
  cancel: AbortSignal,
): Promise<OwnedContainer | string> {
  let container: OwnedContainer;
  try {
    container = await createProgram(docker, program, source, cancel);
  } catch (error) {
    if (error instanceof BindSourceNotFoundError) return error.message;
    throw error;
  }
  try {
    const answer = await startAndAnswer(container, program, cancel);
    if (answer === READY) return container;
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

function createProgram(
  docker: Docker,
  { body }: Program,
  source: string,
  cancel: AbortSignal,
): Promise<OwnedContainer> {
  return createContainer(
    docker,
    {
      ...body,
      Entrypoint: ['sh'],
      StopSignal: STOP_SIGNAL,
      HostConfig: {
        ...body.HostConfig,
        // It uses the socket only, and the engine sets up and removes the
        // networks of containers one by one.
        NetworkMode: 'none',
        // `Binds` would make a folder at a path that is missing.
        Mounts: [{ Type: 'bind', Source: source, Target: ENGINE_SOCKET }],
      },
    },
    cancel,
  );
}

async function startAndAnswer(
  container: OwnedContainer,
  { path, script }: Program,
  cancel: AbortSignal,
): Promise<string> {
  // The engine never ends the attach of a container whose start failed.
  const attachment = new AbortController();
  const signal = AbortSignal.any([cancel, attachment.signal]);
  try {
    await container.writeFiles([{ path, data: script }], {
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
  return `its container ended with no answer: ${text}`;
}
