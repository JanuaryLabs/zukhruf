import { hash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';

import pMemoize from 'p-memoize';

import { timeout, untilAborted } from '@zukhruf/async';
import {
  type CancelOptions,
  ConnectionFailedError,
  type Container,
  ContainerNotFoundError,
  Docker,
  type DockerContext,
  type EngineApi,
  type Environment,
  type ExecResult,
  type OwnedContainer,
  type OwnedVolume,
} from '@zukhruf/docker';
import { type DockerLease, DockerLeases } from '@zukhruf/docker-lease';
import type { DockerOwner } from '@zukhruf/docker-reaper';

import { type DockerDirectory, createDirectory } from './directory.ts';
import { DockerHost, SSH_FLAGS, engineHost } from './host.ts';
import { ProcessOwner } from './process-owner.ts';
import { engineEndpoints, publishedPorts } from './published-ports.ts';
import { pullingMissingImages } from './pull-missing-images.ts';
import {
  LEASED_SERVER_LABEL,
  LEASE_IMAGE,
  LEASE_LABEL,
  REAPER_DEFAULTS,
  ReaperHold,
  SERVER_LABEL,
  sweepLeaseName,
} from './reaper.ts';
import { TEST_RUN_LABEL, runId } from './run-records.ts';
import {
  DedicatedServer,
  type ServiceContainer,
  SharedServer,
} from './service-container.ts';
import type { Wait } from './wait-strategy.ts';

export interface ServiceOptions extends CancelOptions {
  /** The container's port, which the engine publishes on the address of its host (ADR 0049). */
  internalPort: number;
  /** Without it, the engine names a dedicated server; a shared server's name comes from its request. */
  name?: string;
  /**
   * How the acquisition waits until the server is ready, on every acquisition
   * (ADR 0036): a wait strategy, such as forLogMessage, and its startup time
   * limit. A server that stops first fails with its exit.
   */
  wait?: Wait<ServiceContainer>;
  /**
   * How many containers the acquisition starts, one after the other, while
   * each exits before it is ready, as Testcontainers' withStartupAttempts
   * does; 1 by default (ADR 0053). The testbed removes each exited container
   * and its volumes before it starts the next. A container that still runs
   * at its readiness time limit is not replaced. When every attempt fails,
   * the acquisition rejects with the error of the last, and the exit of each
   * earlier attempt is the `cause` of the exit after it.
   */
  startupAttempts?: number;
}

/** The name of the build lease of the image `tag` on an engine: a tag has characters that a container name cannot have. */
const buildLeaseName = (tag: string): string =>
  `zukhruf-testing-image-build-${hash('sha256', tag)}`;

export interface DockerTestbedOptions {
  /** The environment of this process, such as `process.env`: it selects the engine. */
  environment: Environment;
}

/**
 * The process's client of an engine, as a testbed lends it: the API of
 * `Docker` without its disposal. Every testbed of the process shares the
 * client, so no borrower ends it (ADR 0050).
 */
export type SharedDocker = Omit<Docker, typeof Symbol.asyncDispose>;

/** The engine of this process: the client, the owner of its containers there, its host for SSH shells, and the address of that host where it publishes ports. */
interface Engine {
  client: Docker;
  owner: ProcessOwner;
  host: DockerHost;
  address: string;
}

/**
 * Connects this process to the engine that `selected` names, with the SSH
 * settings of `environment`. On an SSH engine, the client's SSH connection is
 * the process's own: ControlPath none, so it never joins a control master
 * that another process hosts, whose busy event loop would relay each of its
 * channels (ADR 0050); and it takes SSH_FLAGS, so no call waits forever on
 * an engine host that stops answering. The host and port where the SSH
 * connections of this process connect are recorded before the client
 * connects, so the msw guard passes them, as it passes the socket of an
 * engine on this machine (msw ADR 0029).
 */
async function connect(
  environment: Environment,
  selected: DockerContext | undefined,
): Promise<Engine> {
  const reach =
    selected === undefined
      ? undefined
      : await engineHost(selected.host, environment);
  if (reach?.ssh !== undefined) engineEndpoints.add(reach.ssh);
  const client = await Docker.connect({
    clock: globalThis,
    environment,
    ...(selected !== undefined && { context: selected.name }),
    sshFlags: ['-o', 'ControlPath=none', ...SSH_FLAGS],
  }).catch((error: unknown) => {
    if (error instanceof ConnectionFailedError)
      throw new Error('Docker is required for container-backed tests', {
        cause: error,
      });
    throw error;
  });
  try {
    return {
      client,
      owner: new ProcessOwner(client),
      host: new DockerHost(client.host, { environment }),
      address: (reach ?? (await engineHost(client.host, environment))).address,
    };
  } catch (error) {
    await client[Symbol.asyncDispose]();
    throw error;
  }
}

/**
 * The engine of this process for each endpoint that a testbed selects: one
 * client, and one host whose shells share one SSH connection, for every
 * testbed of the process (ADR 0050), as testcontainers-node keeps one client
 * for each process. The process never disposes them: an idle connection keeps
 * no process running, and the kernel closes it at the exit. A connect that
 * failed is not kept, so the next testbed connects again. With no context of
 * the store selected, connect() rejects with its ContextNotFoundError.
 */
const processEngine = pMemoize(connect, {
  cacheKey: ([, selected]) => selected?.host,
});

/** The labels of the owner of this process, in the shape of a body. */
interface Defaults {
  Labels: Record<string, string>;
}

/**
 * The process lease of this process for each shared server, by the engine's
 * host and the server's fingerprint. One process builds many testbeds, so the
 * lease belongs to the module. A lease that was lost is taken again by the
 * next reuse() of that server.
 */
const processLeases = new Map<string, Promise<DockerLease>>();

/**
 * The hold of this process on the reaper of its run, which a process that
 * reuses servers needs, by the engine's host (ADR 0020). A hold that ends
 * while this process lives takes itself again at once, and each create waits
 * for it. A first hold that failed, and a hold that the disposal of its
 * testbed's client ended, are taken again by the next create.
 */
const reapers = new Map<string, Promise<ReaperHold>>();

const byKey = ([a]: [string, unknown], [b]: [string, unknown]): number => {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
};

/** A container that exited before it was ready. Its cause is the exit of the attempt before it (ADR 0053). */
class ContainerExitedError extends Error {
  constructor(
    container: Container,
    { exitCode, output }: ExecResult,
    earlier: ContainerExitedError | undefined,
  ) {
    super(
      `Container ${container.id} exited with code ${exitCode} before it was ready:\n${output}`,
      earlier === undefined ? undefined : { cause: earlier },
    );
  }
}

/** The exit of the container of an attempt that failed with it, also when serve() put the exit in the cause of its own error. */
function containerExit(error: unknown): ContainerExitedError | undefined {
  if (error instanceof ContainerExitedError) return error;
  if (Error.isError(error) && error.cause instanceof ContainerExitedError)
    return error.cause;
  return undefined;
}

/**
 * Runs `attempt` until it gives its value, at most `attempts` times: only an
 * attempt whose container exited before it was ready is followed by another,
 * which gets that exit (ADR 0053).
 */
async function attempting<T>(
  attempts: number,
  attempt: (earlier: ContainerExitedError | undefined) => Promise<T>,
): Promise<T> {
  let earlier: ContainerExitedError | undefined;
  for (let left = attempts; ; left -= 1) {
    try {
      return await attempt(earlier);
    } catch (error) {
      earlier = containerExit(error);
      if (earlier === undefined || left <= 1) throw error;
    }
  }
}

/** The value with its object keys sorted and its `Env` entries sorted; every other array keeps its order. */
function canonical(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) {
    const items = value.map((item: unknown) => canonical(item));
    return key === 'Env' ? items.toSorted() : items;
  }
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(byKey)
        .map(([name, item]) => [name, canonical(item, name)]),
    );
  return value;
}

/** The engine of each testbed, for processOwner(): a method for it would be public. */
const engines = new WeakMap<DockerTestbed, () => Promise<Engine>>();

/**
 * Gives the owner of this process on the engine of `testbed`, for the other
 * areas of this package. The index does not export it. An owner can be lost,
 * so take it again for each use.
 */
export async function processOwner(
  testbed: DockerTestbed,
  { signal }: CancelOptions = {},
): Promise<DockerOwner> {
  const engine = engines.get(testbed);
  if (engine === undefined)
    throw new TypeError('The testbed was not made by its constructor.');
  return (await untilAborted(engine(), signal)).owner.current;
}

/**
 * A testbed of containers on the engine that `environment` selects. The
 * process's engine is connected on the first acquisition of any testbed, and
 * this instance keeps it: handles keep the engine they were made on. Docker
 * owns cross-process coordination; this instance holds no server cache.
 */
export class DockerTestbed {
  readonly #environment: Environment;
  readonly #engine = pMemoize(async (): Promise<Engine> => {
    const contexts = await Docker.contexts({ environment: this.#environment });
    return processEngine(
      this.#environment,
      contexts.find(({ current }) => current),
    );
  });

  constructor({ environment }: DockerTestbedOptions) {
    this.#environment = environment;
    engines.set(this, this.#engine);
  }

  /**
   * The labels that give a container, volume, network or image to this
   * process, also when an external launcher creates it. They resolve when the
   * reaper of the process answered on the testbed's engine, so what is created
   * with them goes when this process ends. A list by these labels also returns
   * the leases of the process.
   */
  async defaults({ signal }: CancelOptions = {}): Promise<Defaults> {
    const cancel: CancelOptions = signal === undefined ? {} : { signal };
    const engine = await untilAborted(this.#engine(), signal);
    const labels = await pullingMissingImages(
      engine.client,
      () => engine.owner.current.labels(cancel),
      cancel,
    );
    return { Labels: { ...labels } };
  }

  /**
   * The client of the engine that this instance's handles are on: the
   * process's client of that engine, which every testbed of the process
   * shares, so it has no disposal (ADR 0050).
   */
  async client({ signal }: CancelOptions = {}): Promise<SharedDocker> {
    return (await untilAborted(this.#engine(), signal)).client;
  }

  /** A fixture directory on the engine's host. When this process ends first, the reaper of its owner removes it. */
  async directory(): Promise<DockerDirectory> {
    const engine = await this.#engine();
    return createDirectory(engine.host, (path) =>
      pullingMissingImages(
        engine.client,
        () => engine.owner.current.folder(path),
        {},
      ),
    );
  }

  /** Creates a named volume. When this process ends first, the reaper of its owner removes it. */
  async volume(): Promise<OwnedVolume> {
    const { client } = await this.#engine();
    return client.volumes.create({
      Name: `zukhruf-testing-${randomUUID()}`,
      ...(await this.defaults()),
    });
  }

  /**
   * Starts a container this process owns. It stays after it stops, until
   * disposal removes it. With `wait`, it resolves when the container is ready,
   * and a container that is not ready is removed.
   */
  async start(
    body: EngineApi.ContainerCreateRequest,
    options: { name?: string; wait?: Wait<{ container: Container }> } = {},
  ): Promise<OwnedContainer> {
    const { name, wait } = options;
    const engine = await this.#engine();
    const owned = await engine.owner.container(body, { name });
    const { container, signal: lost } = owned;
    try {
      if (wait === undefined) await container.start();
      else
        await this.#ready(
          container,
          (cancel) => container.start(cancel),
          (signal, exited) =>
            waitUntilReady(container, { container }, wait, signal, exited),
          { signal: lost },
        );
      return container;
    } catch (error) {
      await using _removal = owned;
      throw owned.failure(error);
    }
  }

  /**
   * Starts a dedicated server. Failure or disposal removes it. A server that
   * is not ready rejects with its container's output, read before the removal.
   * A server that exits before it is ready is replaced while start attempts
   * are left (ADR 0053).
   */
  async serve(
    body: EngineApi.ContainerCreateRequest,
    options: ServiceOptions,
  ): Promise<DedicatedServer> {
    const engine = await untilAborted(this.#engine(), options.signal);
    const published = this.#published(
      body,
      options.internalPort,
      engine.address,
    );
    return attempting(options.startupAttempts ?? 1, (earlier) =>
      this.#serving(engine, published, options, earlier),
    );
  }
  async #serving(
    engine: Engine,
    published: EngineApi.ContainerCreateRequest,
    options: ServiceOptions,
    earlier: ContainerExitedError | undefined,
  ): Promise<DedicatedServer> {
    const { signal } = options;
    const created = await engine.owner.container(published, {
      name: options.name,
      ...(signal !== undefined && { signal }),
    });
    const { container, signal: lost } = created;
    // The removal of the container, and of its published port once the
    // testbed has read it.
    const owned = new AsyncDisposableStack();
    owned.use(created);
    try {
      return await this.#ready(
        container,
        (cancel) => this.#startOrRemove(container, cancel),
        (ready, exited) =>
          this.#answering(
            container,
            options,
            (port) => {
              publishedPorts.add(port);
              owned.defer(() => {
                publishedPorts.delete(port);
              });
              return new DedicatedServer(container, port, () =>
                owned.disposeAsync(),
              );
            },
            { signal: ready, exited },
          ),
        {
          signal: signal === undefined ? lost : AbortSignal.any([signal, lost]),
        },
        earlier,
      );
    } catch (error) {
      await using removal = new AsyncDisposableStack();
      removal.use(owned);
      // An abort is the caller's: it gets its own reason, not the output.
      signal?.throwIfAborted();
      // The reaper ended the container, so its exit is not the reason.
      if (lost.aborted) throw created.failure(error);
      const output = await container.logs().then(
        (logs) => logs.output,
        (reading: unknown) => {
          // #startOrRemove removed a container that did not start.
          if (reading instanceof ContainerNotFoundError) return undefined;
          throw reading;
        },
      );
      if (output === undefined) throw error;
      throw new Error(`Container ${container.id} was not ready:\n${output}`, {
        cause: error,
      });
    }
  }

  /**
   * Reuse one server per request on this engine, across processes, runs and
   * versions of this package. Docker reserves the name atomically. Readiness
   * failure leaves it running. The server has no disposal: it runs on for
   * its other users. The engine removes the server when it stops. A server
   * that exits before it is ready is removed, and a new one replaces it while
   * start attempts are left (ADR 0053).
   */
  async reuse(
    body: EngineApi.ContainerCreateRequest,
    options: ServiceOptions,
  ): Promise<SharedServer> {
    const { signal } = options;
    const cancel: CancelOptions = signal === undefined ? {} : { signal };
    const engine = await untilAborted(this.#engine(), signal);
    const published = this.#published(
      body,
      options.internalPort,
      engine.address,
    );
    const request: EngineApi.ContainerCreateRequest = {
      ...published,
      HostConfig: { ...published.HostConfig, AutoRemove: true },
    };
    const fingerprint = hash(
      'sha256',
      JSON.stringify(
        canonical({ internalPort: options.internalPort, request }),
      ),
    );
    // Publish this process's lease, then read the sweep lease (ADR 0014).
    const leases = new DockerLeases({
      docker: engine.client,
      image: LEASE_IMAGE,
      labels: {
        [TEST_RUN_LABEL]: runId,
        [LEASE_LABEL]: 'process',
        [LEASED_SERVER_LABEL]: fingerprint,
      },
    });
    await untilAborted(this.#processLease(engine, leases, fingerprint), signal);
    await leases.released(sweepLeaseName(fingerprint), cancel);
    const name = options.name ?? `zukhruf-testing-${fingerprint}`;
    const shared: EngineApi.ContainerCreateRequest = {
      ...request,
      Labels: { ...request.Labels, [SERVER_LABEL]: fingerprint },
    };
    return attempting(options.startupAttempts ?? 1, async (earlier) => {
      const { container } = await this.#creating(
        engine,
        () => engine.client.containers.createOrGet(shared, { name, ...cancel }),
        cancel,
      );
      const inspected = await container.inspect(cancel);
      if (inspected.Config?.Labels?.[SERVER_LABEL] !== fingerprint)
        throw new Error(
          `Container ${name} does not match the shared test configuration`,
        );
      try {
        return await this.#ready(
          container,
          async (cancel) => {
            if (inspected.State?.Status !== 'running')
              await container.start(cancel);
          },
          (ready, exited) =>
            this.#answering(
              container,
              options,
              (port) => {
                publishedPorts.add(port);
                return new SharedServer(container, port);
              },
              { signal: ready, exited },
            ),
          cancel,
          earlier,
        );
      } catch (error) {
        // AutoRemove removes a server that stopped, after the exit: the
        // next createOrGet() must not get it while that removal runs.
        if (containerExit(error) !== undefined)
          await container.remove({ force: true, v: true });
        throw error;
      }
    });
  }

  /** Runs a container to completion and gives its output and exit code. The container is removed afterwards. */
  async run(
    body: EngineApi.ContainerCreateRequest,
    options?: { name?: string },
  ): Promise<ExecResult> {
    const engine = await this.#engine();
    await using owned = await engine.owner.container(body, options);
    const { container, signal: lost } = owned;
    // The engine never ends the attach of a start that it refuses.
    const attachment = new AbortController();
    try {
      const attached = await container.attach({
        signal: AbortSignal.any([attachment.signal, lost]),
      });
      await container.start();
      return await attached.collect();
    } catch (error) {
      throw owned.failure(error);
    } finally {
      attachment.abort();
    }
  }

  /**
   * Makes sure that the engine has the image `tag`, and builds it once across
   * processes when it has none: one caller builds, and each other one waits
   * and then finds the image. `build` must tag the image `tag`. BuildKit runs
   * identical steps once, but each build pulls the base, unpacks it and
   * exports the image itself (#9656). The signal ends each wait, also the
   * build that `build` runs with it.
   */
  async image(
    tag: string,
    build: (docker: SharedDocker, cancel: CancelOptions) => Promise<unknown>,
    cancel: CancelOptions = {},
  ): Promise<void> {
    const engine = await untilAborted(this.#engine(), cancel.signal);
    const isMissing = async () =>
      (await engine.client.images.inspect(tag, cancel)) === undefined;
    if (!(await isMissing())) return;
    const { Labels: labels } = await this.defaults(cancel);
    const leases = new DockerLeases({
      docker: engine.client,
      image: LEASE_IMAGE,
      labels: { ...labels, [LEASE_LABEL]: 'build' },
    });
    // The lease of the owner runs with the same image, so no pull is needed.
    const lease = await leases.acquire(buildLeaseName(tag), cancel);
    try {
      if (await isMissing()) await build(engine.client, cancel);
    } finally {
      lease.abandon();
    }
  }

  /** The process lease of this process for the shared server of `fingerprint`: a sweep keeps that server while it runs. */
  async #processLease(
    engine: Engine,
    leases: DockerLeases,
    fingerprint: string,
  ): Promise<DockerLease> {
    const key = `${engine.client.host} ${fingerprint}`;
    const taken = processLeases.get(key);
    if (taken !== undefined) return taken;
    const taking = this.#creating(engine, () => leases.hold());
    processLeases.set(key, taking);
    const forget = () => {
      if (processLeases.get(key) === taking) processLeases.delete(key);
    };
    // addAbortListener also calls forget for a lease that was lost already.
    taking.then(({ signal }) => addAbortListener(signal, forget), forget);
    return taking;
  }

  /**
   * Runs `create` for a shared server after this process holds the reaper of
   * its run, and pulls what is missing.
   */
  async #creating<T>(
    engine: Engine,
    create: () => Promise<T>,
    cancel: CancelOptions = {},
  ): Promise<T> {
    await this.#reaper(engine, cancel.signal);
    return pullingMissingImages(engine.client, create, cancel);
  }

  /**
   * Holds the reaper of this process's run on the engine, before this process
   * creates a shared server or its lease there. The hold is the process's, so
   * the signal ends only this wait for it.
   */
  async #reaper(engine: Engine, signal?: AbortSignal): Promise<void> {
    const key = `${engine.client.host} ${runId}`;
    const taken = reapers.get(key);
    if (taken !== undefined) {
      await untilAborted(
        taken.then((hold) => hold.held()),
        signal,
      );
      return;
    }
    const taking = ReaperHold.take(
      engine.client,
      engine.host.endpoint,
      runId,
      REAPER_DEFAULTS,
      globalThis,
    );
    reapers.set(key, taking);
    const forget = () => {
      if (reapers.get(key) === taking) reapers.delete(key);
    };
    // A failed release of the hold's creator lease rejects ended(): it stays
    // an unhandled rejection, which fails the test process (#7894).
    taking.then((hold) => hold.ended().finally(forget), forget);
    await untilAborted(taking, signal);
  }

  async #startOrRemove(
    container: OwnedContainer,
    cancel: CancelOptions = {},
  ): Promise<void> {
    try {
      await container.start(cancel);
    } catch (error) {
      await using removal = new AsyncDisposableStack();
      removal.defer(() => container.remove({ force: true, v: true }));
      throw error;
    }
  }

  /**
   * Starts the container with `start` and waits until it answers. The attach
   * comes before the start, so the exit and the output of a container that
   * dies at once are not lost, also when AutoRemove removes it. A container
   * that exits first ends the wait and rejects with its exit code and output.
   * An abort of the caller's signal ends the start and the wait, and rejects
   * with its reason. `earlier` is the exit of the attempt before this one.
   */
  async #ready<Ready>(
    container: Container,
    start: (cancel: CancelOptions) => Promise<void>,
    answer: (signal: AbortSignal, exited: Promise<never>) => Promise<Ready>,
    cancel: CancelOptions,
    earlier?: ContainerExitedError,
  ): Promise<Ready> {
    const { signal } = cancel;
    const watching = new AbortController();
    const attached = await container.attach({ signal: watching.signal });
    const exited = attached.collect().then((result) => {
      throw new ContainerExitedError(container, result, earlier);
    });
    const ready =
      signal === undefined
        ? watching.signal
        : AbortSignal.any([watching.signal, signal]);
    try {
      return await Promise.race([
        exited,
        start(cancel).then(() => answer(ready, exited)),
      ]);
    } finally {
      watching.abort();
    }
  }

  /**
   * The server that `server` makes of `container` at the address and port
   * where the engine published its port, once its wait passes. `server` runs
   * before the wait, which can connect to that port.
   */
  async #answering<Server extends ServiceContainer>(
    container: Container,
    { internalPort, wait }: ServiceOptions,
    server: (port: { host: string; port: number }) => Server,
    { exited, signal }: { exited: Promise<never>; signal: AbortSignal },
  ): Promise<Server> {
    const published = await container
      .port(internalPort, 'tcp', { signal })
      .catch((error: unknown) => {
        if (error instanceof ContainerNotFoundError) return undefined;
        throw error;
      });
    // #published binds the port, so only a container that stopped has none.
    if (published === undefined) return exited;
    const service = server(published);
    if (wait) await waitUntilReady(container, service, wait, signal, exited);
    signal.throwIfAborted();
    return service;
  }

  /** Publishes `internalPort` on `address` of the engine's host only (ADR 0049). */
  #published(
    body: EngineApi.ContainerCreateRequest,
    internalPort: number,
    address: string,
  ): EngineApi.ContainerCreateRequest {
    const port = `${internalPort}/tcp`;
    return {
      ...body,
      ExposedPorts: { [port]: {} },
      HostConfig: {
        ...body.HostConfig,
        PortBindings: { [port]: [{ HostIp: address, HostPort: '' }] },
      },
    };
  }
}

/**
 * Runs the wait strategy under its startup time limit. When the strategy
 * rejects and the container no longer runs, the exit of the container is the
 * error (ADR 0036, #4913): `exited` rejects with its exit code and output.
 */
async function waitUntilReady<Target>(
  container: Container,
  target: Target,
  { until, timeout: limitMs }: Wait<Target>,
  signal: AbortSignal,
  exited: Promise<never>,
): Promise<void> {
  // ref: a readiness wait keeps the process alive until it settles.
  using limit = timeout(limitMs, { clock: globalThis, ref: true });
  const waiting = AbortSignal.any([signal, limit.signal]);
  try {
    // The abort ends the wait also for a strategy that ignores its signal.
    // untilAborted listens strongly. util.aborted listens weakly: a garbage
    // collection during the wait dropped the wait with its listener, and
    // `limit` then kept the process alive to its end (#7852).
    await untilAborted(until(target, waiting), waiting);
  } catch (error) {
    if (!(await running(container))) return await exited;
    if (limit.signal.aborted)
      throw new Error(
        `Container ${container.id} was not ready within ${limitMs} ms`,
        { cause: error },
      );
    // A strategy can reject with an error of its own at the abort.
    signal.throwIfAborted();
    throw error;
  }
}

async function running(container: Container): Promise<boolean> {
  try {
    return (await container.inspect()).State?.Running === true;
  } catch (error) {
    if (error instanceof ContainerNotFoundError) return false;
    throw error;
  }
}
