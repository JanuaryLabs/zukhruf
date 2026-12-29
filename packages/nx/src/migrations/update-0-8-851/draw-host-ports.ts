import { posix } from 'node:path';

import {
  type Tree,
  formatFiles,
  getProjects,
  joinPathFragments,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import { findNodeAtLocation, parseTree } from 'jsonc-parser';

import { appDirectory } from '../../generators/app-directory.ts';
import {
  ComposeFileError,
  asRecord,
  composePath,
  readComposeServices,
} from '../../generators/compose.ts';
import { entryStart, envEntry } from '../../generators/env-file.ts';
import { drawPort, hostPorts } from '../../generators/host-port.ts';
import {
  mcpPortVariable,
  publishTelemetry,
  uiPortVariable,
} from '../../generators/node-app/image/telemetry.ts';
import { hostPortVariable } from '../../generators/node-app/node-app.ts';
import { portVariable as databasePortVariable } from '../../generators/prisma/stack.ts';
import { backendsOf } from '../update-0-8-40/add-local-postgres.ts';
import {
  type ProjectManifest,
  nodeAppRoots,
  projectRootsWith,
} from '../workspace.ts';
import {
  appPortBefore,
  databasePortBefore,
  mcpPortBefore,
} from './written-before-drawn-ports.ts';

const name = 'draw-host-ports';

/** Where a text names a port. The length is 0 in a Postgres URL that leaves its port out. */
interface Span {
  port: number;
  at: number;
  length: number;
}

interface Place {
  path: string;
  find: (text: string) => Span[];
}

/** What one service of compose.yml publishes on this machine. */
interface Address {
  variable: string;
  service: string;
  /** What the generators gave it up to 0.8.850. */
  before: number;
  /** The committed files that must name one port. */
  committed: Place[];
  /** The files that get the new port where they have the old one. */
  others: Place[];
}

/** The variables of each .env that name an address, by the path of the file. */
type EnvVariables = Map<string, Set<string>>;

/**
 * #11673, ADR 0043: each port of this machine that a generator gave every
 * workspace becomes a drawn one, in each file that names it. A port that a
 * person chose stays.
 */
export default async function drawHostPorts(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  let services: Record<string, unknown>;
  try {
    services = readComposeServices(tree);
  } catch (error) {
    if (!(error instanceof ComposeFileError)) throw error;
    return {
      nextSteps: [
        `${name}: ${error.message}. The ports of its services stay as they are: correct the file and give each *_PORT of the root .env.example a number of your own.`,
      ],
    };
  }
  const example = tree.read('.env.example', 'utf-8') ?? '';
  const isPublished = ({ service, variable }: Address) =>
    JSON.stringify(asRecord(services[service])?.['ports'] ?? '').includes(
      `\${${variable}`,
    );
  // All of them before the first draw, because the old port of an app depends on the others.
  const addresses = [
    ...appAddresses(tree, example),
    databaseAddress(tree),
    mcpAddress(tree),
  ].filter(isPublished);

  const steps: string[] = [];
  const moves: string[] = [];
  const movedVariables: EnvVariables = new Map();
  const moved: { before: number; places: Place[] }[] = [];
  for (const address of addresses) {
    const { variable, before, committed } = address;
    const own = envEntry(example, variable);
    if (own === undefined && variable === mcpPortVariable) {
      steps.push(...(await publishTelemetry(tree)));
      const added = [variable, uiPortVariable].filter(
        (key) => envEntry(example, key) === undefined,
      );
      for (const key of added) {
        moves.push(`${key} is new`);
        addVariable(movedVariables, '.env', key);
      }
      continue;
    }
    if (own === undefined) continue;
    const named = committed.flatMap((place) => portsIn(tree, place));
    if (named.some((port) => String(port) !== own)) {
      steps.push(disagreement(tree, address, own, named));
      continue;
    }
    if (own !== String(before)) continue;
    const port = await drawPort(new Set(hostPorts(tree).keys()));
    addEnvVariables(movedVariables, tree, address, new Set([before]));
    // A stack that this clone publishes on another number is not what a URL with the old one names.
    const local = envEntry(tree.read('.env', 'utf-8') ?? '', variable);
    const isElsewhere = local !== undefined && local !== String(before);
    const places = [
      rootEntry('.env.example', variable),
      rootEntry('.env', variable),
      ...committed,
      ...address.others,
    ].filter(({ path }) => !isElsewhere || !isLocalEnv(path));
    for (const place of places) movePort(tree, place, before, port);
    moved.push({ before, places });
    moves.push(`${variable} from ${before} to ${port}`);
  }
  if (moves.length > 0)
    steps.push(
      `The stack has new ports on this machine (${moves.join(', ')}), and Git does not carry a .env, so in every clone, this one too, copy the new numbers from each .env.example into the .env beside it: ${printVariables(movedVariables)}; then start a running stack again, and change the old numbers in a saved connection of a database client and in a callback URL with localhost at a sign-in provider.`,
    );
  const files = moved.length > 0 ? filesOfGit(tree) : [];
  const left = moved.flatMap(({ before, places }) =>
    stillNaming(
      tree,
      [...files, ...places.map(({ path }) => path)],
      new Set([before]),
    ),
  );
  if (left.length > 0)
    steps.push(
      `These files still name localhost with an old port, so write the new number where it means the stack: ${left.join(', ')}.`,
    );
  await formatFiles(tree);
  return { nextSteps: steps.map((step) => `${name}: ${step}`) };
}

const isLocalEnv = (path: string) => posix.basename(path) === '.env';

const isExample = (path: string) => posix.basename(path) === '.env.example';

/** The next step for an address whose committed files name different ports. */
function disagreement(
  tree: Tree,
  address: Address,
  own: string,
  named: number[],
): string {
  const { variable, before, committed, others } = address;
  const ports = new Set([before, ...named]);
  if (own !== '') ports.add(Number(own));
  const files = [
    ...committed,
    ...others.filter(({ path }) => !isLocalEnv(path)),
  ].flatMap((place) =>
    portsIn(tree, place)
      .filter((port) => ports.has(port))
      .map((port) => `${place.path} (${port})`),
  );
  const list = new Set([`.env.example (${own || 'none'})`, ...files]);
  const variables: EnvVariables = new Map([['.env', new Set([variable])]]);
  addEnvVariables(variables, tree, address, ports);
  const known = new Set([...committed, ...others].map(({ path }) => path));
  const further = stillNaming(tree, filesOfGit(tree), ports).filter(
    (file) => !list.has(file) && !known.has(file.replace(/ \(\d+\)$/, '')),
  );
  return `${variable} is one port of this machine, and its files name different ones, so nothing of it changed: write one number into ${[...list].join(', ')}, and in every clone, this one too, into ${printVariables(variables)}${further.length === 0 ? '' : `, and where it means the same server into ${further.join(', ')}`}.`;
}

/** Adds the variables with one of the ports. Git carries no .env, so the .env.example beside it says what a clone has. */
function addEnvVariables(
  variables: EnvVariables,
  tree: Tree,
  { variable, committed, others }: Address,
  ports: ReadonlySet<number>,
): void {
  addVariable(variables, '.env', variable);
  for (const { path, find } of [...committed, ...others]) {
    if (!isExample(path) && !isLocalEnv(path)) continue;
    const text = tree.read(path, 'utf-8') ?? '';
    for (const { port, at } of find(text)) {
      const line = text.slice(text.lastIndexOf('\n', at - 1) + 1, at);
      const key = /^\s*(?:export\s+)?(\w+)\s*[=:]/.exec(line)?.[1];
      if (key === undefined || !ports.has(port)) continue;
      addVariable(
        variables,
        joinPathFragments(posix.dirname(path), '.env'),
        key,
      );
    }
  }
}

function addVariable(
  variables: EnvVariables,
  path: string,
  variable: string,
): void {
  variables.set(path, (variables.get(path) ?? new Set()).add(variable));
}

const printVariables = (variables: EnvVariables): string =>
  [...variables]
    .map(
      ([path, keys]) =>
        `${path === '.env' ? 'the root .env' : path} (${[...keys].join(', ')})`,
    )
    .join(', ');

/** The files that can name a port of this machine: in a Dockerfile and in compose.yml, localhost is the container. */
function filesOfGit(tree: Tree): string[] {
  const paths: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (path === composePath || posix.basename(path).startsWith('Dockerfile'))
      return;
    paths.push(path);
  });
  return paths;
}

/** Each of the files that names one of the ports on localhost, as `<path> (<port>)`. */
function stillNaming(
  tree: Tree,
  paths: string[],
  ports: ReadonlySet<number>,
): string[] {
  return [...new Set(paths)].flatMap((path) => {
    const found = (tree.read(path, 'utf-8') ?? '')
      .matchAll(/(?:(?:localhost|127\.0\.0\.1):|--app-port[= ]["']?)(\d+)/g)
      .map(([, port]) => Number(port))
      .filter((port) => ports.has(port));
    return [...new Set(found)].map((port) => `${path} (${port})`);
  });
}

function appAddresses(tree: Tree, example: string): Address[] {
  const roots = nodeAppRoots(tree);
  const webs = projectRootsWith(tree, 'vite.config.ts').map((web) => ({
    backends: roots.filter((root) => isPaired(tree, web, root)),
    proxy: {
      path: `${web}/vite.config.ts`,
      find: inText(
        /API_PROXY_TARGET \?\? 'http:\/\/(?:127\.0\.0\.1|localhost):(?<port>\d+)(?=')/g,
      ),
    },
  }));
  return roots.map((root): Address => {
    const { projectRoot, name: service } = appDirectory(root);
    const variable = hostPortVariable(service);
    const own = Number(envEntry(example, variable));
    const taken = new Set(
      [...hostPorts(tree)].flatMap(([port, owner]) =>
        owner.startsWith(`${variable} `) ? [] : [port],
      ),
    );
    // One proxy names one backend, also when pair gave the web app the client of two.
    const proxies = webs.filter(({ backends, proxy }) => {
      if (!backends.includes(root)) return false;
      const ports = portsIn(tree, proxy);
      return (
        ports.includes(own) ||
        (backends.length === 1 && !ports.some((port) => taken.has(port)))
      );
    });
    return {
      variable,
      service,
      before: appPortBefore(taken),
      committed: [
        ...manifests(projectRoot, / --app-port[= ](?<port>\d+)(?= )/g),
        ...proxies.map(({ proxy }) => proxy),
      ],
      others: envFiles(
        projectRoot,
        new RegExp(
          `${entryStart('BETTER_AUTH_URL')}[ \\t]*["']?http://(?:127\\.0\\.0\\.1|localhost):(?<port>\\d+)`,
          'gm',
        ),
      ),
    };
  });
}

/** Whether pair gave the web app the generated client of the backend. */
function isPaired(tree: Tree, web: string, backend: string): boolean {
  const client = `${backend}/.sdk-it/package.json`;
  if (!tree.exists(client)) return false;
  const { dependencies = {} } = readJson<{
    dependencies?: Record<string, string>;
  }>(tree, `${web}/package.json`);
  const { name: clientName = '' } = readJson<ProjectManifest>(tree, client);
  return Object.hasOwn(dependencies, clientName);
}

const localPostgres = String.raw`postgres(?:ql)?://(?:[^\s"'/]*@)?(?:127\.0\.0\.1|localhost|\[::1\])(?::(?<port>\d+))?`;
const anyPostgresUrl = String.raw`${localPostgres}(?=[/?"'\s]|$)`;

function databaseAddress(tree: Tree): Address {
  const packages = projectRootsWith(tree, 'prisma.config.ts');
  const backends = packages.flatMap((root) => {
    const { name: packageName } = readJson<ProjectManifest>(
      tree,
      `${root}/package.json`,
    );
    return packageName === undefined ? [] : backendsOf(tree, packageName);
  });
  const connection = `${entryStart('CONNECTION_STRING')}[ \\t]*["']?`;
  const examples = [...packages, ...backends].map((root) =>
    joinPathFragments(root, '.env.example'),
  );
  return {
    variable: databasePortVariable,
    service: 'database',
    before: databasePortBefore,
    committed: [
      ...packages.flatMap((root) => [
        ...manifests(root, /"DATABASE_PORT":\s*"(?<port>\d+)(?=")/g),
        ...manifests(
          root,
          new RegExp(`"CONNECTION_STRING":\\s*"${anyPostgresUrl}`, 'g'),
        ),
      ]),
      ...examples.map((path) => ({
        path,
        find: inText(new RegExp(`${connection}${anyPostgresUrl}`, 'gm')),
      })),
    ],
    others: urlsOfDatabases(
      tree,
      examples.flatMap((path) =>
        [
          ...(tree.read(path, 'utf-8') ?? '').matchAll(
            new RegExp(
              `${connection}${localPostgres}/(?<database>[^\\s?"']+)`,
              'gm',
            ),
          ),
        ].map(({ groups }) => groups?.['database'] ?? ''),
      ),
    ),
  };
}

/** The URLs of the databases of the stack. Another database on localhost can be on a server of a person. */
function urlsOfDatabases(tree: Tree, databases: string[]): Place[] {
  const names = [...new Set(databases)].map((database) =>
    RegExp.escape(database),
  );
  if (names.length === 0) return [];
  const roots = new Set([
    '.',
    ...[...getProjects(tree).values()].map(({ root }) => root),
  ]);
  return [...roots].flatMap((root) =>
    envFiles(
      root,
      new RegExp(
        `${localPostgres}(?=/(?:${names.join('|')})(?:[?"'\\s]|$))`,
        'gm',
      ),
    ),
  );
}

function mcpAddress(tree: Tree): Address {
  const { name: rootName = '' } = readJson<ProjectManifest>(
    tree,
    'package.json',
  );
  return {
    variable: mcpPortVariable,
    service: 'telemetry-mcp',
    before: mcpPortBefore(rootName),
    committed: [{ path: '.mcp.json', find: telemetryUrl }],
    others: [],
  };
}

function telemetryUrl(text: string): Span[] {
  const root = parseTree(text);
  const url =
    root && findNodeAtLocation(root, ['mcpServers', 'telemetry', 'url']);
  if (url === undefined) return [];
  const { offset, length } = url;
  return inText(/^"http:\/\/(?:127\.0\.0\.1|localhost):(?<port>\d+)/g)(
    text.slice(offset, offset + length),
  ).map((span) => ({ ...span, at: offset + span.at }));
}

/** Finds the port of an address, which is the group `port` and ends the match. */
const inText =
  (pattern: RegExp) =>
  (text: string): Span[] =>
    [...text.matchAll(pattern)].map(({ 0: match, index, groups }) => {
      const end = index + match.length;
      const port = groups?.['port'];
      return port === undefined
        ? { port: databasePortBefore, at: end, length: 0 }
        : { port: Number(port), at: end - port.length, length: port.length };
    });

const rootEntry = (path: string, variable: string): Place => ({
  path,
  find: inText(
    new RegExp(`${entryStart(variable)}[ \\t]*["']?(?<port>\\d+)`, 'gm'),
  ),
});

const manifests = (root: string, pattern: RegExp): Place[] =>
  ['package.json', 'project.json'].map((file) => ({
    path: joinPathFragments(root, file),
    find: inText(pattern),
  }));

const envFiles = (root: string, pattern: RegExp): Place[] =>
  ['.env.example', '.env'].map((file) => ({
    path: joinPathFragments(root, file),
    find: inText(pattern),
  }));

const portsIn = (tree: Tree, { path, find }: Place): number[] =>
  find(tree.read(path, 'utf-8') ?? '').map(({ port }) => port);

function movePort(
  tree: Tree,
  { path, find }: Place,
  before: number,
  after: number,
): void {
  const text = tree.read(path, 'utf-8') ?? '';
  const moved = find(text)
    .filter(({ port }) => port === before)
    .reduceRight(
      (rest, { at, length }) =>
        `${rest.slice(0, at)}${length === 0 ? ':' : ''}${after}${rest.slice(at + length)}`,
      text,
    );
  if (moved !== text) tree.write(path, moved);
}
