import type { CancelOptions, Container, Docker } from '@zukhruf/docker';

export interface ServiceContainer {
  readonly service: string;
  readonly container: Container;
}

/** Each container of the project, by the name of its service and then by its number. The ingress has one too. */
export async function serviceContainers(
  docker: Docker,
  project: string,
  cancel: CancelOptions = {},
): Promise<ServiceContainer[]> {
  const listed = await docker.containers.list({
    all: true,
    filters: {
      label: [
        `com.docker.compose.project=${project}`,
        'com.docker.compose.oneoff=False',
      ],
    },
    ...cancel,
  });
  const found = await Promise.all(
    listed.map(async ({ Id, Labels }) => {
      const container = await docker.containers.find(Id, cancel);
      if (container === undefined) return [];
      const service = Labels?.['com.docker.compose.service'] ?? Id;
      const number = Number(Labels?.['com.docker.compose.container-number']);
      return [{ service, number, container }];
    }),
  );
  return found
    .flat()
    .toSorted(
      (a, b) => a.service.localeCompare(b.service) || a.number - b.number,
    );
}
