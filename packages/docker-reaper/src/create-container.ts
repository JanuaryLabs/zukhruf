import {
  type ContainerCreateRequest,
  type Docker,
  type OwnedContainer,
} from '@zukhruf/docker';

import { createdOrDiscarded, discarded } from './created-or-discarded.ts';

export function createContainer(
  docker: Docker,
  body: ContainerCreateRequest,
  cancel: AbortSignal,
): Promise<OwnedContainer> {
  return createdOrDiscarded(
    docker.containers.create(body, { ref: false }),
    remove,
    cancel,
  );
}

/** Removes a container that no caller knows. */
export function discard(container: OwnedContainer): Promise<void> {
  return discarded(remove(container));
}

function remove(container: OwnedContainer): Promise<void> {
  return container.remove({ force: true, v: true, ref: false });
}
