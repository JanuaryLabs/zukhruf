import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';

export interface SshAgent extends AsyncDisposable {
  /** The socket where the agent listens. */
  readonly socket: string;
  /** The temporary directory that holds the socket and the keys. */
  readonly directory: string;
  /** Generates a key with `ssh-keygen` in the directory, with `name` as its comment, and returns the path of its private key file. */
  generateKey(
    name: string,
    type?: 'ed25519' | 'rsa' | 'ecdsa',
  ): Promise<string>;
  /** Runs OpenSSH's `ssh-add` against the agent with `args`. */
  sshAdd(args: readonly string[]): Promise<void>;
  /** The lines of `ssh-add -l` (`<bits> SHA256:… <comment> (<TYPE>)`); empty when the agent has no identities. */
  listed(): Promise<string[]>;
  /** The fingerprint of a key file, as `ssh-keygen -l` prints it. */
  fingerprint(keyFile: string): Promise<string>;
}

/**
 * A real OpenSSH `ssh-agent -D -a <socket>` for one test. `environment` is
 * the environment of the agent, such as SSH_ASKPASS for a confirm constraint.
 */
export async function startSshAgent(
  options: { readonly environment?: Readonly<Record<string, string>> } = {},
): Promise<SshAgent> {
  const directory = await new TemporaryFiles().directory('ssh-agent-', {
    parent: '/tmp',
  });
  const socket = join(directory.path, 'agent.sock');
  const env = { ...process.env, SSH_AUTH_SOCK: socket };
  const run = async (
    file: string,
    args: readonly string[],
    environment: NodeJS.ProcessEnv,
  ) => {
    const ran = await new Command(file, args, {
      env: environment,
      clock: globalThis,
    }).run();
    if (ran.exitCode !== 0) throw new ExitError(file, ran);
    return ran;
  };
  // ssh-agent prints SSH_AUTH_SOCK once it listens on the socket.
  const agent = await new Command('ssh-agent', ['-D', '-a', socket], {
    env: { PATH: process.env['PATH'] ?? '', ...options.environment },
    clock: globalThis,
  }).start({
    stdin: 'ignore',
    stderr: 'inherit',
    ready: { line: /^SSH_AUTH_SOCK=/ },
  });
  const fingerprint = async (keyFile: string): Promise<string> => {
    const { stdout } = await run(
      'ssh-keygen',
      ['-l', '-f', keyFile],
      process.env,
    );
    return stdout.split(' ')[1] ?? '';
  };
  return {
    socket,
    directory: directory.path,
    async generateKey(name, type = 'ed25519') {
      const file = join(directory.path, name);
      await run(
        'ssh-keygen',
        ['-q', '-t', type, '-N', '', '-C', name, '-f', file],
        process.env,
      );
      return file;
    },
    async sshAdd(args) {
      await run('ssh-add', args, env);
    },
    async listed() {
      const listing = await new Command('ssh-add', ['-l'], {
        env,
        clock: globalThis,
      }).run();
      // ssh-add -l exits with 1 when the agent has no identities.
      if (listing.exitCode === 1) return [];
      if (listing.exitCode !== 0) throw new ExitError('ssh-add', listing);
      return listing.stdout.trim().split('\n');
    },
    fingerprint,
    async [Symbol.asyncDispose]() {
      await agent[Symbol.asyncDispose]();
      await directory[Symbol.asyncDispose]();
    },
  };
}
