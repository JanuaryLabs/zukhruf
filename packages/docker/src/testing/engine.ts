import {
  type ContainerCreateRequest,
  Docker,
  type HostConfig,
} from '../index.ts';

export const TEST_LABEL = 'dev.zukhruf.docker.test';
export const IMAGE = 'alpine:3';

/**
 * The engine that the environment of the test run selects, with `image` on it.
 * The signal, such as `t.signal`, stops the connection and the pull.
 */
export async function connect(
  image: string,
  signal: AbortSignal,
): Promise<Docker> {
  const docker = await Docker.connect({
    clock: globalThis,
    environment: process.env,
    signal,
  });
  if (!(await docker.images.inspect(image, { signal }))) {
    await docker.images.pull(image, { signal });
  }
  return docker;
}

let held: Promise<HostConfig> | undefined;

/**
 * Ends a container with this test process, also after a SIGKILL (ADR 0019).
 * The process holds one container by its standard input, and the containers of
 * its tests run in the PID namespace of that one. When the process ends, the
 * kernel closes the attach, `cat` reads the end of its input, and the kernel
 * ends each process of the namespace.
 */
export function withProcess(signal: AbortSignal): Promise<HostConfig> {
  return (held ??= hold(signal));
}

async function hold(signal: AbortSignal): Promise<HostConfig> {
  const docker = await connect(IMAGE, signal);
  const holder = await docker.containers.create({
    Image: IMAGE,
    Cmd: ['cat'],
    OpenStdin: true,
    StdinOnce: true,
    AttachStdin: true,
    Labels: { [TEST_LABEL]: '' },
    HostConfig: { AutoRemove: true, NetworkMode: 'none' },
  });
  await holder.attach({ stdin: true, ref: false });
  await holder.start();
  return {
    AutoRemove: true,
    NetworkMode: 'none',
    PidMode: `container:${holder.id}`,
  };
}

/** The body of a labelled container that sleeps, and that ends with this test process. */
export async function containerBody(
  signal: AbortSignal,
  body: ContainerCreateRequest = {},
): Promise<ContainerCreateRequest> {
  return {
    Image: IMAGE,
    Cmd: ['sleep', '300'],
    Labels: { [TEST_LABEL]: '' },
    ...body,
    HostConfig: { ...(await withProcess(signal)), ...body.HostConfig },
  };
}
