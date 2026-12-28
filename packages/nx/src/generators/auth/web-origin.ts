import { posix } from 'node:path';

import { type Tree, readJson } from '@nx/devkit';

import type { AppDirectory } from '../app-directory.ts';
import { composePath, readComposeRoot } from '../compose.ts';
import { envEntry } from '../env-file.ts';
import { isServedInStack, usesCompose } from '../node-app/served-in-stack.ts';
import { webServiceOf } from '../pair/web-service.ts';
import { allowedOriginsComment } from './files.ts';

/** The file that auth gives a web app, in its folder. */
export const authClientPath = 'src/auth-client.ts';

/** Has a backend trust the origin that the portless target of its web app serves. Returns what to do by hand. */
export function trustPortless(
  tree: Tree,
  webRoot: string,
  backend: AppDirectory,
): string | undefined {
  const { nx } = readJson<{
    nx?: { targets?: { portless?: { command?: string } } };
  }>(tree, `${webRoot}/package.json`);
  const { portless } = nx?.targets ?? {};
  if (portless === undefined)
    return `${webRoot} has no portless target, so ALLOWED_ORIGINS of ${backend.projectRoot} gets no origin of portless. Run npx nx g @zukhruf/nx:pair --api ${backend.projectRoot} --web ${webRoot}, which writes the target and adds the origin.`;
  const service = webServiceOf(tree, webRoot);
  if (
    service === undefined ||
    portless.command?.startsWith('portless compose ') !== true
  )
    return `The portless target of ${webRoot} starts no service of ${composePath} that mounts ${webRoot}, so ALLOWED_ORIGINS of ${backend.projectRoot} gets no origin of portless. Add the address that the target serves to it by hand.`;
  const { origin, step } = stackOrigin(
    tree,
    { service, projectRoot: webRoot },
    backend,
  );
  if (origin !== undefined) addAllowedOrigin(tree, backend, origin);
  return step;
}

/** Adds an origin to the ALLOWED_ORIGINS list in each env file of a backend, when it is missing. */
export function addAllowedOrigin(
  tree: Tree,
  { projectRoot }: AppDirectory,
  origin: string,
): void {
  for (const file of ['.env.example', '.env']) {
    const path = `${projectRoot}/${file}`;
    if (tree.exists(path)) addToList(tree, path, origin);
  }
}

function addToList(tree: Tree, path: string, origin: string): void {
  const content = tree.read(path, 'utf-8') ?? '';
  const line = /^ALLOWED_ORIGINS=(.*)$/m.exec(content);
  if (line === null) {
    const separator = content === '' || content.endsWith('\n') ? '' : '\n';
    tree.write(
      path,
      `${content}${separator}${allowedOriginsComment}ALLOWED_ORIGINS=${origin}\n`,
    );
    return;
  }
  const [whole, value = ''] = line;
  const quoted = /^(["'])([^"']*)\1(.*)$/.exec(value);
  const list = quoted?.[2] ?? value;
  const listed = list
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  // The README has a person write the port of the proxy after it.
  if (listed.some((item) => item === origin || item.startsWith(`${origin}:`)))
    return;
  const comment = content.includes(allowedOriginsComment)
    ? ''
    : allowedOriginsComment;
  const all = [...listed, origin].join(',');
  // Compose fills in no variable between single quotes.
  const next = quoted === null ? all : `"${all}"${quoted[3] ?? ''}`;
  tree.write(
    path,
    content.replace(whole, () => `${comment}ALLOWED_ORIGINS=${next}`),
  );
}

interface StackOrigin {
  origin?: string;
  step?: string;
}

/** The origin of a service that portless compose serves. */
export function stackOrigin(
  tree: Tree,
  { service, projectRoot }: { service: string; projectRoot: string },
  backend: AppDirectory,
): StackOrigin {
  const project = composeProject(tree);
  const host = hostLabel(project.name);
  const address = stackAddress(tree, service);
  if (!isServedInStack(tree, backend)) {
    const reason = usesCompose(tree, backend)
      ? 'is a Compose command that this generator does not read'
      : `runs on this machine, where nothing fills in \${COMPOSE_PROJECT_NAME}`;
    return {
      step: `serve of ${backend.projectRoot} ${reason}, so ALLOWED_ORIGINS gets no origin of portless. Add ${address} to it in ${backend.projectRoot}/.env.`,
    };
  }
  return {
    origin: `https://${hostLabel(service)}.\${COMPOSE_PROJECT_NAME}.localhost`,
    ...(host === project.name
      ? {}
      : {
          step: `The stack has the name ${project.name}, which is no host name: portless serves ${projectRoot} at ${address}, and sign-in answers 403 there. Write ${project.isInEnv ? `COMPOSE_PROJECT_NAME=${host} in .env` : `"name: ${host}" in ${composePath}`}.`,
        }),
  };
}

/** Where portless compose serves a service of this clone. */
export const stackAddress = (tree: Tree, service: string) =>
  `https://${hostLabel(service)}.${hostLabel(composeProject(tree).name)}.localhost`;

/** The project name of Compose: the one of the root .env, else the `name` of the file, else the folder with the characters that Compose keeps. */
function composeProject(tree: Tree): { name: string; isInEnv: boolean } {
  const own = envEntry(
    tree.read('.env', 'utf-8') ?? '',
    'COMPOSE_PROJECT_NAME',
  );
  if (own !== undefined && own !== '') return { name: own, isInEnv: true };
  const { name } = readComposeRoot(tree);
  if (typeof name === 'string') return { name, isInEnv: false };
  const folder = posix
    .basename(tree.root.replaceAll('\\', '/'))
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]/g, '')
    .replace(/^[_-]+/, '');
  return { name: folder, isInEnv: false };
}

/** What portless makes of a name in a host name. */
const hostLabel = (name: string) =>
  name
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '');
