import { addAbortListener } from 'node:events';

import { untilAborted } from '@zukhruf/async';
import {
  type CancelOptions,
  ContainerNotFoundError,
  type Docker,
  NameConflictError,
  type OwnedContainer,
} from '@zukhruf/docker';

import { DockerLeaseWarning } from './docker-lease-warning.ts';
import { DockerLease } from './docker-lease.ts';

/** Marks each lease. A container that has the name of a lease and not this label is not removed by a waiter. */
export const LEASE_LABEL = 'dev.zukhruf.docker-lease';

/**
 * The keep-alive idle time and interval of Go, which the connections of
 * Testcontainers' Ryuk use (root ADR 0012).
 */
const KEEP_ALIVE_SECONDS = 15;

/** The exit code of a shell for a command that it does not find. */
const TOOL_MISSING = 127;

/**
 * `cat` holds the lease until the connection of the owner ends. Its fd 4 holds
 * the pipe to the writer of the keep-alive bytes, so the writer ends with it.
 * A byte comes at the status of `timeout` at its limit: 124 from GNU
 * `timeout`, 141 from BusyBox `timeout`, which gives the status of `head`. The
 * first byte tells the owner that the lease runs.
 */
const COMMAND = `for tool in cat head timeout; do command -v $tool > /dev/null || exit ${TOOL_MISSING}; done; printf .; cat 4>&1 > /dev/null | { while :; do timeout -s PIPE ${KEEP_ALIVE_SECONDS} head -c 1 > /dev/null; case $? in 124|141) printf . ;; *) break ;; esac; done; }`;

async function drained(output: AsyncIterator<unknown>): Promise<void> {
  while ((await output.next()).done !== true);
}

export interface LeaseContainerOptions {
  docker: Docker;
  image: string;
  labels: Readonly<Record<string, string>>;
}

/** A running container that ends with the connection of this process. */
export class LeaseContainer implements AsyncDisposable {
  readonly #container: OwnedContainer;
  /** Aborts when the container ended or its connection failed. */
  readonly #ended: AbortSignal;
  /** Its abort ends the connection of the owner. */
  readonly #attachment: AbortController;

  constructor(
    container: OwnedContainer,
    ended: AbortSignal,
    attachment: AbortController,
  ) {
    this.#container = container;
    this.#ended = ended;
    this.#attachment = attachment;
  }

  /** The lease of the caller. Its loss names `subject`, by default the id of the container. */
  lease(subject: string = this.#container.id): DockerLease {
    return new DockerLease(this.#container, this.#ended, subject);
  }

  /** `taken` when another container has the name, `ended` when this container is gone. */
  async claim(
    name: string,
    cancel: CancelOptions,
  ): Promise<'claimed' | 'taken' | 'ended'> {
    try {
      await this.#container.rename(name, cancel);
    } catch (error) {
      if (error instanceof NameConflictError) return 'taken';
      if (error instanceof ContainerNotFoundError) return 'ended';
      throw error;
    }
    return this.#ended.aborted ? 'ended' : 'claimed';
  }

  /**
   * Gives the container up with no request, as the end of the process does: the
   * engine removes it once the connection ended. A call that fails uses it, so
   * an engine that stopped answering cannot hold back the failure, and a
   * removal that fails cannot replace it.
   */
  abandon(): void {
    this.#attachment.abort();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.#container[Symbol.asyncDispose]();
  }
}

/**
 * The create itself takes no signal: the engine can finish a create whose
 * request ended, and nobody would know its container. An abort ends the wait,
 * and the container that still comes is removed.
 */
async function createContainer(
  { docker, image, labels }: LeaseContainerOptions,
  signal: AbortSignal | undefined,
): Promise<OwnedContainer> {
  const creating = docker.containers.create({
    Image: image,
    Entrypoint: ['sh'],
    Cmd: ['-c', COMMAND],
    OpenStdin: true,
    StdinOnce: true,
    AttachStdin: true,
    StopSignal: 'SIGKILL',
    Labels: { ...labels, [LEASE_LABEL]: '' },
    HostConfig: { AutoRemove: true },
  });
  try {
    return await untilAborted(creating, signal);
  } catch (error) {
    void removeLate(creating);
    throw error;
  }
}

/** Nobody waits for this removal, so a failure is a process warning. */
async function removeLate(creating: Promise<OwnedContainer>): Promise<void> {
  // The caller already has its reason, so a create that failed says nothing new.
  const [created] = await Promise.allSettled([creating]);
  if (created.status === 'rejected') return;
  try {
    await created.value[Symbol.asyncDispose]();
  } catch (error) {
    process.emitWarning(new DockerLeaseWarning(error, created.value.id));
  }
}

/**
 * Creates the container with no name of the caller, attaches, starts it and
 * reads its first byte (ADR 0002). A cleanup of containers that never started
 * can remove it before its start: then it creates another one.
 */
export async function startLeaseContainer(
  options: LeaseContainerOptions,
  cancel: CancelOptions,
): Promise<LeaseContainer> {
  for (;;) {
    const container = await createContainer(options, cancel.signal);
    // The engine never ends the attach of a container whose start never began
    // (Moby 29.9.3, daemon/start.go), so each failed path ends it here.
    const attachment = new AbortController();
    try {
      using _cancelled =
        cancel.signal &&
        addAbortListener(cancel.signal, () => attachment.abort());
      // The attach comes before the start, so the lease never runs without it.
      const attach = await container.attach({
        stdin: true,
        ref: false,
        signal: attachment.signal,
      });
      const output = attach[Symbol.asyncIterator]();
      const first = output.next();
      const finished = Promise.all([
        attach.exitCode,
        first.then(() => drained(output)),
      ]);
      const ended = new AbortController();
      finished.then(
        ([code]) =>
          ended.abort(new Error(`The container exited with the code ${code}.`)),
        (cause: unknown) => ended.abort(cause),
      );
      await container.start(cancel);
      if ((await untilAborted(first, cancel.signal)).done !== true)
        return new LeaseContainer(container, ended.signal, attachment);
      const [code] = await finished;
      throw new Error(
        code === TOOL_MISSING
          ? `The image ${JSON.stringify(options.image)} has no \`cat\`, \`head\` or \`timeout\` on its PATH, so it cannot hold a lease.`
          : `The container of a lease of the image ${JSON.stringify(options.image)} ended with the exit code ${code} before it ran.`,
      );
    } catch (error) {
      attachment.abort();
      if (error instanceof ContainerNotFoundError) continue;
      // The end of the attach removes only a container that started.
      void removeLate(Promise.resolve(container));
      cancel.signal?.throwIfAborted();
      throw error;
    }
  }
}
