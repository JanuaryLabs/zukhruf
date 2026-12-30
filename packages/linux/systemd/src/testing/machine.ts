import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { glob, readFile, realpath } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { dirname, join, posix, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { z } from 'zod';

import { DockerTestbed, forLogMessage } from '@zukhruf/testing/docker';

const Manifest = z.object({
  name: z.string(),
  dependencies: z.record(z.string(), z.string()).optional(),
});

const NODE =
  'node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e';

const PROGRAM = '/opt/program';

/** What a machine is built on: an image, and the archive of its packages on one day. */
export interface Distribution {
  /** The release of its systemd. */
  release: number;
  base: string;
  archive: string;
}

export const DEBIAN: Distribution = {
  release: 263,
  base: 'debian:unstable-20261218-slim@sha256:bfa72ea23abe7a4b3cff4b8bd23e73eada99b22113b39d39b3b10f68620eccb5',
  archive: 'http://snapshot.debian.org/archive/debian/20261218T000000Z',
};

export const UBUNTU: Distribution = {
  release: 259,
  base: 'ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd',
  archive: 'https://snapshot.ubuntu.com/ubuntu/20261218T000000Z',
};

/** Each systemd that the package supports. A test runs on both when they do its subject in different ways, and else on DEBIAN. */
export const DISTRIBUTIONS: readonly Distribution[] = [DEBIAN, UBUNTU];

/** A user of the machine, and the environment of its programs, as Docker's exec takes them. */
export interface Login {
  User: string;
  Env: string[];
}

export const ROOT: Login = { User: 'root', Env: [] };

/** The user whose own manager runs from the start of the machine. */
export const RUNNER: Login = {
  User: 'runner',
  Env: ['XDG_RUNTIME_DIR=/run/user/1001'],
};

/** A manager that runs in each machine from its start. */
export interface RunningManager {
  /** Who changes its units. */
  login: Login;
  /** The option of systemctl that names it. */
  scope: '--system' | '--user';
  /** Where it reads the unit files of the login. */
  folder: string;
}

export const SYSTEM_MANAGER: RunningManager = {
  login: ROOT,
  scope: '--system',
  folder: '/etc/systemd/system',
};

export const RUNNER_MANAGER: RunningManager = {
  login: RUNNER,
  scope: '--user',
  folder: '/home/runner/.config/systemd/user',
};

type MachineContainer = Awaited<ReturnType<DockerTestbed['start']>>;

export type Machine = Pick<
  MachineContainer,
  'exec' | 'writeFiles' | typeof Symbol.asyncDispose
>;

// The exec of an engine takes the umask of the engine's own processes: 0 when
// dockerd started containerd, and 022 when systemd started it (#10186).
const execIn =
  (container: Pick<MachineContainer, 'exec'>): Machine['exec'] =>
  ({ Cmd, ...body }, options) =>
    container.exec(
      { ...body, Cmd: ['sh', '-c', 'umask 022 && exec "$@"', 'sh', ...Cmd] },
      options,
    );

/**
 * A container whose first process is the systemd of a distribution, with the
 * built package installed. The system manager and the manager of `runner` are
 * ready. The disposal removes it.
 */
export async function startMachine(
  distribution: Distribution,
  signal: AbortSignal,
): Promise<Machine> {
  const testbed = new DockerTestbed({ environment: process.env });
  const container = await testbed.start(
    {
      Image: await machineImage(testbed, distribution, signal),
      // systemd writes its status to /dev/console, which a container has only with a TTY.
      Tty: true,
      HostConfig: {
        SecurityOpt: ['writable-cgroups=true'],
        Tmpfs: { '/run': '', '/run/lock': '' },
      },
    },
    {
      wait: {
        timeout: 30_000,
        until: async (target, cancel) => {
          // No exec before this line, as in kind (kubernetes-sigs/kind#2409). An
          // exec joins the root cgroup of the container while no controller is
          // on there, and then the kernel refuses systemd's write that turns
          // them on. Once they are on, it refuses the root cgroup to each exec,
          // and runc puts the exec in the cgroup of systemd, `init.scope`.
          await forLogMessage(/Reached target .*Multi-User System/)(
            target,
            cancel,
          );
          const ready =
            'systemctl is-system-running --wait && systemctl start user@1001.service';
          const { exitCode, output } = await execIn(target.container)(
            { Cmd: ['sh', '-c', ready] },
            { signal: cancel },
          );
          assert.equal(exitCode, 0, output);
        },
      },
    },
  );
  try {
    await container.writeFiles(await installedPackage(PROGRAM));
    return {
      exec: execIn(container),
      writeFiles: container.writeFiles.bind(container),
      [Symbol.asyncDispose]: () => container[Symbol.asyncDispose](),
    };
  } catch (error) {
    await using _removal = container;
    throw error;
  }
}

/**
 * Runs the text of a JavaScript module as a user of the machine. It can import
 * `@zukhruf/systemd` and `@zukhruf/process`. Gives its stdout. An exit code
 * other than 0, as after a failed assertion of the module, rejects with the
 * output.
 */
export async function runProgram(
  machine: Machine,
  login: Login,
  module: string,
): Promise<string> {
  const { exitCode, output, stdout } = await machine.exec(
    {
      Cmd: ['node', '--input-type=module', '-'],
      WorkingDir: PROGRAM,
      ...login,
    },
    { stdin: module },
  );
  assert.equal(exitCode, 0, `${login.User}: ${output}`);
  return stdout;
}

/** A unit file, or a drop-in as `<unit>.d/<name>`, from a class or one that a test writes by hand. */
export interface WrittenFile {
  name: string;
  text: string;
}

/** Writes unit files, or drop-ins as `<unit>.d/<name>`, as the login of a manager, and reloads the manager. */
export async function loadUnitFiles(
  machine: Machine,
  { login, scope, folder }: RunningManager,
  files: readonly WrittenFile[],
): Promise<void> {
  const names = files.map(({ name }) => name);
  for (const [index, name] of names.entries())
    assert.equal(names.indexOf(name), index, `two unit files named ${name}`);
  const texts = files.map(({ name, text }) => [posix.join(folder, name), text]);
  await runProgram(
    machine,
    login,
    `
      import { execFileSync } from 'node:child_process';
      import { mkdir, writeFile } from 'node:fs/promises';
      import { dirname } from 'node:path';
      for (const [path, text] of ${JSON.stringify(texts)}) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, text, { mode: 0o644 });
      }
      execFileSync('systemctl', ['${scope}', 'daemon-reload'], { stdio: 'inherit' });
    `,
  );
}

/** What the image of a machine is built from, and its tag. */
export interface ImageRecipe {
  /** Names what the image is built from, so a change of the Dockerfile or of a distribution builds a new one. */
  tag: string;
  dockerfile: string;
  buildargs: Record<string, string>;
}

export async function imageRecipe({
  base,
  archive,
}: Distribution): Promise<ImageRecipe> {
  const dockerfile = await readFile(
    join(import.meta.dirname, 'Dockerfile'),
    'utf8',
  );
  const buildargs = { BASE: base, ARCHIVE: archive, NODE };
  const content = hash('sha256', JSON.stringify([dockerfile, buildargs]));
  return {
    tag: `zukhruf-systemd:${content.slice(0, 12)}`,
    dockerfile,
    buildargs,
  };
}

/**
 * Builds the machine of the tests on a distribution, once for an engine, and
 * gives its tag. The build counts in the time limit of the test, and the
 * archive of Ubuntu can need minutes, so CI runs `systemd:images` first
 * (#12032).
 */
async function machineImage(
  testbed: DockerTestbed,
  distribution: Distribution,
  signal: AbortSignal,
): Promise<string> {
  const { tag, dockerfile, buildargs } = await imageRecipe(distribution);
  await testbed.image(
    tag,
    async (docker, cancel) => {
      await docker.images.pull(distribution.base, cancel);
      await docker.images.pull(NODE, cancel);
      await docker.images.build(
        { files: [{ path: 'Dockerfile', data: dockerfile }] },
        { ...cancel, t: tag, buildargs },
      );
    },
    { signal },
  );
  return tag;
}

/** The built package and each package that it depends on, in the node_modules of `folder`, as an install puts them there. */
async function installedPackage(folder: string) {
  const files: { path: string; data: Uint8Array; mode: number }[] = [];
  const sources = new Map<string, string>();
  const install = async (source: string): Promise<void> => {
    const manifest = Manifest.parse(
      JSON.parse(await readFile(join(source, 'package.json'), 'utf8')),
    );
    const installed = sources.get(manifest.name);
    if (installed === source) return;
    assert.equal(installed, undefined, `two versions of ${manifest.name}`);
    sources.set(manifest.name, source);
    files.push(
      ...(await Array.fromAsync(
        glob('**/*.{js,cjs,mjs,json}', {
          cwd: source,
          exclude: ['**/node_modules/**'],
        }),
        async (path) => ({
          path: posix.join(
            folder,
            'node_modules',
            manifest.name,
            ...path.split(sep),
          ),
          data: await readFile(join(source, path)),
          mode: 0o644,
        }),
      )),
    );
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      const found = findPackageJSON(
        dependency,
        pathToFileURL(join(source, 'package.json')),
      );
      if (found === undefined)
        throw new Error(`${manifest.name} needs ${dependency}`);
      await install(await realpath(dirname(found)));
    }
  };
  await install(join(import.meta.dirname, '../..'));
  return files;
}
