import { parseArgs } from 'node:util';

import { type Tree, joinPathFragments, readJson } from '@nx/devkit';

import type { AppDirectory } from '../app-directory.ts';

/** The flags of `docker compose` and of its `up` that take a value (Compose 5), so that the value is not read as a service. */
const composeValueFlags = {
  ansi: { type: 'string' },
  'env-file': { type: 'string' },
  file: { type: 'string', short: 'f' },
  parallel: { type: 'string' },
  profile: { type: 'string' },
  progress: { type: 'string' },
  'project-directory': { type: 'string' },
  'project-name': { type: 'string', short: 'p' },
  attach: { type: 'string' },
  'exit-code-from': { type: 'string' },
  'no-attach': { type: 'string' },
  pull: { type: 'string' },
  scale: { type: 'string' },
  timeout: { type: 'string', short: 't' },
  'wait-timeout': { type: 'string' },
} as const;

interface Serve {
  command?: string;
  dependsOn?: string[];
  options?: { env?: Record<string, string | true>; [option: string]: unknown };
}

/** What ends the first command of a shell line. */
const shellOperator = /[;&|<>]/;

/** A call of Compose in any form: with flags of docker before it, or as docker-compose. */
const composeCall = /\bdocker(?:-|\s(?:[^;&|]*\s)?)compose\s/;

function serveOf(
  tree: Tree,
  { projectRoot }: Pick<AppDirectory, 'projectRoot'>,
): Serve {
  const { nx } = readJson<{ nx?: { targets?: { serve?: Serve } } }>(
    tree,
    joinPathFragments(projectRoot, 'package.json'),
  );
  return nx?.targets?.serve ?? {};
}

/** The services that the first command of the serve of a backend names, or none when it is no `docker compose up`. */
export function servedServices(
  tree: Tree,
  app: Pick<AppDirectory, 'projectRoot'>,
): string[] {
  const { positionals } = parseArgs({
    args:
      serveOf(tree, app).command?.split(shellOperator, 1)[0]?.split(/\s+/) ??
      [],
    options: composeValueFlags,
    strict: false,
  });
  const [docker, compose, subcommand, ...services] = positionals;
  return docker === 'docker' && compose === 'compose' && subcommand === 'up'
    ? services
    : [];
}

/** Whether the serve of a backend is a `docker compose up` that names its service, alone or with others. */
export const isServedInStack = (
  tree: Tree,
  app: Pick<AppDirectory, 'projectRoot' | 'name'>,
): boolean => servedServices(tree, app).includes(app.name);

/** Whether the serve of a backend calls Compose, also in a form that `servedServices` does not read. `docker compose up --detach db && node src/server.ts` runs the backend on this machine. */
export function usesCompose(
  tree: Tree,
  app: Pick<AppDirectory, 'projectRoot'>,
): boolean {
  const { command, options } = serveOf(tree, app);
  const last = command?.split(/&&|;/).at(-1);
  return composeCall.test(last ?? JSON.stringify(options ?? {}));
}

/** The portless target of a backend: its serve, with a name for each service. Undefined when serve is not one plain `docker compose up` that names the service of the backend. */
export function portlessOfServe(
  tree: Tree,
  app: Pick<AppDirectory, 'projectRoot' | 'name'>,
): Serve | undefined {
  const { command, ...serve } = serveOf(tree, app);
  if (
    command === undefined ||
    shellOperator.test(command) ||
    !/^docker\s+compose\s/.test(command) ||
    !isServedInStack(tree, app)
  )
    return undefined;
  const env = serve.options?.env;
  return {
    command: command.replace(/^docker\s+compose\b/, 'portless compose'),
    ...serve,
    // The env of a target replaces the one of nx.json, which has the settings of the proxy: "..." keeps both.
    ...(env === undefined
      ? {}
      : { options: { ...serve.options, env: { '...': true, ...env } } }),
  };
}
