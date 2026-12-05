import { lookup } from 'node:dns/promises';
import type { Readable } from 'node:stream';

import pMemoize, { pMemoizeClear } from 'p-memoize';

import { RefCount } from '@zukhruf/async';
import { parseHost } from '@zukhruf/docker';
import type { Client } from '@zukhruf/ssh';
import { type Environment, OpenSshConfig } from '@zukhruf/ssh/config';
import { ControlClient } from '@zukhruf/ssh/control';

export const quote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

/** Local Unix sockets, Docker Desktop's named pipe on Windows, and SSH engines. A `tcp://` engine may be on another machine. */
const supportedEndpoints = ['unix://', 'npipe://', 'ssh://'];

/**
 * OpenSSH's ServerAliveInterval (seconds) and ServerAliveCountMax of
 * SSH_FLAGS: a connection whose server stops answering ends after
 * `interval` × `countMax` seconds.
 */
export const SERVER_ALIVE = { interval: 10, countMax: 2 } as const;

/**
 * The flags of an SSH connection to the engine host, of a run or of a
 * process: a host that does not answer fails the connect, and a connection
 * that stops answering ends, so no call waits forever. The user's config
 * cannot override them: OpenSSH takes the first value that it gets for an
 * option.
 */
export const SSH_FLAGS = [
  '-o',
  'ConnectTimeout=10',
  '-o',
  `ServerAliveInterval=${SERVER_ALIVE.interval}`,
  '-o',
  `ServerAliveCountMax=${SERVER_ALIVE.countMax}`,
];

/** What a command in the shell of the engine's host printed. */
export interface ShellResult {
  stdout: string;
  stderr: string;
}

async function text(stream: Readable): Promise<string> {
  const chunks = await Array.fromAsync(stream, (chunk) => Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

const messageOf = (error: unknown): string =>
  Error.isError(error) ? error.message : String(error);

/**
 * The address of the host of an SSH engine where this machine reaches the
 * ports that the engine publishes (ADR 0049): the address of `hostname`, the
 * HostName that OpenSSH connects to, as this machine resolves it, such as the
 * tailnet address of the host.
 */
export const addressOf = async (hostname: string): Promise<string> =>
  (await lookup(hostname)).address;

/**
 * The address of the engine's host where this machine reaches the ports that
 * the engine publishes (ADR 0049): 127.0.0.1 for an engine on this machine;
 * for an SSH engine, the addressOf the HostName that ssh -G gives for it with
 * `environment`.
 */
export async function hostAddress(
  endpoint: string,
  environment: Environment,
): Promise<string> {
  const engine = parseHost(endpoint);
  if (engine.kind !== 'ssh') return '127.0.0.1';
  const { hostname } = await OpenSshConfig.resolve(engine.destination, {
    flags: SSH_FLAGS,
    environment,
  });
  return addressOf(hostname);
}

/**
 * The endpoint of an engine, for what the Engine API does not do: a shell on
 * the host of an SSH engine. In a run of the global setup, it opens each
 * channel through the run's control master, which the setup serves (ADR
 * 0024); else through one SSH connection of its own, opened on first use with
 * the settings of OpenSSH for `environment`.
 */
export class DockerHost {
  readonly endpoint: string;
  /** In a run of the global setup, the run's control master; else the environment of the connection of this process. */
  readonly #channels:
    { readonly master: ControlClient } | { readonly environment: Environment };
  /**
   * The SSH connection of this process, opened on first use, and again on
   * the use after it was lost, with the count that keeps it ref'd only while
   * a channel opens or a session runs on it.
   */
  readonly #connect = pMemoize(
    async (
      environment: Environment,
    ): Promise<{ client: Client; refs: RefCount }> => {
      const client = await this.#dial(environment);
      const forget = (): void => pMemoizeClear(this.#connect);
      void client.wait().then(forget, forget);
      return { client, refs: new RefCount(client) };
    },
  );

  constructor(
    endpoint: string,
    reach: { readonly master: string } | { readonly environment: Environment },
  ) {
    if (!supportedEndpoints.some((scheme) => endpoint.startsWith(scheme))) {
      throw new Error(
        `Unsupported Docker endpoint ${endpoint}; tests support ${supportedEndpoints.join(', ')}`,
      );
    }
    this.endpoint = endpoint;
    this.#channels =
      'master' in reach
        ? { master: new ControlClient(reach.master) }
        : { environment: reach.environment };
  }

  get remote(): boolean {
    return this.endpoint.startsWith('ssh://');
  }

  /** Runs `script` in the shell of the engine's host, with `input` on its stdin. A status other than 0 rejects with what the script printed on stderr. */
  async shell(script: string, input?: string): Promise<ShellResult> {
    return this.#through(async (channels) => {
      await using session = channels.newSession();
      await session.start(script);
      // A script that exits before it reads its input fails the write;
      // its exit status decides the outcome.
      session.stdin.once('error', () => {});
      session.stdin.end(input);
      const [stdout, stderr, failure] = await Promise.all([
        text(session.stdout),
        text(session.stderr),
        session.wait().then(
          () => undefined,
          (error: unknown) => ({ error }),
        ),
      ]);
      if (failure !== undefined)
        throw new Error(
          `${script} failed on the engine host ${this.endpoint}: ${stderr.trim() || messageOf(failure.error)}`,
          { cause: failure.error },
        );
      return { stdout, stderr };
    });
  }

  /** Opens a channel through the run's control master of the global setup, or else through the connection of this process. */
  async #through<T>(
    open: (channels: Client | ControlClient) => Promise<T>,
  ): Promise<T> {
    const channels = this.#channels;
    if ('master' in channels) return open(channels.master);
    const { client, refs } = await this.#connect(channels.environment);
    using _channel = refs.hold();
    return await open(client);
  }

  // OpenSSH takes no path in an ssh:// destination; a path of the endpoint
  // names the engine socket (docker ADR 0002 amendment).
  async #dial(environment: Environment): Promise<Client> {
    const engine = parseHost(this.endpoint);
    if (engine.kind !== 'ssh') {
      throw new Error(
        `The host of the engine ${this.endpoint} is this machine: it has no SSH connection to open`,
      );
    }
    const config = await OpenSshConfig.resolve(engine.destination, {
      flags: SSH_FLAGS,
      environment,
    });
    const client = await config.dial({ clock: globalThis });
    client.unref();
    return client;
  }
}
