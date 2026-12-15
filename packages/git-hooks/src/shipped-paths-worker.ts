// Runs in a snapshot, with the snapshot as its current folder, as a tool of
// the hook: `node shipped-paths-worker.<ext> <request> <result>`. It loads the
// nx of the snapshot, never the nx next to this file, so nx reads the
// workspace of the commit with the packages of the commit. The request file
// holds the changed paths, as a JSON array; the result file gets the release
// projects whose build reads one of them, as `shipped-paths.ts` reads it.
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const {
  positionals: [requestFile, resultFile],
} = parseArgs({ allowPositionals: true });
if (requestFile === undefined || resultFile === undefined)
  throw new TypeError('usage: shipped-paths-worker <request> <result>');

const nx = createRequire(join(process.cwd(), 'package.json'));
const nxJsonModule: typeof import('nx/src/config/nx-json.js') = nx(
  nx.resolve('nx/src/config/nx-json'),
);
const projectGraphModule: typeof import('nx/src/project-graph/project-graph.js') =
  nx(nx.resolve('nx/src/project-graph/project-graph'));
const fileMapModule: typeof import('nx/src/project-graph/file-map-utils.js') =
  nx(nx.resolve('nx/src/project-graph/file-map-utils'));
const releaseConfigModule: typeof import('nx/src/command-line/release/config/config.js') =
  nx(nx.resolve('nx/src/command-line/release/config/config'));
const affectedModule: typeof import('nx/src/project-graph/affected/affected-tasks.js') =
  nx(nx.resolve('nx/src/project-graph/affected/affected-tasks'));
const fileUtilsModule: typeof import('nx/src/project-graph/file-utils.js') = nx(
  nx.resolve('nx/src/project-graph/file-utils'),
);
const projectRootsModule: typeof import('nx/src/project-graph/utils/find-project-for-path.js') =
  nx(nx.resolve('nx/src/project-graph/utils/find-project-for-path'));
const { readNxJson } = nxJsonModule;
const { createProjectGraphAsync } = projectGraphModule;
const { createProjectFileMapUsingProjectGraph } = fileMapModule;
const { createNxReleaseConfig } = releaseConfigModule;
const { computeAffectedTasks } = affectedModule;
const { calculateFileChanges } = fileUtilsModule;
const { createProjectRootMappings, findProjectForPath } = projectRootsModule;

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
if (error !== null)
  throw new Error(`nx release rejects its config: ${JSON.stringify(error)}`);
const released = new Set(
  Object.values(nxReleaseConfig?.groups ?? {}).flatMap(
    (group) => group.projects,
  ),
);

// nx matches each changed path against the inputs of each build task, as
// `nx affected --explain` does. The match reads the patterns of the inputs,
// not the files on disk, so a deleted path matches the inputs that read it
// while it was there.
const { explanation, taskGraph } = await computeAffectedTasks({
  projectGraph: graph,
  nxJson,
  targets: ['build'],
  touchedFiles: calculateFileChanges(paths, { files: paths }),
  explain: true,
});
const roots = createProjectRootMappings(graph.nodes);
const shipped = new Map<string, string[]>();
for (const [task, reasons] of Object.entries(explanation?.affected ?? {})) {
  const project = taskGraph.tasks[task]?.target.project;
  if (project === undefined || !released.has(project)) continue;
  for (const { kind, file } of reasons) {
    // A build also reads the files of other projects, such as the outputs of
    // a dependency: those ship in that project, not in this one.
    if (
      kind !== 'input-file' ||
      file === undefined ||
      findProjectForPath(file, roots) !== project
    )
      continue;
    shipped.set(project, [...(shipped.get(project) ?? []), file]);
  }
}
await writeFile(
  resultFile,
  JSON.stringify(
    [...shipped]
      .map(([project, files]) => ({
        project,
        paths: [...new Set(files)].sort(),
      }))
      .sort((left, right) => left.project.localeCompare(right.project)),
  ),
);
