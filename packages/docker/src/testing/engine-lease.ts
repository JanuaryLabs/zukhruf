import { Latch } from '@zukhruf/async';

import {
  type CancelOptions,
  ContainerNotFoundError,
  type ContainerProcess,
  type Docker,
  type OwnedContainer,
} from '../index.ts';

/** The smallest image with `sh`, `cat`, `head` and `timeout`. A missing image is pulled by the caller. */
export const LEASE_IMAGE = 'busybox:1.37.0';

/**
 * The seconds between two keep-alive bytes of a lease (root ADR 0012): the
 * keep-alive idle time and interval of Go, which the connections of Ryuk use.
 */
const KEEP_ALIVE_INTERVAL = 15;

/**
 * The command of a lease. `cat` holds the lease until the attach ends. While
 * `cat` runs, the shell writes one keep-alive byte to the attach each
 * KEEP_ALIVE_INTERVAL seconds, so the kernel of the engine's host ends the
 * connection of a holder that went away with no close (root ADR 0012). `cat`
 * writes to `/dev/null`, and its fd 4 holds the pipe to the writer: `head`
 * reads the end of that pipe when `cat` ends, and the writer ends. A byte
 * comes at the status of `timeout` at its limit: 124 from GNU `timeout`, 141
 * from BusyBox `timeout`, which gives the status of its program. Any other
 * status stops the writer, and `cat` still holds.
 */
const LEASE_COMMAND = `cat 4>&1 > /dev/null | { while :; do timeout -s PIPE ${KEEP_ALIVE_INTERVAL} head -c 1 > /dev/null; case $? in 124|141) printf . ;; *) break ;; esac; done; }`;

/**
 * A lease on one engine (Gray & Cheriton): a container that runs `cat` on
 * the standard input of the attach of its holder. When the holder process
 * exits for any reason, the attach closes, `cat` exits and the engine
 * removes the container. The attach does not keep the holder running. The
 * lease reads and drops the keep-alive bytes on the attach,
 * so the output never fills.
 */
export class EngineLease implements AsyncDisposable {
  readonly #container: OwnedContainer;
  /** Opens when the exit code of the attach came and its output ended or failed. */
  readonly #ended = new Latch();

  private constructor(container: OwnedContainer, attach: ContainerProcess) {
    this.#container = container;
    void Promise.allSettled([attach.exitCode, drained(attach)]).then(() =>
      this.#ended.open(),
    );
  }

  /** The id of the lease's container, which a reaper watches for its end. */
  get id(): string {
    return this.#container.id;
  }

  /**
   * Creates, attaches to and starts a lease. Gives undefined when a waiter
   * removed the lease before its start. A missing image rejects with
   * ImageNotFoundError.
   */
  static async take(
    docker: Docker,
    labels: Record<string, string>,
    options: CancelOptions = {},
  ): Promise<EngineLease | undefined> {
    const { signal } = options;
    const container = await docker.containers.create(
      {
        Image: LEASE_IMAGE,
        Entrypoint: ['sh'],
        // socktainer 1.6.1 runs the image's own Cmd when Cmd is empty (#4205).
        Cmd: ['-c', LEASE_COMMAND],
        OpenStdin: true,
        StdinOnce: true,
        AttachStdin: true,
        Labels: labels,
        HostConfig: { AutoRemove: true, NetworkMode: 'none' },
      },
      options,
    );
    try {
      // The attach comes before the start, so the lease never runs without it.
      // The signal ends the take, not the lease: the attach holds it until its disposal.
      const attach = await container.attach({ stdin: true, ref: false });
      await container.start(signal === undefined ? {} : { signal });
      return new EngineLease(container, attach);
    } catch (error) {
      if (error instanceof ContainerNotFoundError) return undefined;
      await using removal = new AsyncDisposableStack();
      removal.defer(() => container.remove({ force: true }));
      throw error;
    }
  }

  /** Ends the lease: the removal ends its attach. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.#container.remove({ force: true });
    await this.#ended.wait();
  }
}

/** Reads the output of the attach to its end: the keep-alive bytes of the lease. */
async function drained(attach: ContainerProcess): Promise<void> {
  const output = attach[Symbol.asyncIterator]();
  while ((await output.next()).done !== true);
}
