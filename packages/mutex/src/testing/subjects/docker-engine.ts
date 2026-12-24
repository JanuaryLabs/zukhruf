import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type Socket, connect, createServer } from 'node:net';
import { join } from 'node:path';

import { Latch } from '@zukhruf/async';
import { Docker } from '@zukhruf/docker';
import { TemporaryFiles } from '@zukhruf/fs';
import { DockerTestbed } from '@zukhruf/testing/docker';
import type { DatabaseOptions } from '@zukhruf/testing/postgres';

import { DockerEngineStore } from '../../lock-stores/docker/docker-engine-store.ts';
import type { LockStore } from '../../mutex/lock-store.ts';
import { isRecord } from '../../shared/is-record.ts';
import {
  type Fixture,
  type Host,
  type Partitionable,
  type StoreModule,
  type Subject,
  sharesWithProcesses,
  sharesWithThreads,
} from '../contract/subject.ts';

export const dockerNamespaceLabel = 'zukhruf.mutex.namespace';

/** Where the stores of a Docker engine case meet. The location of the fixture is this object as JSON. */
interface DockerEngineLocation {
  namespace: string;
  /**
   * The environment of each store and of its testbed: `DOCKER_HOST` with the
   * engine that the fixture resolved. The store connects its own client from
   * it over the environment of its process, and the testbed gives the labels
   * of its process over a client of its own, so the store creates on the
   * engine where the reaper of these labels is, and a store that disposes its
   * client never ends the owner of the labels. Only
   * this one: the location is in each child's source, so the rest of the
   * environment would reach argv.
   */
  environment: { DOCKER_HOST: string };
}

/** Reads the location that `dockerEngineFixture` wrote. */
export function engineLocation(location: string): DockerEngineLocation {
  const parsed: unknown = JSON.parse(location);
  if (
    !isRecord(parsed) ||
    typeof parsed.namespace !== 'string' ||
    !isRecord(parsed.environment) ||
    typeof parsed.environment.DOCKER_HOST !== 'string'
  ) {
    throw new TypeError(`Not the location of an engine: ${location}`);
  }
  return {
    namespace: parsed.namespace,
    environment: { DOCKER_HOST: parsed.environment.DOCKER_HOST },
  };
}

/** The image of each DockerEngineStore container. */
export const dockerImage = 'node:lts-alpine';

/**
 * A new namespace on the engine that `environment` selects, with
 * `dockerImage` on it: the store never pulls its image. Each process that
 * opens a store of it has a reaper of its own, which removes what that
 * process left when it is killed. The disposal removes each container and volume with
 * the label of the namespace, through a client of its own, so it runs after
 * each store of the test ended its client.
 */
export async function dockerEngineFixture(
  environment: DatabaseOptions['environment'],
): Promise<Fixture> {
  const { host } = await (async () => {
    await using docker = await Docker.connect({
      clock: globalThis,
      environment,
    });
    if (!(await docker.images.inspect(dockerImage))) {
      await docker.images.pull(dockerImage);
    }
    return { host: docker.host };
  })();
  const location: DockerEngineLocation = {
    namespace: `zukhruf-mutex-test-${randomUUID()}`,
    environment: { DOCKER_HOST: host },
  };
  return {
    location: JSON.stringify(location),
    [Symbol.asyncDispose]: async () => {
      await using cleaner = await Docker.connect({
        clock: globalThis,
        environment: { ...environment, DOCKER_HOST: host },
      });
      const filters = {
        label: [`${dockerNamespaceLabel}=${location.namespace}`],
      };
      for (const { Id } of await cleaner.containers.list({
        all: true,
        filters,
      })) {
        await (await cleaner.containers.find(Id))?.remove({ force: true });
      }
      for (const { Name } of await cleaner.volumes.list({ filters })) {
        await (await cleaner.volumes.find(Name))?.remove({ force: true });
      }
    },
  };
}

/**
 * A DockerEngineStore takes a connected client, and `open` is synchronous. So
 * this store connects its own client when it opens, and gives each call to a
 * DockerEngineStore over that client once it is connected. The free sockets
 * of a client do not keep a process running, so a child or a thread that
 * never disposes its client can exit.
 */
export function dockerEngineStore(location: string) {
  const { namespace, environment: engine } = engineLocation(location);
  // The location names the engine; the process gives what reaches it, such
  // as the PATH and HOME of `ssh -G` for an ssh:// engine.
  const environment = { ...process.env, ...engine };
  const docker = Docker.connect({ clock: globalThis, environment });
  const store = docker.then(async (client) => {
    // Before the first claim: the labels come when the reaper of this process
    // answered on the engine of `client`, which removes what has them after
    // this process ended (@zukhruf/testing ADR 0060).
    const { Labels: labels } = await new DockerTestbed({
      environment,
    }).defaults();
    return new DockerEngineStore({
      docker: client,
      image: dockerImage,
      namespace,
      heartbeatInterval: 500,
      labels,
      clock: globalThis,
    });
  });
  const lockStore: LockStore = {
    acquire: async (key, options) => (await store).acquire(key, options),
    tryAcquire: async (key) => (await store).tryAcquire(key),
    isHeld: async (key) => (await store).isHeld(key),
  };
  return { docker, store: lockStore };
}

/** The store of a child process or a worker thread over `location`. */
export const openInProcess = (location: string) =>
  dockerEngineStore(location).store;

const module: StoreModule = {
  url: new URL(import.meta.url),
  export: 'openInProcess',
};

export const subject: Subject = {
  name: 'DockerEngineStore',
  fixture: dockerEngineFixture,
  open: async (location) => {
    const { docker, store } = dockerEngineStore(location);
    return {
      store,
      [Symbol.asyncDispose]: async () => {
        await (await docker)[Symbol.asyncDispose]();
      },
    };
  },
  process: { module, admit() {} },
  grantLatency: 300,
};

export const sharing = sharesWithProcesses(subject.process);

export const threadSharing = sharesWithThreads<Host>({ module, admit() {} });

/** The engine that this process's context selects: engineProxy reaches only a unix:// socket of this machine. */
const engineHost =
  (await Docker.contexts({ environment: process.env })).find(
    (context) => context.current,
  )?.host ?? '';

/** The skip of a test that needs engineProxy: false on a local unix:// engine. */
export const proxyless = engineHost.startsWith('unix://')
  ? false
  : `the engine proxy forwards to a local unix:// engine only, not ${engineHost}`;

/**
 * A Unix socket proxy in front of the socket of the engine. `partition()`
 * stops forwarding in both directions and closes no socket. A hold keeps each
 * request to the engine from its trigger on, on every connection, until its
 * `release()`.
 */
export async function engineProxy(docker: Docker) {
  const enginePath = new URL(docker.host).pathname;
  const directory = await new TemporaryFiles().directory('mutex-test-');
  const path = join(directory.path, 'engine.sock');
  const partitioned = new AbortController();
  const sockets = new Set<Socket>();
  const queues = new Map<Socket, Buffer[]>();
  let trigger: ({ request: RegExp } | { conflictOf: RegExp }) | undefined;
  const answers: { request: RegExp; answer: string }[] = [];
  let reached = new Latch();
  let holding = false;
  const startHolding = () => {
    holding = true;
    reached.open();
  };
  const server = createServer((client) => {
    const upstream = connect(enginePath);
    const queue: Buffer[] = [];
    queues.set(upstream, queue);
    let lastRequest = '';
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => {});
    }
    client.on('close', () => {
      upstream.destroy();
    });
    upstream.on('close', () => {
      client.destroy();
    });
    client.on('data', (chunk: Buffer) => {
      if (partitioned.signal.aborted) return;
      const line = /^[A-Z]+ \S+ HTTP\/1\.1/.exec(chunk.toString('latin1'));
      if (line !== null) lastRequest = line[0];
      if (
        !holding &&
        line !== null &&
        trigger !== undefined &&
        'request' in trigger &&
        trigger.request.test(line[0])
      ) {
        startHolding();
      }
      const answer =
        line === null
          ? undefined
          : answers.find(({ request }) => request.test(line[0]));
      if (answer !== undefined) {
        client.write(answer.answer);
        return;
      }
      if (holding) queue.push(chunk);
      else upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (partitioned.signal.aborted) return;
      if (
        !holding &&
        trigger !== undefined &&
        'conflictOf' in trigger &&
        trigger.conflictOf.test(lastRequest) &&
        chunk.toString('latin1').startsWith('HTTP/1.1 409')
      ) {
        startHolding();
      }
      client.write(chunk);
    });
  });
  server.listen(path);
  await once(server, 'listening');
  const holdFrom = (next: { request: RegExp } | { conflictOf: RegExp }) => {
    trigger = next;
    reached = new Latch();
    return {
      reached: reached.wait(),
      release: () => {
        holding = false;
        trigger = undefined;
        for (const [upstream, queue] of queues) {
          for (const chunk of queue.splice(0)) upstream.write(chunk);
        }
      },
    };
  };
  return {
    host: `unix://${path}`,
    partition: () => partitioned.abort(),
    /** Holds from the first request whose request line matches. */
    holdRequestsFrom: (request: RegExp) => holdFrom({ request }),
    /** Answers each request whose request line matches with `answer`, a raw HTTP response, in place of the engine. */
    answerRequestsWith: (request: RegExp, answer: string) => {
      answers.push({ request, answer });
    },
    /** Holds from the first rename of a container that gets 409: a name conflict. */
    holdAfterNameConflict: () =>
      holdFrom({ conflictOf: /^POST \S*\/containers\/[0-9a-f]+\/rename\?/ }),
    [Symbol.asyncDispose]: async () => {
      for (const socket of sockets) socket.destroy();
      server.close();
      await directory[Symbol.asyncDispose]();
    },
  };
}

export const partitionable: Partitionable = {
  unavailable: proxyless,
  heartbeatInterval: 500,
  get lostAfter() {
    return 2 * this.heartbeatInterval;
  },
  async partitionable(location, clock) {
    const { namespace, environment } = engineLocation(location);
    const stack = new AsyncDisposableStack();
    const direct = stack.use(
      await Docker.connect({ clock: globalThis, environment }),
    );
    // The reaper of the labels is on the engine itself, never behind the proxy
    // that partition() cuts.
    const { Labels: labels } = await new DockerTestbed({
      environment,
    }).defaults();
    const proxy = stack.use(await engineProxy(direct));
    const client = stack.use(
      await Docker.connect({ clock: globalThis, host: proxy.host }),
    );
    return {
      store: new DockerEngineStore({
        docker: client,
        image: dockerImage,
        namespace,
        heartbeatInterval: this.heartbeatInterval,
        labels,
        clock,
      }),
      partition: () => proxy.partition(),
      [Symbol.asyncDispose]: () => stack.disposeAsync(),
    };
  },
};
