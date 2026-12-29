import { addAbortListener } from 'node:events';

import { untilAborted } from '@zukhruf/async';
import {
  type CancelOptions,
  type Container,
  type ContainerInspectResponse,
  ContainerNotFoundError,
  type ContainerProcess,
  type Docker,
  type ExecProcess,
  NameConflictError,
  type OwnedContainer,
  type RequestOptions,
} from '@zukhruf/docker';

import { DockerLease } from './docker-lease.ts';

/** Marks each lease. A container that has the name of a lease and not this label is not removed by a waiter. */
export const LEASE_LABEL = 'dev.zukhruf.docker-lease';

/**
 * The value of the label of a lease that an exec holds. Such a lease that runs
 * with no exec has no owner (ADR 0005). Another value says that something else
 * holds the lease, so a waiter cannot tell and waits for its end.
 */
export const HELD_BY_EXEC = 'exec';

/**
 * The keep-alive idle time and interval of Go, which the connections of
 * Testcontainers' Ryuk use (root ADR 0012).
 */
const KEEP_ALIVE_SECONDS = 15;

/** The exit code of a shell for a command that it does not find. */
const TOOL_MISSING = 127;

/** The exit code of a process that SIGKILL ended, as the end of a container ends its execs. */
const KILLED = 137;

/**
 * The first process of a lease. Its byte says that the pipes are there, so the
 * exec can start. Until the line of the owner it reads the attach, and from
 * then on the pipe that only the exec holds open, so there is no moment when
 * nothing holds it. It stays `sh`, with a command after `cat` so that no shell
 * replaces itself: `sh` collects the ended processes of a container that joins
 * its process namespace, and `cat` does not.
 */
const FIRST_PROCESS = `for tool in cat head timeout mkfifo; do command -v $tool > /dev/null || exit ${TOOL_MISSING}; done; mkfifo /lease/held /lease/alive && printf . && read -r _ && { cat /lease/held; exit $?; }`;

/**
 * The exec that holds a lease. Its first byte says that it runs, and its
 * second one that the first process reads the pipe: the open of a pipe waits
 * for the other end. Then `cat` holds the pipe until the connection of the
 * owner ends. The writer beside it sends the keep-alive bytes, and ends with
 * `cat`, whose fd 4 holds its input. It closes its own copy of the held pipe
 * first, else the lease of a dead owner lives up to a second longer. A byte
 * comes at the status of `timeout` at its limit: 124 from GNU `timeout`, 141
 * from BusyBox `timeout`, which gives the status of `head`.
 */
const HOLDER = `printf .; exec 3> /lease/held; printf .; { while :; do timeout -s PIPE ${KEEP_ALIVE_SECONDS} head -c 1 > /dev/null; case $? in 124|141) printf . ;; *) break ;; esac; done; } 3>&- < /lease/alive & exec cat 4> /lease/alive >&3 3>&-`;

/**
 * The ids of the execs that run in an inspected container. Undefined when the
 * answer has no such field: the engine, or a proxy before it, does not tell,
 * and that is not the same as a container with no exec.
 */
export function listedExecs({
  ExecIDs,
}: ContainerInspectResponse): readonly string[] | undefined {
  // Moby gives null for a container with no exec.
  return ExecIDs === null ? [] : ExecIDs;
}

type Output = ReturnType<ContainerProcess[typeof Symbol.asyncIterator]>;

/** Reads the output to its end, so that it never fills, and gives why it ended. */
async function drained(output: Output): Promise<unknown> {
  try {
    while ((await output.next()).done !== true);
    return new Error('The exec that holds the lease ended.');
  } catch (error) {
    return error;
  }
}

export interface LeaseContainerOptions {
  docker: Docker;
  image: string;
  labels: Readonly<Record<string, string>>;
  /** Removes, with no wait, a container that no lease needs any more. */
  discard: (container: Container) => void;
  /** Keeps a container whose removal failed for the next call on the client. */
  keep: (container: Container) => void;
}

/** What holds a container: an exec whose connection this process keeps open. */
interface Hold {
  exec: ExecProcess;
  output: Output;
}

/** A running container that ends with the connection of this process. */
export class LeaseContainer implements AsyncDisposable {
  readonly #container: OwnedContainer;
  readonly #exec: ExecProcess;
  /** Its abort closes the connection of the owner. */
  readonly #connection: AbortController;
  readonly #lost = new AbortController();
  readonly #discard: LeaseContainerOptions['discard'];
  readonly #keep: LeaseContainerOptions['keep'];

  constructor(
    container: OwnedContainer,
    { exec, output }: Hold,
    connection: AbortController,
    { discard, keep }: Pick<LeaseContainerOptions, 'discard' | 'keep'>,
  ) {
    this.#container = container;
    this.#exec = exec;
    this.#connection = connection;
    this.#discard = discard;
    this.#keep = keep;
    void drained(output).then((cause) => {
      // This process closed the connection itself, so it lost nothing.
      if (connection.signal.aborted) return;
      this.#lost.abort(cause);
      // The connection can end and leave the container, at a restart of the engine (ADR 0005).
      discard(container);
    });
  }

  get id(): string {
    return this.#container.id;
  }

  /** Aborts when the container ended or its connection failed, and this process did neither. */
  get lost(): AbortSignal {
    return this.#lost.signal;
  }

  #isLost(): boolean {
    return this.lost.aborted;
  }

  /** The lease of the caller. Its loss names `subject`, by default the id of the container. */
  lease(subject: string = this.id): DockerLease {
    return new DockerLease(this, subject);
  }

  /**
   * `taken` when another container has the name, `ended` when this container
   * is gone. A waiter calls a lease with no exec dead, so a container whose
   * exec the engine does not list never gets the name.
   */
  async claim(
    name: string,
    cancel: CancelOptions,
  ): Promise<'claimed' | 'taken' | 'ended'> {
    try {
      const inspected = await this.#container.inspect(cancel);
      if (this.#isLost() || inspected.State?.Running !== true) return 'ended';
      if (!this.#isListed(inspected))
        throw new Error(
          `The engine does not list the execs of a container, so another process cannot tell that the owner of the lease ${JSON.stringify(name)} lives. A lease with a name is not safe on this engine.`,
        );
      await this.#container.rename(name, cancel);
    } catch (error) {
      if (error instanceof NameConflictError) return 'taken';
      if (error instanceof ContainerNotFoundError) return 'ended';
      throw error;
    }
    return this.#isLost() ? 'ended' : 'claimed';
  }

  async isHeld(options: RequestOptions): Promise<boolean> {
    try {
      const inspected = await this.#container.inspect(options);
      return inspected.State?.Running === true && this.#isListed(inspected);
    } catch (error) {
      if (error instanceof ContainerNotFoundError) return false;
      throw error;
    }
  }

  #isListed(inspected: ContainerInspectResponse): boolean {
    return listedExecs(inspected)?.includes(this.#exec.id) === true;
  }

  /** Closes the connection with no request, as the end of the process does: the engine then removes the container. */
  abandon(): void {
    this.#connection.abort();
  }

  /** Gives the container up with no wait, for a call that fails: an engine that stopped answering cannot hold it back. */
  discard(): void {
    this.abandon();
    this.#discard(this.#container);
  }

  /** Resolves once the engine removed the container. The connection closes too, so the lease ends also when no answer comes. */
  async [Symbol.asyncDispose](): Promise<void> {
    const removed = this.#container[Symbol.asyncDispose]();
    this.abandon();
    try {
      await removed;
    } catch (error) {
      // A restart of the engine can keep the container running. The caller
      // learns of the failure here, so no second request goes now.
      this.#keep(this.#container);
      throw error;
    }
  }
}

/**
 * The create itself takes no signal: the engine can finish a create whose
 * request ended, and nobody would know its container. An abort ends the wait,
 * and the container that still comes is removed.
 */
async function createContainer(
  { docker, image, labels, discard }: LeaseContainerOptions,
  signal: AbortSignal | undefined,
): Promise<OwnedContainer> {
  const creating = docker.containers.create(
    {
      Image: image,
      Entrypoint: ['sh'],
      Cmd: ['-c', FIRST_PROCESS],
      OpenStdin: true,
      StdinOnce: true,
      AttachStdin: true,
      StopSignal: 'SIGKILL',
      // The engine runs a health check as an exec, and a lease with an exec has an owner.
      Healthcheck: { Test: ['NONE'] },
      Labels: { ...labels, [LEASE_LABEL]: HELD_BY_EXEC },
      // An image can have a folder of this name, and the engine takes its mode.
      HostConfig: {
        AutoRemove: true,
        // The engine sets up and removes the networks of containers one by one.
        NetworkMode: 'none',
        Tmpfs: { '/lease': 'mode=1777' },
      },
    },
    { ref: false },
  );
  try {
    return await untilAborted(creating, signal);
  } catch (error) {
    // The caller already has its reason, so a create that failed says nothing new.
    creating.then(discard, () => undefined);
    throw error;
  }
}

/** The next thing that a script of the lease says: its byte, or its end with what the shell wrote to stderr. */
type Said = 'byte' | { ended: string };

async function said(output: Output): Promise<Said> {
  const text = new TextDecoder();
  let message = '';
  for (;;) {
    const chunk = await output.next();
    if (chunk.done === true) return { ended: message.trim() };
    if (chunk.value.stream === 'stdout') return 'byte';
    message += text.decode(chunk.value.data, { stream: true });
  }
}

/** The words of the output until its end, or until its connection is cut. */
async function readWords(output: Output): Promise<string> {
  try {
    for (;;) {
      const next = await said(output);
      if (next !== 'byte') return next.ended;
    }
  } catch {
    return '';
  }
}

/** The end of a message, with the words of the shell when there are any. */
const because = (message: string) => (message === '' ? '.' : `: ${message}`);

/** The first process of a lease failed by itself, so each container of the image fails. */
class FirstProcessError extends Error {
  constructor(image: string, code: number, words: string) {
    super(
      code === TOOL_MISSING
        ? `The image ${JSON.stringify(image)} has no \`cat\`, \`head\`, \`timeout\` or \`mkfifo\` on its PATH, so it cannot hold a lease.`
        : `The container of a lease of the image ${JSON.stringify(image)} ended with the exit code ${code} before it held the lease${because(words)}`,
    );
  }
}

/**
 * Starts the exec and moves the hold of the container from the attach to it.
 * Undefined when something outside ended the container, or when a restart of
 * the engine cut the attach and left it, with a first process that waits for a
 * line that cannot come any more: another container can then hold the lease.
 * A first process that failed by itself rejects, because it fails each time.
 */
async function holdByExec(
  { docker, image, discard }: LeaseContainerOptions,
  container: OwnedContainer,
  { attach, cut }: { attach: ContainerProcess; cut: Promise<string> },
  connection: AbortSignal,
  cancel: CancelOptions,
): Promise<Hold | undefined> {
  const attached = { isCut: false };
  void cut.then(() => (attached.isCut = true));
  /**
   * Looks how the first process ended. Its exit code is the one fact: while a
   * container ends, the engine kills its execs and can still say that it runs.
   */
  const cutOff = async (): Promise<void> => {
    // The wait for the exit is cut with the attach when the engine restarts.
    const [exit] = await Promise.allSettled([attach.exitCode]);
    cancel.signal?.throwIfAborted();
    if (exit.status === 'fulfilled' && ![0, KILLED].includes(exit.value))
      throw new FirstProcessError(image, exit.value, await cut);
  };
  try {
    const exec = await container.spawn(
      { Cmd: ['sh', '-c', HOLDER] },
      { stdin: true, ref: false, signal: connection },
    );
    const output = exec[Symbol.asyncIterator]();
    const next = () =>
      untilAborted(
        Promise.race([said(output), cut.then(() => 'cut' as const)]),
        cancel.signal,
      );
    let answer = await next();
    if (answer === 'byte') {
      // When the write fails, the attach is cut, and the next answer says so.
      await Promise.allSettled([
        attach.stdin?.getWriter().write(new TextEncoder().encode('\n')),
      ]);
      answer = await next();
      if (answer === 'byte') return { exec, output };
    }
    if (answer === 'cut') {
      await cutOff();
      return undefined;
    }
    const code = await exec.exitCode;
    if (code === KILLED) {
      // When the first process still runs, this ends it, with the code of a kill.
      discard(container);
      await cutOff();
      return undefined;
    }
    throw new Error(
      `The exec of a lease of the image ${JSON.stringify(image)} ended with the exit code ${code} before it held the lease${because(answer.ended)}`,
    );
  } catch (error) {
    cancel.signal?.throwIfAborted();
    if (error instanceof FirstProcessError) throw error;
    // An engine that restarted does not know the exec of the one before.
    if (attached.isCut) {
      await cutOff();
      return undefined;
    }
    // Each request about an exec of a container that ends can fail in its own way.
    const state = (await docker.containers.inspect(container.id, cancel))
      ?.State;
    if (state?.Running === true) discard(container);
    await cutOff();
    if (state?.Running !== true) return undefined;
    throw error;
  }
}

/**
 * Creates the container with no name of the caller, attaches, starts it, and
 * holds it by an exec (ADR 0002, ADR 0005). Something else can remove it
 * before it is held, such as a cleanup of containers that never started: then
 * it creates another one.
 */
export async function startLeaseContainer(
  options: LeaseContainerOptions,
  cancel: CancelOptions,
): Promise<LeaseContainer> {
  const { image, discard } = options;
  for (;;) {
    const container = await createContainer(options, cancel.signal);
    const connection = new AbortController();
    // The engine never ends the attach of a container whose start never began
    // (Moby 29.9.3, daemon/start.go), so each path ends it here.
    const attachment = new AbortController();
    try {
      using _cancelled =
        cancel.signal &&
        addAbortListener(cancel.signal, () => {
          attachment.abort();
          connection.abort();
        });
      // The attach comes before the start, so the container never runs with nothing that holds it.
      const attach = await container.attach({
        stdin: true,
        ref: false,
        signal: attachment.signal,
      });
      const output = attach[Symbol.asyncIterator]();
      const ready = said(output);
      ready.catch(() => undefined);
      await container.start(cancel);
      const answer = await untilAborted(ready, cancel.signal);
      if (answer !== 'byte') {
        const code = await attach.exitCode;
        throw new FirstProcessError(image, code, answer.ended);
      }
      const hold = await holdByExec(
        options,
        container,
        { attach, cut: readWords(output) },
        connection.signal,
        cancel,
      );
      cancel.signal?.throwIfAborted();
      if (hold !== undefined) {
        attachment.abort();
        return new LeaseContainer(container, hold, connection, options);
      }
    } catch (error) {
      if (!(error instanceof ContainerNotFoundError)) {
        attachment.abort();
        connection.abort();
        discard(container);
        cancel.signal?.throwIfAborted();
        throw error;
      }
    }
    attachment.abort();
    connection.abort();
    discard(container);
  }
}
