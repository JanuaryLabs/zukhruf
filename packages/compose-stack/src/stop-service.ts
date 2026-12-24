import type { CancelOptions, Docker } from '@zukhruf/docker';

import { INGRESS } from './ingress.ts';
import { serviceContainers } from './service-containers.ts';

/** Stops each container of the service. Gives 0 when each ended with 0, else the first other code. */
export async function stopService(
  docker: Docker,
  project: string,
  service: string,
  cancel: CancelOptions,
): Promise<number> {
  const started = Map.groupBy(
    await serviceContainers(docker, project, cancel),
    (each) => each.service,
  );
  started.delete(INGRESS);
  const own = started.get(service);
  if (own === undefined)
    throw new TypeError(
      `The stack has no started service ${JSON.stringify(service)} to stop. It started ${[...started.keys()].join(', ')}.`,
    );
  const codes = await Promise.all(
    own.map(async ({ container }) => {
      await container.stop(cancel);
      return (await container.wait(cancel)).StatusCode;
    }),
  );
  return codes.find((code) => code !== 0) ?? 0;
}
