import {
  type CancelOptions,
  type ContainerCreateRequest,
  Docker,
} from '@zukhruf/docker';
import { DockerOwner } from '@zukhruf/docker-reaper';

export const TEST_LABEL = 'dev.zukhruf.docker.test';
export const IMAGE = 'alpine:3';

const ownerImages = { lease: 'busybox:1.37.0', reaper: 'docker:28.5.2-cli' };

function connectToEngine(cancel: CancelOptions): Promise<Docker> {
  return Docker.connect({
    clock: globalThis,
    environment: process.env,
    ...cancel,
  });
}

/** The engine that the environment of the test run selects. The signal, such as `t.signal`, stops the connection. */
export function connect(signal: AbortSignal): Promise<Docker> {
  return connectToEngine({ signal });
}

/**
 * The client of the owner of this test process. Nothing disposes the two: the
 * kernel closes their connections when the process ends, also after a SIGKILL,
 * and the reaper then removes what has the labels of the owner.
 */
export const docker = await connectToEngine({});

for (const image of [IMAGE, ...Object.values(ownerImages)]) {
  if (!(await docker.images.inspect(image))) await docker.images.pull(image);
}

const owner = new DockerOwner({
  docker,
  images: ownerImages,
  labels: { [TEST_LABEL]: '' },
  clock: globalThis,
});

/** The labels of each object that a test creates, so that it goes with this test process. */
export function ownerLabels(
  signal: AbortSignal,
): Promise<Readonly<Record<string, string>>> {
  return owner.labels({ signal });
}

/** The body of a container that sleeps, and that goes with this test process. */
export async function containerBody(
  signal: AbortSignal,
  body: ContainerCreateRequest = {},
): Promise<ContainerCreateRequest> {
  return {
    Image: IMAGE,
    Cmd: ['sleep', '300'],
    ...body,
    Labels: { ...(await ownerLabels(signal)), ...body.Labels },
    HostConfig: { AutoRemove: true, NetworkMode: 'none', ...body.HostConfig },
  };
}
