import { lookup } from 'node:dns/promises';
import type { Readable } from 'node:stream';

import pMemoize, { pMemoizeClear } from 'p-memoize';

import { RefCount } from '@zukhruf/async';
import { parseHost } from '@zukhruf/docker';
import type { Client } from '@zukhruf/ssh';
import { type Environment, OpenSshConfig } from '@zukhruf/ssh/config';

export const quote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

/** Local Unix sockets, Docker Desktop's named pipe on Windows, and SSH engines. A `tcp://` engine may be on another machine. */
const supportedEndpoints = ['unix://', 'npipe://', 'ssh://'];

/**
 * The flags of each SSH connection of this process to the engine host, of
 * its Docker client and of its DockerHost: a host that does not answer fails
 * the connect, and a connection whose server stops answering ends after
 * 10 s × 2, so no call waits forever. The user's config cannot override them:
 * OpenSSH takes the first value that it gets for an option.
 */
export const SSH_FLAGS = [
  '-o',
  'ConnectTimeout=10',
  '-o',
  'ServerAliveInterval=10',
  '-o',
  'ServerAliveCountMax=2',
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

/** A host and a port of an engine host that this process connects to. */
export interface HostPort {
  host: string;
  port: number;
}

/**
 * Where this machine reaches the host of an engine. `address` is where it
 * reaches the ports that the engine publishes (ADR 0049): 127.0.0.1 for an
 * engine on this machine; for an SSH engine, the address of the HostName that
 * ssh -G gives for it with `environment`, as this machine resolves it, such as
 * the tailnet address of the host. `ssh` is where the SSH connections of this
 * process to an SSH engine's host connect: that address and the Port of the
 * config, the first jump host for a ProxyJump, and none for a ProxyCommand,
 * whose pipes are no socket of this process; none for an engine on this
 * machine either.
 */
export async function engineHost(
  endpoint: string,
  environment: Environment,
): Promise<{ address: string; ssh: HostPort | undefined }> {
  const engine = parseHost(endpoint);
  if (engine.kind !== 'ssh') return { address: '127.0.0.1', ssh: undefined };
  const config = await OpenSshConfig.resolve(engine.destination, {
    flags: SSH_FLAGS,
    environment,
  });
  const address = (await lookup(config.hostname)).address;
  const { route } = config;
  if (route.kind === 'direct')
    return { address, ssh: { host: address, port: config.port } };
  if (route.kind === 'proxy-command') return { address, ssh: undefined };
  const [first] = route.jumpHosts;
  return {
    address,
    ssh: { host: (await lookup(first.hostname)).address, port: first.port },
  };
}

/**
 * The endpoint of an engine, for what the Engine API does not do: a shell on
 * the host of an SSH engine. It opens each channel through one SSH connection
 * of its own, opened on first use with the settings of OpenSSH for
 * `environment`.
 */
export class DockerHost {
  readonly endpoint: string;
  readonly #environment: Environment;
  /**
   * The SSH connection of this process, opened on first use, and again on
   * the use after it was lost, with the count that keeps it ref'd only while
   * a channel opens or a session runs on it.
   */
  readonly #connect = pMemoize(
    async (): Promise<{ client: Client; refs: RefCount }> => {
      const client = await this.#dial();
      const forget = (): void => pMemoizeClear(this.#connect);
      void client.wait().then(forget, forget);
      return { client, refs: new RefCount(client) };
    },
  );

  constructor(endpoint: string, { environment }: { environment: Environment }) {
    if (!supportedEndpoints.some((scheme) => endpoint.startsWith(scheme))) {
      throw new Error(
        `Unsupported Docker endpoint ${endpoint}; tests support ${supportedEndpoints.join(', ')}`,
      );
    }
    this.endpoint = endpoint;
    this.#environment = environment;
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

  /** Runs `open` on the connection of this process, ref'd while it runs. */
  async #through<T>(open: (channels: Client) => Promise<T>): Promise<T> {
    const { client, refs } = await this.#connect();
    using _channel = refs.hold();
    return await open(client);
  }

  // OpenSSH takes no path in an ssh:// destination; a path of the endpoint
  // names the engine socket (docker ADR 0002 amendment).
  async #dial(): Promise<Client> {
    const engine = parseHost(this.endpoint);
    if (engine.kind !== 'ssh') {
      throw new Error(
        `The host of the engine ${this.endpoint} is this machine: it has no SSH connection to open`,
      );
    }
    const config = await OpenSshConfig.resolve(engine.destination, {
      flags: SSH_FLAGS,
      environment: this.#environment,
    });
    const client = await config.dial({ clock: globalThis });
    client.unref();
    return client;
  }
}
