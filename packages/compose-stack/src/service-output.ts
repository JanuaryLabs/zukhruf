import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import type { Container, Docker } from '@zukhruf/docker';

import { serviceContainers } from './service-containers.ts';

/** Stops each service at once, and writes its whole output to `<directory>/<service>.log` (ADR 0008). A file that fails does not stop the others. */
export async function writeOutput(
  docker: Docker,
  project: string,
  directory: string,
): Promise<void> {
  const services = Map.groupBy(
    await serviceContainers(docker, project),
    ({ service }) => service,
  );
  await mkdir(directory, { recursive: true });
  const outcomes = await Promise.allSettled(
    [...services].map(([service, own]) =>
      pipeline(
        output(own.map(({ container }) => container)),
        createWriteStream(join(directory, `${service}.log`)),
      ),
    ),
  );
  const failures: unknown[] = outcomes.flatMap((outcome) =>
    outcome.status === 'rejected' ? [outcome.reason] : [],
  );
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      `${failures.length} logs were not written:\n${failures.map(String).join('\n')}`,
    );
}

/** The bytes of one container after the other. */
async function* output(
  containers: readonly Container[],
): AsyncGenerator<Uint8Array> {
  // followLogs() is what gives the bytes as a stream, and it ends only when the container has.
  await Promise.all(containers.map((container) => container.stop({ t: 0 })));
  for (const container of containers)
    for await (const { data } of container.followLogs()) yield data;
}
