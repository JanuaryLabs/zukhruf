import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { posix } from 'node:path';

import { type TarEntry, type TarHeader, packTar, unpackTar } from 'modern-tar';

import { type WallClock, delay, poll } from '@zukhruf/async';

import { ContainerProcess, ExecProcess } from './container-process.ts';
import {
  isContainerInspect,
  isContainerList,
  isContainerStats,
  isContainerWait,
  isCreated,
  isExecInspect,
} from './engine-answers.ts';
import type {
  ContainerCreateRequest,
  ContainerInspectResponse,
  ContainerPathStat,
  ContainerStatsResponse,
  ContainerSummary,
  ContainerWaitResponse,
  ExecConfig,
  ExecInspectResponse,
  ImageID,
} from './engine-api.ts';
import {
  type EngineClient,
  type EngineResponse,
  isSuccess,
  parseBody,
} from './engine-client.ts';
import {
  BindSourceNotFoundError,
  ContainerNotFoundError,
  ContainerNotRunningError,
  ContainerRunningError,
  DockerEngineError,
  DockerError,
  ImageNotFoundError,
  NameConflictError,
  NetworkNotFoundError,
  NotAFileError,
  PathNotFoundError,
  ReadOnlyPathError,
} from './errors.ts';
import { type Images, splitReference } from './images.ts';
import { type OutputChunk, outputChunks } from './multiplexed-stream.ts';
import type { Filters, RequestOptions } from './options.ts';
import { type ExecResult, type Output, readOutput } from './output.ts';

/** A file or a directory for writeFiles(). It belongs to uid:gid, or to 0:0. */
export type ContainerFile =
  | {
      path: string;
      data: string | Uint8Array;
      mode?: number;
      uid?: number;
      gid?: number;
    }
  | {
      path: string;
      directory: true;
      mode?: number;
      uid?: number;
      gid?: number;
    };

/** A file or a directory for writeFiles() with copyUIDGID. The user of the container owns it, so it has no uid or gid. */
export type ContainerUserFile =
  | {
      path: string;
      data: string | Uint8Array;
      mode?: number;
      uid?: never;
      gid?: never;
    }
  | {
      path: string;
      directory: true;
      mode?: number;
      uid?: never;
      gid?: never;
    };

/** The path stat in the header of an archive answer: base64 of JSON. */
function pathStat(headers: IncomingHttpHeaders): ContainerPathStat | undefined {
  const header = headers['x-docker-container-path-stat'];
  if (typeof header !== 'string') return undefined;
  const stat: unknown = JSON.parse(
    Buffer.from(header, 'base64').toString('utf8'),
  );
  if (!isPathStat(stat))
    throw new DockerError('The engine sent a path stat with other fields.');
  return stat;
}

function isPathStat(stat: unknown): stat is ContainerPathStat {
  return (
    typeof stat === 'object' &&
    stat !== null &&
    'name' in stat &&
    typeof stat.name === 'string' &&
    'size' in stat &&
    typeof stat.size === 'number' &&
    'mode' in stat &&
    typeof stat.mode === 'number' &&
    'mtime' in stat &&
    typeof stat.mtime === 'string' &&
    'linkTarget' in stat &&
    typeof stat.linkTarget === 'string'
  );
}

/** The deepest directory that holds each of the paths. */
function commonDirectory(paths: string[]): string {
  const [first = [], ...rest] = paths.map((path) =>
    path.split('/').filter(Boolean),
  );
  const common: string[] = [];
  for (const [index, part] of first.entries()) {
    if (!rest.every((other) => other[index] === part)) break;
    common.push(part);
  }
  return `/${common.join('/')}`;
}

/** True when the directory is in a read-only mount, or on a read-only root filesystem outside each mount. */
function isReadOnly(
  container: ContainerInspectResponse,
  directory: string,
): boolean {
  const holding = (container.Mounts ?? [])
    .filter(({ Destination }) => {
      if (Destination === undefined) return false;
      return (
        directory === Destination ||
        directory.startsWith(
          Destination.endsWith('/') ? Destination : `${Destination}/`,
        )
      );
    })
    .toSorted(
      (left, right) =>
        (right.Destination?.length ?? 0) - (left.Destination?.length ?? 0),
    )[0];
  if (holding !== undefined) return holding.RW === false;
  return container.HostConfig?.ReadonlyRootfs === true;
}

/** The kind of an entry that is not a regular file, as NotAFileError names it. */
function notAFileKind(header: TarHeader): NotAFileError['kind'] {
  if (
    header.type === 'directory' ||
    header.type === 'symlink' ||
    header.type === 'link'
  ) {
    return header.type;
  }
  return 'other';
}

async function* bytesOf(response: IncomingMessage): AsyncGenerator<Uint8Array> {
  for await (const chunk of response) {
    if (chunk instanceof Uint8Array) yield chunk;
  }
}

/** The query of the logs, as the Engine API takes it. */
export interface LogQuery {
  tail?: number | 'all';
  /** Seconds since the Unix epoch. */
  since?: number;
  timestamps?: boolean;
}

/**
 * The time between two inspects of an exec whose output ended while the
 * engine still reports it running. An inspect, not an exec_die event: a
 * watch() for each exec costs more than the inspect that it saves. The
 * medians of 70 runs (2026-11-27, Docker Desktop 29.9.3 and an ssh:// engine
 * 29.9.3, at a load average of 77-115): exec('true') 36.5 ms and 82.0 ms,
 * the open of a watch() 13.5 ms and 51.5 ms.
 */
const EXEC_EXIT_DELAY_MS = 10;

/**
 * The exit code of an exec whose process the runtime did not start for an
 * error that Moby does not know (exitUnknown of setExitCodeFromError in
 * daemon/errors.go), such as the stop of its container after the exec's
 * create. postContainerExecStart has upgraded the connection by then, so it
 * writes the error and '\r\n' into the output: the exec ends with this code
 * and no process (measured on Moby 29.9.3, #7344). Only then does an inspect
 * of the container tell a container that does not run from another error.
 */
const UNKNOWN_EXEC_START_ERROR = 128;

/** The result of createOrGet(): an owned handle when this call created the resource. */
export type Created<Key extends string, Owned, Found> =
  | ({ created: true } & Record<Key, Owned>)
  | ({ created: false } & Record<Key, Found>);

/**
 * The time between two inspects of a container whose removal is in progress.
 * The inspects stay also with a destroy event: a removal that fails at its
 * kill or stop sends no event, and the open of a watch() (13.5 ms on Docker
 * Desktop, 51.5 ms over ssh, see EXEC_EXIT_DELAY_MS) costs about the mean
 * wait of one interval.
 */
const REMOVAL_POLL_MS = 50;

/** The time between two tries of createOrGet() while the name is taken but an inspect does not find it. */
const NAME_RACE_DELAY_MS = 20;

/** The fixed text of Moby for a missing bind source: errBindSourceDoesNotExist in daemon/volume/mounts/validate.go. */
const BIND_SOURCE_NOT_FOUND = /bind source path does not exist: (.+)$/s;

/**
 * The BindSourceNotFoundError of an answer, or the DockerEngineError. The
 * engine gives a missing bind source the status of each bad parameter, so
 * only its text tells it apart.
 */
function bindSourceOr(error: DockerEngineError): DockerEngineError {
  const source = BIND_SOURCE_NOT_FOUND.exec(error.message)?.[1];
  if (source === undefined) return error;
  return new BindSourceNotFoundError(error.message, error, source, {
    cause: error,
  });
}

/** The address of the loopback interface of the same family, for an address that binds each interface. */
function reachableHost(hostIp: string | undefined): string {
  if (hostIp === undefined || hostIp === '' || hostIp === '0.0.0.0') {
    return '127.0.0.1';
  }
  if (hostIp === '::') return '::1';
  return hostIp;
}

/** The network modes that name no network of the caller. */
const PREDEFINED_NETWORK_MODES = new Set(['default', 'bridge', 'host', 'none']);

/**
 * The names of the networks of a container: its network mode, when it names a
 * network, and each network of its endpoints.
 */
function networksOf(container: ContainerInspectResponse): string[] {
  const mode = container.HostConfig?.NetworkMode;
  const networks = new Set<string>();
  if (
    mode !== undefined &&
    mode !== '' &&
    !PREDEFINED_NETWORK_MODES.has(mode) &&
    !mode.startsWith('container:')
  ) {
    networks.add(mode);
  }
  for (const name of Object.keys(container.NetworkSettings?.Networks ?? {})) {
    networks.add(name);
  }
  return [...networks];
}

/** A DockerEngineError with 404 as a ContainerNotFoundError; each other error as it is. */
function notFoundOr(
  id: string,
  error: unknown,
  method: string,
  path: string,
): unknown {
  if (!(error instanceof DockerEngineError) || error.status !== 404) {
    return error;
  }
  return new ContainerNotFoundError(
    error.message,
    { status: 404, request: { method, path } },
    id,
    { cause: error },
  );
}

/** The states of a container that the engine removes, so it never runs again. A start and an attach call it not found. */
const REMOVED: ReadonlySet<string> = new Set(['removing', 'dead']);

function removed(
  { id }: Container,
  state: string,
  request: { method: string; path: string },
  cause?: DockerEngineError,
): ContainerNotFoundError {
  return new ContainerNotFoundError(
    `The container ${id} is ${state}.`,
    { status: cause?.status, request },
    id,
    { cause },
  );
}

/** The ContainerNotRunningError of a 409, or of a 404 of an exec start, with the state of an inspect. */
async function notRunning(
  container: Container,
  error: DockerEngineError,
  options: RequestOptions,
): Promise<ContainerNotRunningError> {
  const state = (await container.inspect(options)).State?.Status ?? '';
  return new ContainerNotRunningError(
    error.message,
    { status: error.status, request: error.request },
    container.id,
    state,
    { cause: error },
  );
}

/**
 * The attach of `attach()` and of `run()`. `starting` has the `ref` of the
 * requests until the attach stands, and `options` the one after it.
 */
async function attachTo(
  client: EngineClient,
  container: Container,
  options: RequestOptions & { stdin?: boolean },
  starting: RequestOptions,
): Promise<ContainerProcess> {
  const { signal } = options;
  const containerPath = `/containers/${encodeURIComponent(container.id)}`;
  const stdin = options.stdin === true;
  const method = 'POST';
  const path = `${containerPath}/attach`;
  const { State, Config } = await container.inspect(starting);
  const state = State?.Status ?? '';
  if (REMOVED.has(state)) throw removed(container, state, { method, path });
  if (state !== 'created' && state !== 'running') {
    throw new ContainerNotRunningError(
      `The container ${container.id} is ${state}.`,
      { status: undefined, request: { method, path } },
      container.id,
      state,
    );
  }
  // The engine sends the headers of a wait when the wait is in place, so a
  // start() after attach() resolves cannot pass before it.
  const waiting = await client
    .stream('POST', `${containerPath}/wait`, {
      query: { condition: state === 'created' ? 'next-exit' : 'not-running' },
      signal,
      ref: starting.ref,
    })
    .catch((error: unknown) => {
      throw notFoundOr(container.id, error, 'POST', `${containerPath}/wait`);
    });
  if (options.ref === false) client.unref(waiting.socket);
  const connection = await client
    .hijack(method, path, {
      query: { stream: 1, stdout: 1, stderr: 1, stdin: stdin ? 1 : 0 },
      signal,
      ref: starting.ref,
    })
    .catch(async (error: unknown) => {
      waiting.destroy();
      if (error instanceof DockerEngineError && error.status === 409) {
        const stopped = await notRunning(container, error, starting);
        throw REMOVED.has(stopped.state)
          ? removed(container, stopped.state, { method, path }, error)
          : stopped;
      }
      throw notFoundOr(container.id, error, method, path);
    });
  if (options.ref === false) client.unref(connection.socket);
  return new ContainerProcess(connection, {
    stdin,
    tty: Config?.Tty ?? false,
    signal,
    exitCode: async (outputEnded) => {
      outputEnded.catch(() => waiting.destroy());
      const chunks = await Array.fromAsync(waiting, (chunk) =>
        Buffer.from(chunk),
      );
      const answer: unknown = JSON.parse(
        Buffer.concat(chunks).toString('utf8'),
      );
      const code: unknown = Reflect.get(Object(answer), 'StatusCode');
      if (typeof code !== 'number')
        throw new DockerError(
          'The engine answered the wait for a container with no exit code.',
        );
      return code;
    },
  });
}

/** A container, by the ID that the engine gave it. It has no disposal. */
export class Container {
  readonly id: string;
  readonly #client: EngineClient;
  readonly #clock: WallClock;

  constructor(client: EngineClient, id: string, clock: WallClock) {
    this.#client = client;
    this.id = id;
    this.#clock = clock;
  }

  get #path(): string {
    return `/containers/${encodeURIComponent(this.id)}`;
  }

  async inspect(
    options: RequestOptions = {},
  ): Promise<ContainerInspectResponse> {
    const method = 'GET';
    const path = `${this.#path}/json`;
    const response = await this.#client.exchange(method, path, {
      ...options,
      ref: options.ref,
    });
    this.#throwUnless(response, method, path);
    return parseBody(response, isContainerInspect);
  }

  /**
   * Resolves for 304 (already running). A 409 of a container whose removal
   * is in progress is a ContainerNotFoundError: an inspect finds it gone,
   * 'removing' or 'dead'. A 404 is a missing container or a
   * missing network: an inspect of the container tells which, and a lookup of
   * each of its networks names the missing one. An engine in swarm mode
   * answers a missing network with 500 ("Could not attach to network", probed
   * at API 1.51), so a 500 gets the same lookup.
   */
  async start(options: RequestOptions = {}): Promise<void> {
    const { signal, ref } = options;
    const method = 'POST';
    const path = `${this.#path}/start`;
    const response = await this.#client.exchange(method, path, { signal, ref });
    if (response.status === 304 || isSuccess(response)) return;
    const error = this.#client.error(response, method, path);
    if (response.status === 409) throw await this.#removedOr(error, options);
    if (response.status !== 404 && response.status !== 500) {
      throw bindSourceOr(error);
    }
    const inspect = await this.#client.exchange('GET', `${this.#path}/json`, {
      signal,
      ref,
    });
    if (inspect.status === 404 && response.status === 404) {
      this.#throwUnless(response, method, path);
    }
    if (!isSuccess(inspect)) throw bindSourceOr(error);
    const container = parseBody(inspect, isContainerInspect);
    for (const network of networksOf(container)) {
      const lookup = await this.#client.exchange(
        'GET',
        `/networks/${encodeURIComponent(network)}`,
        { signal, ref },
      );
      if (lookup.status === 404) {
        throw new NetworkNotFoundError(
          error.message,
          { status: response.status, request: { method, path } },
          network,
          { cause: error },
        );
      }
    }
    throw bindSourceOr(error);
  }

  /** Resolves for 304 (already stopped). t: seconds before the engine kills the main process. */
  async stop(options: RequestOptions & { t?: number } = {}): Promise<void> {
    const method = 'POST';
    const path = `${this.#path}/stop`;
    const response = await this.#client.exchange(method, path, {
      query: { t: options.t },
      signal: options.signal,
      ref: options.ref,
    });
    if (response.status === 304) return;
    this.#throwUnless(response, method, path);
  }

  async restart(options: RequestOptions & { t?: number } = {}): Promise<void> {
    await this.#post('restart', { t: options.t }, options);
  }

  /** A 409 means that the container does not run: an inspect gives its state. */
  async kill(
    processSignal = 'SIGKILL',
    options: RequestOptions = {},
  ): Promise<void> {
    const method = 'POST';
    const path = `${this.#path}/kill`;
    const response = await this.#client.exchange(method, path, {
      query: { signal: processSignal },
      signal: options.signal,
      ref: options.ref,
    });
    if (response.status === 409) {
      throw await notRunning(
        this,
        this.#client.error(response, method, path),
        options,
      );
    }
    this.#throwUnless(response, method, path);
  }

  async pause(options: RequestOptions = {}): Promise<void> {
    await this.#post('pause', {}, options);
  }

  async unpause(options: RequestOptions = {}): Promise<void> {
    await this.#post('unpause', {}, options);
  }

  /** The engine gives a name to one container at a time: a taken name is a NameConflictError, and this container keeps its own. */
  async rename(name: string, options: RequestOptions = {}): Promise<void> {
    const method = 'POST';
    const path = `${this.#path}/rename`;
    const response = await this.#client.exchange(method, path, {
      query: { name },
      signal: options.signal,
      ref: options.ref,
    });
    if (response.status === 409) {
      const error = this.#client.error(response, method, path);
      throw new NameConflictError(
        error.message,
        { status: 409, request: { method, path } },
        'container',
        name,
        { cause: error },
      );
    }
    this.#throwUnless(response, method, path);
  }

  /**
   * What the container uses, read once. The engine reads it from the running
   * container, so one that does not run has used 0, also after it ran.
   */
  async stats(options: RequestOptions = {}): Promise<ContainerStatsResponse> {
    const method = 'GET';
    const path = `${this.#path}/stats`;
    const response = await this.#client.exchange(method, path, {
      // Without one-shot, the engine waits a second for a reading to compare with.
      query: { stream: false, 'one-shot': true },
      signal: options.signal,
      ref: options.ref,
    });
    this.#throwUnless(response, method, path);
    return parseBody(response, isContainerStats);
  }

  async wait(
    options: RequestOptions & {
      condition?: 'not-running' | 'next-exit' | 'removed';
    } = {},
  ): Promise<ContainerWaitResponse> {
    const method = 'POST';
    const path = `${this.#path}/wait`;
    const response = await this.#client.exchange(method, path, {
      query: { condition: options.condition },
      signal: options.signal,
      ref: options.ref,
    });
    this.#throwUnless(response, method, path);
    return parseBody(response, isContainerWait);
  }

  /**
   * Makes an image of the filesystem and the configuration of the container,
   * created, running or stopped, as `docker commit` does. reference:
   * 'repository:tag'; with no tag, the engine tags it 'latest'; with no
   * reference, the image has no name. changes: Dockerfile instructions, such
   * as 'ENV A=1'. pause: the engine pauses a running container during the
   * commit unless it is false. Images have no owner, so the caller removes it.
   */
  async commit(
    options: RequestOptions & {
      reference?: string;
      comment?: string;
      changes?: string[];
      pause?: boolean;
    } = {},
  ): Promise<ImageID> {
    const { reference, comment, changes, pause, signal, ref } = options;
    const { repository, tag } =
      reference === undefined
        ? { repository: undefined, tag: undefined }
        : splitReference(reference);
    const method = 'POST';
    const path = '/commit';
    const response = await this.#client.exchange(method, path, {
      query: {
        container: this.id,
        repo: repository,
        tag,
        comment,
        changes,
        pause,
      },
      signal,
      ref,
    });
    this.#throwUnless(response, method, path);
    const { Id } = parseBody(response, isCreated);
    return { ID: Id };
  }

  /**
   * Resolves for 404. A 409 is a removal that is already in progress, or,
   * without `force`, a container that runs: an inspect tells which. For a
   * removal in progress, it inspects the container until it is gone, and
   * when the other removal ends and leaves the container, it sends a forced
   * removal again. A container
   * that runs or is paused rejects with ContainerRunningError. The engine
   * gives the state 'running' while it kills the container for a forced
   * removal, so with `force` the state alone does not tell: it waits.
   */
  async remove(
    options: RequestOptions & { force?: boolean; v?: boolean } = {},
  ): Promise<void> {
    const { force, signal, ref = true } = options;
    const method = 'DELETE';
    const path = this.#path;
    const response = await this.#client.exchange(method, path, {
      query: { force, v: options.v },
      signal,
      ref,
    });
    if (isSuccess(response) || response.status === 404) return;
    const error = this.#client.error(response, method, path);
    if (response.status !== 409) throw error;
    const inspect = await this.#client.exchange('GET', `${path}/json`, {
      signal,
      ref,
    });
    if (inspect.status === 404) return;
    const state = isSuccess(inspect)
      ? parseBody(inspect, isContainerInspect).State
      : undefined;
    const runs = state?.Running === true || state?.Paused === true;
    if (force !== true && runs) {
      throw new ContainerRunningError(
        error.message,
        { status: 409, request: { method, path } },
        this.id,
        { cause: error },
      );
    }
    // A wait for 'removed' never returns when the other removal fails at its
    // kill or its stop: Moby then wakes no wait and sends no event
    // (cleanupContainer in daemon/delete.go). Thus inspects tell when the
    // container is gone.
    await poll(
      async () => {
        const current = await this.#client.exchange('GET', `${path}/json`, {
          signal,
          ref,
        });
        if (current.status === 404) return true;
        if (!isSuccess(current)) {
          throw this.#client.error(current, 'GET', `${path}/json`);
        }
        const status = parseBody(current, isContainerInspect).State?.Status;
        if (status === 'removing') return undefined;
        // The other removal ended and the container stays: remove it again.
        const again = await this.#client.exchange(method, path, {
          query: { force: true, v: options.v },
          signal,
          ref,
        });
        if (isSuccess(again) || again.status === 404) return true;
        if (again.status === 409) return undefined;
        throw this.#client.error(again, method, path);
      },
      { interval: REMOVAL_POLL_MS, signal, clock: this.#clock, ref },
    );
  }

  /** The published binding of a port of the container; undefined when it is not published. The IPv4 binding comes first. */
  async port(
    containerPort: number,
    protocol: 'tcp' | 'udp' = 'tcp',
    options: RequestOptions = {},
  ): Promise<{ host: string; port: number } | undefined> {
    const { NetworkSettings } = await this.inspect(options);
    const bindings = (
      NetworkSettings?.Ports?.[`${containerPort}/${protocol}`] ?? []
    ).filter(({ HostPort }) => HostPort !== undefined && HostPort !== '');
    const binding =
      bindings.find((each) => !each.HostIp?.includes(':')) ?? bindings[0];
    if (binding === undefined) return undefined;
    return {
      host: reachableHost(binding.HostIp),
      port: Number(binding.HostPort),
    };
  }

  /** The logs until now. */
  async logs(options: RequestOptions & LogQuery = {}): Promise<Output> {
    return readOutput(this.#logs(false, options));
  }

  /**
   * The logs until now, chunk by chunk, for output that does not fit in memory.
   * The iteration ends when the engine has sent what it has, also while the
   * container runs.
   */
  readLogs(
    options: RequestOptions & LogQuery = {},
  ): AsyncIterable<OutputChunk> {
    return this.#logs(false, options);
  }

  /** The logs as the container writes them. The iteration ends when the container stops. */
  followLogs(
    options: RequestOptions & LogQuery = {},
  ): AsyncIterable<OutputChunk> {
    return this.#logs(true, options);
  }

  async *#logs(
    follow: boolean,
    options: RequestOptions & LogQuery,
  ): AsyncGenerator<OutputChunk> {
    const { tail, since, timestamps, ...request } = options;
    const tty = (await this.inspect(request)).Config?.Tty ?? false;
    const method = 'GET';
    const path = `${this.#path}/logs`;
    const response = await this.#client
      .stream(method, path, {
        query: {
          stdout: 1,
          stderr: 1,
          follow: follow ? 1 : 0,
          tail,
          since,
          timestamps,
        },
        signal: request.signal,
        ref: request.ref,
      })
      .catch(async (error: unknown) => {
        if (error instanceof DockerEngineError && error.status === 409)
          throw await this.#removedOr(error, request);
        throw notFoundOr(this.id, error, method, path);
      });
    yield* outputChunks(response, tty);
  }

  /** Runs a command in the container and reads its output to the end. stdin is sent, and then the input ends. */
  async exec(
    body: ExecConfig,
    options: RequestOptions & { stdin?: string | Uint8Array } = {},
  ): Promise<ExecResult> {
    const { stdin } = options;
    const process = await this.#spawn(
      body,
      { ...options, stdin: stdin !== undefined },
      options,
    );
    const input = process.stdin;
    if (input === undefined || stdin === undefined) return process.collect();
    const bytes =
      typeof stdin === 'string' ? new TextEncoder().encode(stdin) : stdin;
    const writing = (async () => {
      const writer = input.getWriter();
      await writer.write(bytes);
      await writer.close();
    })();
    // A command can end before it reads all of its input, such as `true` or
    // `head -c1`. The write then fails, and that is not an error of the call:
    // the result stands, unless the output can be incomplete, and then
    // collect() rejects with IncompleteOutputError (ADR 0012).
    const [result] = await Promise.allSettled([process.collect(), writing]);
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  }

  /**
   * Runs a command in the container and gives its container process while it
   * runs. With `ref: false`, the process of the command and the inspects of
   * its exit code do not keep this process running. The call itself does until
   * it resolves, as `attach()` does.
   */
  async spawn(
    body: ExecConfig,
    options: RequestOptions & { stdin?: boolean } = {},
  ): Promise<ExecProcess> {
    return this.#spawn(body, options, { ...options, ref: true });
  }

  /** `starting` has the `ref` of the requests until the command runs, and `options` the one after it. */
  async #spawn(
    body: ExecConfig,
    options: RequestOptions & { stdin?: boolean },
    starting: RequestOptions,
  ): Promise<ExecProcess> {
    const { signal, ref } = options;
    const stdin = options.stdin === true;
    const method = 'POST';
    const path = `${this.#path}/exec`;
    const created = await this.#client.exchange(method, path, {
      body: {
        ...body,
        AttachStdin: stdin,
        AttachStdout: true,
        AttachStderr: true,
      },
      signal,
      ref: starting.ref,
    });
    if (created.status === 409) {
      throw await notRunning(
        this,
        this.#client.error(created, method, path),
        starting,
      );
    }
    this.#throwUnless(created, method, path);
    const { Id } = parseBody(created, isCreated);
    const exec = `/exec/${encodeURIComponent(Id)}`;
    const execState = `${exec}/json`;
    const tty = body.Tty ?? false;
    // The container can stop between the create and the start of the exec:
    // the start then gets 409, or 404 once the engine dropped the exec with
    // its container, or the engine refuses it inside the output, which only
    // the exit code tells (measured on Moby 29.9.3, #7344).
    const connection = await this.#client
      .hijack('POST', `${exec}/start`, {
        body: { Detach: false, Tty: tty },
        signal,
        ref: starting.ref,
      })
      .catch(async (error: unknown) => {
        if (
          error instanceof DockerEngineError &&
          (error.status === 409 || error.status === 404)
        ) {
          throw await notRunning(this, error, starting);
        }
        throw error;
      });
    if (ref === false) this.#client.unref(connection.socket);
    const inspectExec = async (
      request: RequestOptions,
    ): Promise<ExecInspectResponse> => {
      const response = await this.#client.exchange('GET', execState, {
        ...request,
        ref: request.ref,
      });
      if (isSuccess(response)) {
        return parseBody(response, isExecInspect);
      }
      const error = this.#client.error(response, 'GET', execState);
      // The engine drops an exec with its container: an inspect of the
      // container rejects with ContainerNotFoundError when it is gone.
      if (response.status === 404) await this.inspect(request);
      throw error;
    };
    return new ExecProcess(connection, {
      stdin,
      tty,
      signal,
      id: Id,
      inspect: inspectExec,
      exitCode: async (outputEnded) => {
        await outputEnded;
        for (;;) {
          const inspect = await inspectExec(options);
          if (!inspect.Running && inspect.ExitCode !== null) {
            const refusedInOutput =
              inspect.ExitCode === UNKNOWN_EXEC_START_ERROR &&
              inspect.Pid === 0;
            if (!refusedInOutput) return inspect.ExitCode;
            const state = (await this.inspect(options)).State?.Status ?? '';
            if (state === 'running') return inspect.ExitCode;
            throw new ContainerNotRunningError(
              `The engine refused the start of the exec ${Id} in its output: the exec ended with exit code ${UNKNOWN_EXEC_START_ERROR} and no process, and the container is ${state}`,
              { status: 101, request: { method, path: `${exec}/start` } },
              this.id,
              state,
            );
          }
          await delay(EXEC_EXIT_DELAY_MS, { clock: this.#clock, signal, ref });
        }
      },
    });
  }

  /**
   * Attaches to the output of the container. For a created container, the
   * exit code is the code of its next exit, so attach before start(). For a
   * running container, it is the code when the container stops. A container
   * that the engine removes rejects with ContainerNotFoundError, as start()
   * does. An exited or a paused container rejects with ContainerNotRunningError: Moby gives no
   * 409 for an attach to an exited container, so the state of an inspect
   * decides. With `ref: false`, the attach does not keep the process
   * running, as an idle connection does not. The call itself does until it
   * resolves, so a process that only waits for its attach gets it (ADR 0021).
   */
  async attach(
    options: RequestOptions & { stdin?: boolean } = {},
  ): Promise<ContainerProcess> {
    return attachTo(this.#client, this, options, { ...options, ref: true });
  }

  /**
   * The path stat of a path in the container: HEAD of the archive. undefined
   * for 404, for a missing path and for a missing container alike (ADR 0013).
   */
  async stat(
    path: string,
    options: RequestOptions = {},
  ): Promise<ContainerPathStat | undefined> {
    const method = 'HEAD';
    const requestPath = `${this.#path}/archive`;
    const response = await this.#client.exchange(method, requestPath, {
      query: { path },
      signal: options.signal,
      ref: options.ref,
    });
    if (response.status === 404) return undefined;
    const stat = isSuccess(response) ? pathStat(response.headers) : undefined;
    if (stat !== undefined) return stat;
    // An answer to HEAD has no body, so the message is written here.
    throw new DockerEngineError(
      `The engine answered ${response.status} to the stat of ${path} in the container ${this.id}.`,
      {
        status: response.status,
        request: { method, path: requestPath },
      },
    );
  }

  /** The bytes of one regular file. A directory, a link and each other kind of entry reject with NotAFileError. */
  async readFile(
    path: string,
    options: RequestOptions = {},
  ): Promise<Uint8Array> {
    const method = 'GET';
    const requestPath = `${this.#path}/archive`;
    const response = await this.#archive(path, options);
    let first = true;
    try {
      // unpackTar reads the answer to its end, which leaves an idle connection for the next request of the caller.
      const [file] = await unpackTar(ReadableStream.from(bytesOf(response)), {
        strict: true,
        // The first entry of the archive is the path itself, so a directory fails before its tree comes.
        filter: (header) => {
          if (!first) return false;
          first = false;
          if (header.type === 'file') return true;
          const kind = notAFileKind(header);
          throw new NotAFileError(
            `${path} in the container ${this.id} is a ${kind}, not a regular file.`,
            {
              status: response.statusCode,
              request: { method, path: requestPath },
            },
            this.id,
            path,
            kind,
          );
        },
      });
      if (file?.data === undefined) {
        throw new DockerError(
          `The archive of ${path} in the container ${this.id} has no entry.`,
        );
      }
      return file.data;
    } catch (error) {
      // A failure of the response itself stays as it is; a failure of the decoder is a broken archive.
      if (error instanceof DockerError || response.errored !== null) {
        throw error;
      }
      throw new DockerError(
        `The archive of ${path} in the container ${this.id} is not a valid tar archive.`,
        { cause: error },
      );
    }
  }

  /**
   * Sends one archive of the files. It extracts the archive in the deepest
   * directory that holds each entry and that exists, which stat() finds. The
   * engine creates each parent directory that an entry implies below it.
   * With copyUIDGID, each entry belongs to the user of the container
   * (Config.User), and so does each directory that the write creates: the
   * archive lists it, because the engine creates an implied directory as root.
   */
  writeFiles(files: ContainerFile[], options?: RequestOptions): Promise<void>;
  writeFiles(
    files: ContainerUserFile[],
    options: RequestOptions & { copyUIDGID: true },
  ): Promise<void>;
  async writeFiles(
    files: ContainerFile[],
    options: RequestOptions & { copyUIDGID?: true } = {},
  ): Promise<void> {
    if (files.length === 0) return;
    const mtime = new Date(this.#clock.Date.now());
    const absolute = files.map((file) => ({
      file,
      path: posix.resolve('/', file.path),
    }));
    const exists = new Map<string, boolean>();
    let directory = commonDirectory(
      absolute.map(({ path }) => posix.dirname(path)),
    );
    while (
      directory !== '/' &&
      (await this.stat(directory, options)) === undefined
    ) {
      exists.set(directory, false);
      directory = posix.dirname(directory);
    }
    const created = options.copyUIDGID
      ? (await this.#createdDirectories(absolute, directory, exists, options))
          .filter((path) => !absolute.some((entry) => entry.path === path))
          .map((path): { file: ContainerFile; path: string } => ({
            file: { path, directory: true },
            path,
          }))
      : [];
    const entries = [...created, ...absolute].map(
      ({ file, path }): TarEntry => {
        const name = posix.relative(directory, path);
        const shared = { uid: file.uid ?? 0, gid: file.gid ?? 0, mtime };
        if ('directory' in file) {
          return {
            header: {
              ...shared,
              name: `${name}/`,
              type: 'directory',
              size: 0,
              mode: file.mode ?? 0o755,
            },
          };
        }
        const data =
          typeof file.data === 'string'
            ? new TextEncoder().encode(file.data)
            : file.data;
        return {
          header: {
            ...shared,
            name,
            type: 'file',
            size: data.byteLength,
            mode: file.mode ?? 0o644,
          },
          body: data,
        };
      },
    );
    await this.putArchive(directory, await packTar(entries), {
      ...options,
      noOverwriteDirNonDir: true,
    });
  }

  /**
   * The directories below `root` that hold an entry and do not exist, parents
   * first. An existing directory stays out: as an entry, copyUIDGID would give
   * it to the user of the container.
   */
  async #createdDirectories(
    entries: { path: string }[],
    root: string,
    exists: Map<string, boolean>,
    options: RequestOptions,
  ): Promise<string[]> {
    for (const { path } of entries) {
      for (
        let directory = posix.dirname(path);
        directory !== root && !exists.has(directory);
        directory = posix.dirname(directory)
      ) {
        const found = (await this.stat(directory, options)) !== undefined;
        exists.set(directory, found);
        if (found) break;
      }
    }
    return [...exists]
      .filter(([, found]) => !found)
      .map(([directory]) => directory)
      .toSorted();
  }

  /** The tar stream of a path in the container: a file, or a directory with its tree. */
  async getArchive(
    path: string,
    options: RequestOptions = {},
  ): Promise<ReadableStream<Uint8Array>> {
    return ReadableStream.from(bytesOf(await this.#archive(path, options)));
  }

  /**
   * Extracts a tar archive in a directory of the container. With copyUIDGID,
   * each entry belongs to the user of the container (Config.User), not to
   * the owner in the archive. With noOverwriteDirNonDir, the engine does not
   * replace a directory with a file, or a file with a directory. writeFiles()
   * always sends it, so it rejects with DockerEngineError on such a conflict
   * and on a directory entry onto a symlink to a directory. The entries before
   * the conflict stay written.
   */
  async putArchive(
    directory: string,
    archive: ReadableStream<Uint8Array> | Uint8Array,
    options: RequestOptions & {
      copyUIDGID?: boolean;
      noOverwriteDirNonDir?: boolean;
    } = {},
  ): Promise<void> {
    const { signal, ref } = options;
    const method = 'PUT';
    const requestPath = `${this.#path}/archive`;
    const response = await this.#client.exchange(method, requestPath, {
      query: {
        path: directory,
        copyUIDGID: options.copyUIDGID === true ? 1 : undefined,
        noOverwriteDirNonDir:
          options.noOverwriteDirNonDir === true ? 1 : undefined,
      },
      content: { type: 'application/x-tar', data: archive },
      signal,
      ref,
    });
    if (isSuccess(response)) return;
    const error = this.#client.error(response, method, requestPath);
    if (response.status === 404) {
      throw await this.#fileNotFound(error, directory, options);
    }
    // Moby answers a refused extraction with 400; the reference says 403.
    if (response.status !== 400 && response.status !== 403) throw error;
    const inspect = await this.#client.exchange('GET', `${this.#path}/json`, {
      signal,
      ref,
    });
    if (inspect.status === 404) {
      throw new ContainerNotFoundError(error.message, error, this.id, {
        cause: error,
      });
    }
    if (
      isSuccess(inspect) &&
      isReadOnly(parseBody(inspect, isContainerInspect), directory)
    ) {
      throw new ReadOnlyPathError(error.message, error, this.id, directory, {
        cause: error,
      });
    }
    throw error;
  }

  /** The answer of GET of the archive of a path, with 404 as ContainerNotFoundError or PathNotFoundError. */
  async #archive(
    path: string,
    options: RequestOptions,
  ): Promise<IncomingMessage> {
    try {
      return await this.#client.stream('GET', `${this.#path}/archive`, {
        query: { path },
        signal: options.signal,
        ref: options.ref,
      });
    } catch (error) {
      if (error instanceof DockerEngineError && error.status === 404) {
        throw await this.#fileNotFound(error, path, options);
      }
      throw error;
    }
  }

  /** A 404 of a file request: an inspect tells a missing container from a missing path. */
  async #fileNotFound(
    error: DockerEngineError,
    path: string,
    options: RequestOptions,
  ): Promise<DockerEngineError> {
    const inspect = await this.#client.exchange('GET', `${this.#path}/json`, {
      signal: options.signal,
      ref: options.ref,
    });
    if (inspect.status === 404) {
      return new ContainerNotFoundError(error.message, error, this.id, {
        cause: error,
      });
    }
    return new PathNotFoundError(error.message, error, this.id, path, {
      cause: error,
    });
  }

  /**
   * A 409 of a start or of the logs: a ContainerNotFoundError when an inspect finds the
   * container gone, 'removing' or 'dead'; the error as it is otherwise, for
   * example for a paused container. The engine marks the container dead
   * during a removal and clears 'removing' at its end, so an inspect that
   * waits on the lock of the container can read 'dead'. The engine never
   * starts a dead container.
   */
  async #removedOr(
    error: DockerEngineError,
    options: RequestOptions,
  ): Promise<DockerEngineError> {
    const inspect = await this.#client.exchange('GET', `${this.#path}/json`, {
      signal: options.signal,
      ref: options.ref,
    });
    const status = isSuccess(inspect)
      ? parseBody(inspect, isContainerInspect).State?.Status
      : undefined;
    const gone =
      inspect.status === 404 || (status !== undefined && REMOVED.has(status));
    if (!gone) return error;
    return new ContainerNotFoundError(error.message, error, this.id, {
      cause: error,
    });
  }

  async #post(
    action: string,
    query: Record<string, number | undefined>,
    options: RequestOptions,
  ): Promise<void> {
    const method = 'POST';
    const path = `${this.#path}/${action}`;
    const response = await this.#client.exchange(method, path, {
      query,
      signal: options.signal,
      ref: options.ref,
    });
    this.#throwUnless(response, method, path);
  }

  /** A 2xx passes; a 404 is a ContainerNotFoundError; each other status is a DockerEngineError. */
  #throwUnless(response: EngineResponse, method: string, path: string): void {
    if (isSuccess(response)) return;
    const error = this.#client.error(response, method, path);
    if (response.status === 404) {
      throw new ContainerNotFoundError(
        error.message,
        { status: 404, request: { method, path } },
        this.id,
        { cause: error },
      );
    }
    throw error;
  }
}

/** A container that this handle created. Disposal removes it with its anonymous volumes. */
export class OwnedContainer extends Container implements AsyncDisposable {
  /** remove({ force: true, v: true }) */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.remove({ force: true, v: true });
  }
}

/** The containers of one engine. */
export class Containers {
  readonly #client: EngineClient;
  readonly #images: Images;
  readonly #clock: WallClock;

  constructor(client: EngineClient, images: Images, clock: WallClock) {
    this.#client = client;
    this.#images = images;
    this.#clock = clock;
  }

  async create(
    body: ContainerCreateRequest,
    options: RequestOptions & { name?: string; platform?: string } = {},
  ): Promise<OwnedContainer> {
    const { name, platform, ...request } = options;
    const { signal, ref } = request;
    const method = 'POST';
    const path = '/containers/create';
    for (let first = true; ; first = false) {
      const response = await this.#client.exchange(method, path, {
        query: { name, platform },
        body,
        signal,
        ref,
      });
      if (isSuccess(response)) {
        const { Id } = parseBody(response, isCreated);
        return new OwnedContainer(this.#client, Id, this.#clock);
      }
      const error = this.#client.error(response, method, path);
      const answer = { status: response.status, request: { method, path } };
      if (response.status === 409 && name !== undefined) {
        throw new NameConflictError(error.message, answer, 'container', name, {
          cause: error,
        });
      }
      if (response.status === 404 && body.Image !== undefined) {
        const image = await this.#images.inspect(body.Image, request);
        if (image === undefined) {
          throw new ImageNotFoundError(error.message, answer, body.Image, {
            cause: error,
          });
        }
        // The image came between the create and the inspect, as a pull of
        // another caller lands: create once more, as docker/cli creates once
        // more after its own pull
        // (https://github.com/docker/cli/blob/v29.0.0/cli/command/container/create.go#L342-L363).
        if (first) continue;
      }
      throw bindSourceOr(error);
    }
  }

  /**
   * Creates the container, attaches to its output, starts it, waits for its
   * end, and removes it. A non-zero exit code is data. A failure and a cancel
   * also remove the container, and end the attach.
   */
  async run(
    body: ContainerCreateRequest,
    options: RequestOptions & { name?: string; platform?: string } = {},
  ): Promise<ExecResult> {
    const container = await this.create(body, options);
    // The engine never ends the attach of a start that it refuses at its
    // checks, such as a bind source that is gone, also not when it removes
    // the container: Moby 29.9.3 refuses the start before containerStart,
    // whose cleanup closes the streams
    // (https://github.com/moby/moby/blob/docker-v29.9.3/daemon/start.go#L71-L72).
    // The run of docker/cli also ends its attach when the start fails
    // (https://github.com/docker/cli/blob/v29.0.0/cli/command/container/run.go#L198-L205).
    const attachment = new AbortController();
    const { signal, ref = true } = options;
    try {
      const attaching = {
        ref,
        signal: AbortSignal.any(
          signal === undefined
            ? [attachment.signal]
            : [signal, attachment.signal],
        ),
      };
      const process = await attachTo(
        this.#client,
        container,
        attaching,
        attaching,
      );
      await container.start(options);
      return await process.collect();
    } finally {
      attachment.abort();
      await container.remove({ force: true, v: true, ref });
    }
  }

  /** Creates the container, or gives the one that has the name. The container that exists wins. */
  async createOrGet(
    body: ContainerCreateRequest,
    options: RequestOptions & { name: string; platform?: string },
  ): Promise<Created<'container', OwnedContainer, Container>> {
    const { signal, ref } = options;
    for (;;) {
      try {
        return { created: true, container: await this.create(body, options) };
      } catch (error) {
        if (!(error instanceof NameConflictError)) throw error;
      }
      // A competing create reserves the name before an inspect finds it.
      const container = await this.find(options.name, options);
      if (container) return { created: false, container };
      await delay(NAME_RACE_DELAY_MS, { clock: this.#clock, signal, ref });
    }
  }

  /** One inspect: a handle with the ID of the engine, or undefined for 404. */
  async find(
    nameOrId: string,
    options: RequestOptions = {},
  ): Promise<Container | undefined> {
    const method = 'GET';
    const path = `/containers/${encodeURIComponent(nameOrId)}/json`;
    const response = await this.#client.exchange(method, path, {
      ...options,
      ref: options.ref,
    });
    if (response.status === 404) return undefined;
    if (!isSuccess(response)) throw this.#client.error(response, method, path);
    const { Id } = parseBody(response, isContainerInspect);
    return new Container(this.#client, Id, this.#clock);
  }

  /** One inspect: the answer of the engine, or undefined for 404. */
  async inspect(
    nameOrId: string,
    options: RequestOptions = {},
  ): Promise<ContainerInspectResponse | undefined> {
    const method = 'GET';
    const path = `/containers/${encodeURIComponent(nameOrId)}/json`;
    const response = await this.#client.exchange(method, path, {
      ...options,
      ref: options.ref,
    });
    if (response.status === 404) return undefined;
    if (!isSuccess(response)) throw this.#client.error(response, method, path);
    return parseBody(response, isContainerInspect);
  }

  async list(
    options: RequestOptions & { all?: boolean; filters?: Filters } = {},
  ): Promise<ContainerSummary[]> {
    return this.#client.json('GET', '/containers/json', isContainerList, {
      query: { all: options.all, filters: options.filters },
      signal: options.signal,
      ref: options.ref,
    });
  }
}
