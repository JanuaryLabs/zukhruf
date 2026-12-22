import { untilAborted } from '@zukhruf/async';
import {
  type Docker,
  DockerError,
  type EngineApi,
  type OwnedContainer,
} from '@zukhruf/docker';

/**
 * The create itself takes no signal: the engine can finish a create whose
 * request ended, and nobody would know its container. An abort ends the
 * wait, and the container that still comes is removed.
 */
export async function createContainer(
  docker: Docker,
  body: EngineApi.ContainerCreateRequest,
  cancel: AbortSignal,
): Promise<OwnedContainer> {
  const creating = docker.containers.create(body, { ref: false });
  try {
    return await untilAborted(creating, cancel);
  } catch (error) {
    // The caller already has its reason, so a create that failed says nothing new.
    creating.then(discard, () => undefined);
    throw error;
  }
}

/** Removes a container that no caller knows. When that fails, it still has a label that names its owner, by which others find it. */
export async function discard(container: OwnedContainer): Promise<void> {
  try {
    await container.remove({ force: true, v: true, ref: false });
  } catch (error) {
    if (!(error instanceof DockerError)) throw error;
  }
}
