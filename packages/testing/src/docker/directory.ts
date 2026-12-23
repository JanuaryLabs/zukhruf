import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join, posix } from 'node:path';

import { quote } from 'shlex';

import type { UndoStep } from '@zukhruf/docker-reaper';

import { DockerHost } from './host.ts';
import { directoryParent } from './run-records.ts';

// createDirectory() reaches the private constructor through the bridge, which
// the class fills in its static block: the class is public, and only a testbed
// makes directories.
const bridge: {
  directory: (
    path: string,
    host: DockerHost,
    step: UndoStep,
  ) => DockerDirectory;
} = {
  directory: () => {
    throw new Error('testing: the DockerDirectory class has not loaded');
  },
};

/** A disposable fixture directory on the selected daemon's host filesystem. */
export class DockerDirectory implements AsyncDisposable {
  readonly path: string;
  readonly host: DockerHost;
  readonly #step: UndoStep;

  static {
    bridge.directory = (path, host, step) =>
      new DockerDirectory(path, host, step);
  }

  private constructor(path: string, host: DockerHost, step: UndoStep) {
    this.path = path;
    this.host = host;
    this.#step = step;
  }

  private resolve(name: string): string {
    if (posix.isAbsolute(name) || name.split('/').includes('..'))
      throw new Error('Fixture paths must stay inside their directory');
    return posix.join(this.path, name);
  }

  async mkdir(name: string): Promise<void> {
    const path = this.resolve(name);
    if (this.host.remote) await this.host.shell(`mkdir -p -- ${quote(path)}`);
    else await mkdir(path, { recursive: true });
  }

  async writeFile(name: string, content: string, mode = 0o644): Promise<void> {
    const path = this.resolve(name);
    if (this.host.remote)
      await this.host.shell(
        `cat > ${quote(path)} && chmod -- ${mode.toString(8)} ${quote(path)}`,
        content,
      );
    else {
      await writeFile(path, content);
      await chmod(path, mode);
    }
  }

  async readFile(name: string): Promise<string> {
    const path = this.resolve(name);
    // base64 carries the fixture's bytes exactly through the session's text output.
    if (this.host.remote)
      return Buffer.from(
        (await this.host.shell(`base64 < ${quote(path)}`)).stdout,
        'base64',
      ).toString('utf8');
    return readFile(path, 'utf8');
  }

  async chmod(name: string, mode: number): Promise<void> {
    const path = this.resolve(name);
    if (this.host.remote)
      await this.host.shell(`chmod -- ${mode.toString(8)} ${quote(path)}`);
    else await chmod(path, mode);
  }

  async symlink(target: string, name: string): Promise<void> {
    const path = this.resolve(name);
    if (this.host.remote)
      await this.host.shell(`ln -s -- ${quote(target)} ${quote(path)}`);
    else await symlink(target, path);
  }

  /** Removes the directory. When that fails, the reaper removes it after this process ends. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (this.host.remote)
      await this.host.shell(`rm -rf -- ${quote(this.path)}`);
    // Windows refuses for a short time to remove a file that is held open.
    else
      await rm(this.path, {
        recursive: true,
        force: true,
        maxRetries: 8,
        retryDelay: 50,
      });
    // Not the disposal of the step: it starts a container to remove the directory.
    await this.#step.keep();
  }
}

/**
 * Makes a directory on `host`. `record` gets its path before it exists, so
 * the directory goes with this process from the start. The index does not
 * export it: DockerTestbed.directory() is the way to a directory.
 */
export async function createDirectory(
  host: DockerHost,
  record: (path: string) => Promise<UndoStep>,
): Promise<DockerDirectory> {
  const parent = directoryParent(host.endpoint);
  const name = `zukhruf-testing-${randomUUID()}`;
  const path = host.remote
    ? posix.join(parent, name)
    : join(await realpath(parent), name);
  await using stack = new AsyncDisposableStack();
  const directory = stack.use(bridge.directory(path, host, await record(path)));
  if (host.remote) await host.shell(`mkdir -m 700 -- ${quote(path)}`);
  else await mkdir(path, { mode: 0o700 });
  stack.move();
  return directory;
}
