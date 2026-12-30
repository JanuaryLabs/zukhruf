import type { CancelOptions, Docker } from '@zukhruf/docker';

import type {
  ServiceReport,
  ServiceState,
} from './compose-stack-start-error.ts';
import { serviceContainers } from './service-containers.ts';

const TAIL_LINES = 20;

/** What the engine says about each container of the project, by the name of its service. */
export async function readReports(
  docker: Docker,
  project: string,
  cancel: CancelOptions,
): Promise<ServiceReport[]> {
  const containers = await serviceContainers(docker, project, cancel);
  return Promise.all(
    containers.map(async ({ service, container }) => {
      const [{ State }, { output }] = await Promise.all([
        container.inspect(cancel),
        container.logs({ tail: TAIL_LINES, ...cancel }),
      ]);
      const health = State?.Health?.Status;
      const named = {
        name: service,
        ...(health === undefined || health === 'none' ? {} : { health }),
      };
      const state: ServiceState =
        State?.Status === 'exited' && State.ExitCode !== undefined
          ? { ...named, state: 'exited', exitCode: State.ExitCode }
          : {
              ...named,
              state:
                State?.Status === undefined || State.Status === 'exited'
                  ? 'unknown'
                  : State.Status,
            };
      const failed =
        health === 'unhealthy' ||
        state.state === 'dead' ||
        (state.state === 'exited' && state.exitCode !== 0);
      return { state, failed, tail: output.trimEnd() };
    }),
  );
}
