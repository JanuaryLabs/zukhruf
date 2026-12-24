// The steps that smoke.ts and upgrade.ts share: a workspace of the standard
// made with create-nx-workspace and the generators of one published version,
// as a person makes it from the README (packages/nx ADR 0020).
import { join } from 'node:path';

import { Command, ExitError, StartError } from '@zukhruf/process';

/** The folder name, and so the scope `@acme` of every workspace made here. */
const name = 'acme';
/** The db package that the prisma generator writes into the workspace. */
export const dbProject = `@${name}/db`;

/** A step of the generated workspace failed. The message names the step and its command. */
export class StepFailed extends Error {}

/**
 * The environment of each child process.
 *
 * - `npx nx run` exports the configuration of this repository's npm as
 *   `npm_config_*` (`strict-allow-scripts` among them), and npm reads those
 *   before the `.npmrc` of the generated workspace. Without them, the
 *   workspace's own `.npmrc` decides, as in a person's shell.
 * - No Nx daemon: it would stay alive after the folder is removed.
 * - A Git identity: a CI runner has none, and create-nx-workspace and the
 *   commit of the smoke test write commits.
 */
const environment: NodeJS.ProcessEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('npm_')),
  ),
  NX_DAEMON: 'false',
  GIT_AUTHOR_NAME: 'zukhruf e2e',
  GIT_AUTHOR_EMAIL: 'e2e@zukhruf.invalid',
  GIT_COMMITTER_NAME: 'zukhruf e2e',
  GIT_COMMITTER_EMAIL: 'e2e@zukhruf.invalid',
};

/**
 * Runs one step with its output on this terminal. stdin is closed, so no tool
 * waits for an answer: create-nx-workspace and `nx migrate` ask only on a TTY.
 */
export async function step(
  title: string,
  command: string,
  args: string[],
  cwd: string,
): Promise<void> {
  console.log(`\n==> ${title}\n    ${command} ${args.join(' ')}`);
  const started = await new Command(command, args, {
    cwd,
    env: environment,
    clock: globalThis,
  })
    .start({ stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' })
    .catch((error: unknown) => {
      if (!(error instanceof StartError)) throw error;
      throw new StepFailed(`${title}: ${error.message}`, { cause: error });
    });
  const end = await started.ended;
  if (end.exitCode !== 0) {
    const failure = new ExitError(`${command} ${args.join(' ')}`, end);
    throw new StepFailed(`${title}, in ${cwd}: ${failure.message}.`, {
      cause: failure,
    });
  }
}

/** Runs a command that prints a value, and returns its standard output. */
export async function read(
  command: string,
  args: string[],
  cwd: string,
): Promise<string> {
  const run = await new Command(command, args, {
    cwd,
    env: environment,
    clock: globalThis,
  }).run();
  if (run.exitCode !== 0) {
    throw new ExitError(`${command} ${args.join(' ')}`, run);
  }
  return run.stdout;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stringAt(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new Error(`${what} is not a string.`);
  return value;
}

/** A version of @zukhruf/nx, and when npm got it. */
interface Release {
  version: string;
  published: number;
}

/**
 * The releases of @zukhruf/nx on npm, the newest first. npm 12 prints
 * `npm view --json` as an array with one entry for the one package asked.
 */
export async function publishedReleases(cwd: string): Promise<Release[]> {
  const printed: unknown = JSON.parse(
    await read('npm', ['view', '@zukhruf/nx', 'time', '--json'], cwd),
  );
  if (
    !Array.isArray(printed) ||
    printed.length !== 1 ||
    !isRecord(printed[0])
  ) {
    throw new Error('npm view @zukhruf/nx time --json printed another shape.');
  }
  // `created` and `modified` are not versions, and a version with a `-` is a
  // prerelease that `latest` never names.
  return Object.entries(printed[0])
    .filter(([key]) => /^\d+\.\d+\.\d+$/.test(key))
    .map(([version, time]) => ({
      version,
      published: Date.parse(stringAt(time, version)),
    }))
    .toSorted((a, b) => b.published - a.published);
}

/** Longer than a release publishes, and shorter than the time between two. */
const publishTime = 10 * 60 * 1000;

/**
 * The newest release of @zukhruf/nx that npm has whole. From here on each step
 * installs what npm had at that time: a `^` range of a @zukhruf package would
 * else take the packages of a release that is still being published.
 */
export async function latestVersion(cwd: string): Promise<string> {
  const releases = await publishedReleases(cwd);
  const now = Date.now();
  const newest = releases[0]?.published ?? now;
  const before = newest > now - publishTime ? newest - publishTime : now;
  const whole = releases.find(({ published }) => published < before);
  if (whole === undefined) throw new Error('npm has no @zukhruf/nx.');
  environment['npm_config_before'] = new Date(before).toISOString();
  return whole.version;
}

/**
 * Makes the workspace of the standard in `parent`, with every generator that
 * a repo of the standard runs except dokploy: a backend, a web app, their
 * pair, a db package wired into the backend, sign-in on both, and a UI
 * package. Returns the workspace root.
 */
export async function generateWorkspace(
  parent: string,
  version: string,
): Promise<string> {
  const root = join(parent, name);
  await step(
    `Create the workspace with @zukhruf/nx@${version}`,
    'npx',
    [
      '--yes',
      'create-nx-workspace@latest',
      name,
      `--preset=@zukhruf/nx@${version}`,
      '--pm=npm',
      '--nxCloud=skip',
      '--aiAgents=none',
      // The preset requires these (ADR 0029, ADR 0032); an older preset ignores them.
      '--license=MIT',
      '--copyrightHolder=Acme',
      '--repository=https://github.com/acme/source',
    ],
    parent,
  );
  const generators: [string, string[]][] = [
    ['node-app', ['apps/backend']],
    ['react-app', ['apps/web']],
    ['pair', ['--api', 'apps/backend', '--web', 'apps/web']],
    ['prisma', ['packages/db', '--backend', 'apps/backend']],
    [
      'auth',
      ['--backend', 'apps/backend', '--db', 'packages/db', '--web', 'apps/web'],
    ],
    ['ui-package', ['packages/ui', '--importPath', `@${name}/ui`]],
  ];
  for (const [generator, options] of generators) {
    await step(
      `Run the ${generator} generator`,
      'npx',
      ['nx', 'g', `@zukhruf/nx:${generator}`, ...options],
      root,
    );
  }
  await step('Install the dependencies', 'npm', ['install'], root);
  await step('Sync the workspace', 'npx', ['nx', 'sync'], root);
  return root;
}
