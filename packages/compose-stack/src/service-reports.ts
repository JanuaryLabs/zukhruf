import type { CancelOptions, Docker } from '@zukhruf/docker';

import type { ServiceState } from './compose-stack-start-error.ts';
import { serviceContainers } from './service-containers.ts';

const TAIL_LINES = 20;

interface ServiceReport {
  readonly state: ServiceState;
  readonly failed: boolean;
  /** The last lines of the output. */
  readonly tail: string;
}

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

export function failureMessage(
  project: string,
  failed: readonly ServiceReport[],
): string {
  return [
    `The stack ${project} did not start: ${failed.map(({ state }) => state.name).join(', ')} failed.`,
    ...failed.map(({ state, tail }) => {
      const how =
        state.state === 'exited'
          ? `exited with ${state.exitCode}`
          : state.state;
      const health = state.health === undefined ? '' : `, ${state.health}`;
      return `${state.name} is ${how}${health}:\n${tail}`;
    }),
  ].join('\n');
}
