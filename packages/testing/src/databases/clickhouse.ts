import type { CancelOptions } from '@zukhruf/docker';

import { retryUntilReady } from '../async/retry-until-ready.ts';
import type { DedicatedServer } from '../docker/service-container.ts';
import { DockerTestbed, type DockerTestbedOptions } from '../docker/testbed.ts';
import { succeeded } from './succeeded.ts';

export type {
  DedicatedServer,
  ServiceContainer,
} from '../docker/service-container.ts';
export type { DockerTestbedOptions } from '../docker/testbed.ts';

/** Each start owns a dedicated ClickHouse server and its disposable container. */
export class ClickHouse {
  readonly #docker: DockerTestbed;
  readonly #image: string;

  constructor({
    environment,
    image,
  }: DockerTestbedOptions & { image: string }) {
    this.#docker = new DockerTestbed({ environment });
    this.#image = image;
  }

  /** The signal ends each wait of the start. */
  start(cancel: CancelOptions = {}): Promise<DedicatedServer> {
    return this.#docker.serve(
      {
        Image: this.#image,
        Env: ['CLICKHOUSE_SKIP_USER_SETUP=1'],
      },
      {
        internalPort: 8123,
        ...cancel,
        // The server logs to /var/log/clickhouse-server, so its console
        // gets no ready line: poll a query, within the limit of the wait.
        wait: {
          until: async (service, signal) => {
            await retryUntilReady(
              () =>
                succeeded(
                  service.container,
                  ['clickhouse-client', '--query', 'SELECT 1'],
                  { signal },
                ),
              { maxRetryTime: Number.POSITIVE_INFINITY, signal },
            );
          },
          timeout: 60_000,
        },
      },
    );
  }
}
