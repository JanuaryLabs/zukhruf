// Runs in a snapshot, with the snapshot as its current folder, as a tool of
// the hook: `node shipped-paths-worker.<ext> <request> <result>`. It loads the
// nx of the snapshot, never the nx next to this file, so nx reads the
// workspace of the commit with the packages of the commit. The request file
// holds the changed paths, as a JSON array; the result file gets the release
// projects whose build reads one of them, with the source folder and the
// changed tests of each, the release projects with a changed API report, and
// the types that release, or null when the repo releases nothing, as
// `shipped-paths.ts` reads it.
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, posix } from 'node:path';
import { parseArgs } from 'node:util';

const {
  positionals: [requestFile, resultFile],
} = parseArgs({ allowPositionals: true });
if (requestFile === undefined || resultFile === undefined)
  throw new TypeError('usage: shipped-paths-worker <request> <result>');

const nx = createRequire(join(process.cwd(), 'package.json'));
const { readNxJson } = load<typeof import('nx/src/config/nx-json.js')>(
  'nx/src/config/nx-json',
  'readNxJson',
);
const { createProjectGraphAsync } = load<
  typeof import('nx/src/project-graph/project-graph.js')
>('nx/src/project-graph/project-graph', 'createProjectGraphAsync');
const { createProjectFileMapUsingProjectGraph } = load<
  typeof import('nx/src/project-graph/file-map-utils.js')
>(
  'nx/src/project-graph/file-map-utils',
  'createProjectFileMapUsingProjectGraph',
);
const { createNxReleaseConfig } = load<
  typeof import('nx/src/command-line/release/config/config.js')
>('nx/src/command-line/release/config/config', 'createNxReleaseConfig');
const { computeAffectedTasks } = load<
  typeof import('nx/src/project-graph/affected/affected-tasks.js')
>('nx/src/project-graph/affected/affected-tasks', 'computeAffectedTasks');
const { calculateFileChanges } = load<
  typeof import('nx/src/project-graph/file-utils.js')
>('nx/src/project-graph/file-utils', 'calculateFileChanges');
const { createProjectRootMappings, findProjectForPath } = load<
  typeof import('nx/src/project-graph/utils/find-project-for-path.js')
>(
  'nx/src/project-graph/utils/find-project-for-path',
  'createProjectRootMappings',
  'findProjectForPath',
);
const { getProjectSourceRoot, projectHasTarget } = load<
  typeof import('nx/src/utils/project-graph-utils.js')
>(
  'nx/src/utils/project-graph-utils',
  'getProjectSourceRoot',
  'projectHasTarget',
);

const parsed: unknown = JSON.parse(await readFile(requestFile, 'utf8'));
if (
  !Array.isArray(parsed) ||
  !parsed.every((path): path is string => typeof path === 'string')
)
  throw new TypeError(`the request is no list of paths: ${requestFile}`);
const paths = parsed;

const nxJson = readNxJson();
const graph = await createProjectGraphAsync({ exitOnError: false });

// The projects of each release group, as nx release resolves them from the
// release config of nx.json and the files that it extends.
const { error, nxReleaseConfig } = await createNxReleaseConfig(
  graph,
  await createProjectFileMapUsingProjectGraph(graph),
  nxJson.release ?? {},
);
// A release group that matches no project, such as the group that nx makes
// when the repo has no release config and no public library: nx release
// stops before it versions a project, so the repo releases nothing and ships
// nothing.
if (error?.code === 'RELEASE_GROUP_MATCHES_NO_PROJECTS') {
  await writeFile(resultFile, 'null');
  process.exit(0);
}
if (error !== null || nxReleaseConfig === null)
  throw new Error(`nx release rejects its config: ${JSON.stringify(error)}`);
const released = new Set(
  Object.values(nxReleaseConfig.groups ?? {}).flatMap(
    (group) => group.projects,
  ),
);
// The Conventional Commits types that nx release makes a version of, in the
// order of the resolved config: its defaults, then the types that the repo
// adds.
const types: unknown = nxReleaseConfig.conventionalCommits.types ?? {};
if (typeof types !== 'object' || types === null)
  throw new TypeError('nx release gives no commit types');
const releasingTypes = Object.entries(types)
  .filter(
    ([, type]: [string, unknown]) =>
      Reflect.get(Object(type), 'semverBump') !== 'none',
  )
  .map(([type]) => type);

// nx matches each changed path against the inputs of each build and test
// task, as `nx affected --explain` does. The match reads the patterns of the
// inputs, not the files on disk, so a deleted path matches the inputs that
// read it while it was there.
const { explanation, taskGraph } = await computeAffectedTasks({
  projectGraph: graph,
  nxJson,
  targets: ['build', 'test'],
  touchedFiles: calculateFileChanges(paths, { files: paths }),
  explain: true,
});
const roots = createProjectRootMappings(graph.nodes);
// The changed paths of each release project that its build reads, and those
// that its test reads.
const inputs = {
  build: new Map<string, string[]>(),
  test: new Map<string, string[]>(),
};
for (const [task, reasons] of Object.entries(explanation?.affected ?? {})) {
  const target = taskGraph.tasks[task]?.target;
  if (
    target === undefined ||
    !released.has(target.project) ||
    (target.target !== 'build' && target.target !== 'test')
  )
    continue;
  const { project } = target;
  const files = inputs[target.target];
  for (const { kind, file } of reasons) {
    // A task also reads the files of other projects, such as the outputs of
    // a dependency: those belong to that project, not to this one.
    if (
      kind !== 'input-file' ||
      file === undefined ||
      findProjectForPath(file, roots) !== project
    )
      continue;
    files.set(project, [...(files.get(project) ?? []), file]);
  }
}
// The changed API reports of each release project. API Extractor writes the
// report of a package to the etc folder of the project by default, one
// <name>[.<subpath>].api.md for each entry point, and the api-report target
// of @zukhruf/nx keeps that folder. A report is no input of the build, so it
// is matched by the root of its project.
const reports = new Map<string, string[]>();
for (const path of paths) {
  const project = findProjectForPath(path, roots);
  if (project === null || !released.has(project)) continue;
  if (
    !posix.matchesGlob(
      posix.relative(projectNode(project).data.root, path),
      'etc/*.api.md',
    )
  )
    continue;
  reports.set(project, [...(reports.get(project) ?? []), path]);
}

const shipped = inputs.build;
const packages = await Promise.all(
  [...shipped].sort(byProject).map(async ([project, files]) => {
    const node = projectNode(project);
    return {
      ...(await releaseProject(project)),
      paths: [...new Set(files)].sort(),
      sourceRoot: getProjectSourceRoot(node.data),
      tests: projectHasTarget(node, 'test')
        ? [...new Set(inputs.test.get(project) ?? [])]
            .filter((path) => !files.includes(path))
            .sort()
        : null,
    };
  }),
);
const apiReports = await Promise.all(
  [...reports].sort(byProject).map(async ([project, files]) => ({
    ...(await releaseProject(project)),
    paths: [...new Set(files)].sort(),
  })),
);
await writeFile(
  resultFile,
  JSON.stringify({ releasingTypes, packages, apiReports }),
);

// A module of the nx of the snapshot, once it has each function that this
// file calls: another version of nx can lack one.
function load<Module>(
  path: string,
  ...names: (keyof Module & string)[]
): Module {
  const module: unknown = nx(nx.resolve(path));
  if (!hasFunctions<Module>(module, names))
    throw new TypeError(`${path} of this nx has no ${names.join(' or no ')}`);
  return module;
}

function hasFunctions<Module>(
  module: unknown,
  names: readonly (keyof Module & string)[],
): module is Module {
  return (
    typeof module === 'object' &&
    module !== null &&
    names.every((name) => typeof Reflect.get(module, name) === 'function')
  );
}

function byProject([left]: [string, unknown], [right]: [string, unknown]) {
  return left.localeCompare(right);
}

function projectNode(project: string) {
  const node = graph.nodes[project];
  if (node === undefined)
    throw new TypeError(`the project graph has no ${project}`);
  return node;
}

// A release project with its root and the name of its package on npm.
async function releaseProject(project: string) {
  const { root } = projectNode(project).data;
  const manifest: unknown = JSON.parse(
    await readFile(join(root, 'package.json'), 'utf8'),
  );
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !('name' in manifest) ||
    typeof manifest.name !== 'string'
  )
    throw new TypeError(`the package.json of ${project} has no name`);
  return { project, root, packageName: manifest.name };
}
