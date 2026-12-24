import { PassThrough, Readable, pipeline } from 'node:stream';

import type { WallClock } from '@zukhruf/async';
import { JsonLinesDecoder } from '@zukhruf/json';

import { negotiateApiVersion } from './api-version.ts';
import { Containers } from './containers.ts';
import {
  type DockerContext,
  type Environment,
  listContexts,
  selectEngine,
} from './context-store.ts';
import { isSystemInfo } from './engine-answers.ts';
import type * as EngineApi from './engine-api.ts';
import { EngineClient } from './engine-client.ts';
import { parseHost } from './host.ts';
import { Images } from './images.ts';
import { Networks } from './networks.ts';
import type { CancelOptions, Filters, RequestOptions } from './options.ts';
import { SshDialer } from './ssh-engine.ts';
import {
  type Dialer,
  NamedPipeDialer,
  Transport,
  UnixSocketDialer,
} from './transport.ts';
import { Volumes } from './volumes.ts';

function isEventMessage(value: unknown): value is EngineApi.EventMessage {
  return typeof value === 'object' && value !== null;
}

/**
 * A context or a host, never both. `clock` is the clock of the waits of the
 * client, also of the SSH connection: `globalThis` in production, a fake
 * clock in a test. `sshFlags` are raw flags of `ssh`, which OpenSSH reads
 * before the config file: only an engine at an ssh:// host uses them.
 */
export type ConnectOptions = CancelOptions & {
  environment?: Environment;
  clock: WallClock;
  sshFlags?: readonly string[];
} & ({ context?: string; host?: never } | { host?: string; context?: never });

/** A client of one engine. Dispose it to close its connections. */
export class Docker implements AsyncDisposable {
  /** The context that selected the engine: 'default' for DOCKER_HOST or a host option. */
  readonly context: string;
  readonly host: string;
  readonly apiVersion: string;
  /** Sends the Docker CLI to this engine: { DOCKER_HOST, DOCKER_CONTEXT: undefined }. */
  readonly cliEnvironment: Readonly<Record<string, string | undefined>>;
  readonly containers: Containers;
  readonly volumes: Volumes;
  readonly networks: Networks;
  readonly images: Images;
  readonly #client: EngineClient;

  private constructor(
    context: string,
    host: string,
    apiVersion: string,
    client: EngineClient,
    clock: WallClock,
  ) {
    this.context = context;
    this.host = host;
    this.apiVersion = apiVersion;
    this.cliEnvironment = Object.freeze({
      DOCKER_HOST: host,
      DOCKER_CONTEXT: undefined,
    });
    this.#client = client;
    this.images = new Images(client, clock);
    this.containers = new Containers(client, this.images, clock);
    this.volumes = new Volumes(client);
    this.networks = new Networks(client);
  }

  /** Selects the engine in the order of the Docker CLI, pings it and negotiates the API version. */
  static async connect(options: ConnectOptions): Promise<Docker> {
    const { signal, clock } = options;
    const engine = await selectEngine(options);
    const parsed = parseHost(engine.host);
    let dialer: Dialer;
    switch (parsed.kind) {
      case 'ssh':
        dialer = await SshDialer.connect(parsed, options);
        break;
      case 'unix':
        dialer = new UnixSocketDialer(parsed.socketPath, clock);
        break;
      case 'npipe':
        dialer = new NamedPipeDialer(parsed.socketPath);
        break;
    }
    const transport = new Transport(dialer);
    try {
      const unversioned = new EngineClient(engine.host, transport);
      const ping = await unversioned.request('GET', '/_ping', {
        signal,
        ref: undefined,
      });
      const engineVersion = ping.headers['api-version'];
      const apiVersion = negotiateApiVersion(
        engine.host,
        typeof engineVersion === 'string' ? engineVersion : '',
      );
      return new Docker(
        engine.context,
        engine.host,
        apiVersion,
        unversioned.versioned(apiVersion),
        clock,
      );
    } catch (error) {
      await transport.close();
      throw error;
    }
  }

  /** Each context of the context store, and the default context. */
  static async contexts(
    options: { environment?: Environment } = {},
  ): Promise<DockerContext[]> {
    return listContexts(options.environment);
  }

  async info(options: RequestOptions = {}): Promise<EngineApi.SystemInfo> {
    return this.#client.json('GET', '/info', isSystemInfo, {
      ...options,
      ref: options.ref,
    });
  }

  /**
   * The events of the engine as they happen, on a connection of their own.
   * The iteration ends when the signal aborts, and then it rejects with the
   * reason of the signal. When the connection is lost, it rejects with the
   * error of Node, not with a DockerError: call events() again.
   */
  async *events(
    options: RequestOptions & { since?: number; filters?: Filters } = {},
  ): AsyncIterable<EngineApi.EventMessage> {
    const { since, filters, signal, ref } = options;
    const response = await this.#client.stream('GET', '/events', {
      query: { since, filters },
      signal,
      ref,
    });
    for await (const event of Readable.toWeb(response).pipeThrough(
      new JsonLinesDecoder(),
    )) {
      if (isEventMessage(event)) yield event;
    }
  }

  /**
   * A stream of the events of the engine, open when it resolves: a Readable
   * in object mode, one EventMessage for each chunk. Without `since`, it
   * starts at the time of the engine clock before its request, so no event
   * after it resolves is lost (ADR 0017). The signal destroys the stream
   * with its reason.
   */
  async watch(
    options: RequestOptions & { since?: number; filters?: Filters } = {},
  ): Promise<Readable> {
    const { filters, signal, ref } = options;
    const since = options.since ?? (await this.#engineTime(options));
    const response = await this.#client.stream('GET', '/events', {
      query: { since, filters },
      signal,
      ref,
    });
    // A destroy of the events reaches the response through pipeline(), and a
    // read that waits rejects with ERR_STREAM_PREMATURE_CLOSE; the stream of
    // Readable.fromWeb alone would end the read with no value instead.
    const events = new PassThrough({ objectMode: true });
    pipeline(
      Readable.fromWeb(
        Readable.toWeb(response).pipeThrough(new JsonLinesDecoder()),
        { objectMode: true },
      ),
      events,
      () => {},
    );
    return events;
  }

  /** The time of the engine clock, in seconds since the Unix epoch. */
  async #engineTime(options: RequestOptions): Promise<number> {
    const { SystemTime } = await this.info(options);
    return Date.parse(SystemTime ?? '') / 1000;
  }

  /**
   * Closes the connections of the client, also each attach, exec, followed
   * logs and events: an iteration of one of them rejects with a
   * ClientDisposedError. A request in flight, and each request after the
   * disposal starts, rejects with the same ClientDisposedError. It resolves
   * when each connection is closed; for an SSH engine, also the SSH
   * connection, unless other processes share it by ControlMaster: then it ends
   * this process's use, and the connection closes when the last process lets
   * go.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.#client.close();
  }
}
