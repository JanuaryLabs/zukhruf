import { readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';

import type { StagedCommit } from './commit.ts';

// What the staged commit ships: the projects of the repo's nx release group
// whose build reads a changed path, and the Conventional Commits types that
// nx release makes a version of, a fact of the workspace.
export interface ShippedPaths {
  // In the order of the repo's resolved release config.
  readonly releasingTypes: readonly string[];
  // Sorted by project.
  readonly packages: readonly [ShippedPackage, ...ShippedPackage[]];
}

// One project of the repo's nx release group.
export interface ReleaseProject {
  readonly project: string;
  // The folder of the project, relative to the repo.
  readonly root: string;
  // The name of the package on npm, from the package.json of the project.
  readonly packageName: string;
}

// One project of the repo's nx release group, with the changed paths of the
// commit that it ships, relative to the repo.
export interface ShippedPackage extends ReleaseProject {
  // Sorted.
  readonly paths: readonly string[];
  // The folder of the project's source, relative to the repo, as nx gives it:
  // the `sourceRoot` of the project, else its `src` folder when there is one,
  // else its root.
  readonly sourceRoot: string;
  // The changed paths of the project that its test target reads and its build
  // does not, sorted, a deleted path too; null when the project has no test
  // target.
  readonly tests: readonly string[] | null;
}

// One project of the repo's nx release group, with the API reports that the
// commit changes, adds or deletes: the files `<root>/etc/*.api.md` that API
// Extractor writes, one for each entry point of the package, by path relative
// to the repo, sorted.
export interface ChangedApiReports extends ReleaseProject {
  readonly paths: readonly [string, ...string[]];
}

// What the worker finds in the staged commit, when the repo releases.
interface ReleaseChanges {
  readonly releasingTypes: readonly string[];
  readonly packages: readonly ShippedPackage[];
  readonly apiReports: readonly ChangedApiReports[];
}

// The worker beside this module: a .ts file when the package runs from its
// source, a .js file when it runs from dist.
const worker = join(
  import.meta.dirname,
  `shipped-paths-worker${extname(import.meta.filename)}`,
);

// The changed paths of the staged commit that a published package ships,
// grouped by project, or undefined when the commit ships nothing. A path
// ships when nx counts it as an input of the build target of the project that
// owns it, and that project is in a release group of the repo's nx release
// config. A deleted path counts when the build read it, because deleting it
// changes the package. nx runs in the snapshot of the staged commit, with its
// packages (ADR 0012), so it judges the commit, not the working tree. A repo
// whose release group matches no project releases nothing, so it ships
// nothing.
export async function shippedPaths(
  commit: StagedCommit,
): Promise<ShippedPaths | undefined> {
  const changes = await releaseChanges(commit);
  if (changes === undefined) return undefined;
  const [first, ...rest] = changes.packages;
  if (first === undefined) return undefined;
  return { releasingTypes: changes.releasingTypes, packages: [first, ...rest] };
}

// The API reports of the repo's nx release group that the staged commit
// changes, adds or deletes, grouped by project and sorted by it: none when the
// repo releases nothing. No build reads a report, so a report belongs to the
// release project whose root holds it, as nx finds the project of a path.
export async function changedApiReports(
  commit: StagedCommit,
): Promise<readonly ChangedApiReports[]> {
  return (await releaseChanges(commit))?.apiReports ?? [];
}

// What nx finds in the staged commit, in the snapshot of the commit with its
// packages (ADR 0012), or undefined when the commit changes nothing or the
// repo releases nothing.
async function releaseChanges(
  commit: StagedCommit,
): Promise<ReleaseChanges | undefined> {
  const changes = await commit.changes();
  if (changes.length === 0) return undefined;
  const snapshot = await commit.snapshot({ packages: true });
  await using files = await new TemporaryFiles().directory(
    'git-hooks-shipped-',
  );
  const request = join(files.path, 'request.json');
  const result = join(files.path, 'result.json');
  await writeFile(request, JSON.stringify(changes.map(({ path }) => path)));
  const run = await snapshot.run(process.execPath, [worker, request, result]);
  if (run.status !== 0)
    throw new Error(
      `nx could not tell which staged paths a published package ships (exit ${String(run.status)}):\n${run.stderr.trimEnd()}`,
    );
  const found: unknown = JSON.parse(await readFile(result, 'utf8'));
  if (found === null) return undefined;
  if (!isReleaseChanges(found))
    throw new TypeError(
      `the worker wrote a result that is not known: ${JSON.stringify(found)}`,
    );
  return found;
}

function isReleaseChanges(value: unknown): value is ReleaseChanges {
  return (
    typeof value === 'object' &&
    value !== null &&
    'releasingTypes' in value &&
    isStrings(value.releasingTypes) &&
    'packages' in value &&
    Array.isArray(value.packages) &&
    value.packages.every(isShippedPackage) &&
    'apiReports' in value &&
    Array.isArray(value.apiReports) &&
    value.apiReports.every(isChangedApiReports)
  );
}

function isReleaseProject(value: unknown): value is ReleaseProject {
  return (
    typeof value === 'object' &&
    value !== null &&
    'project' in value &&
    typeof value.project === 'string' &&
    'root' in value &&
    typeof value.root === 'string' &&
    'packageName' in value &&
    typeof value.packageName === 'string'
  );
}

function isChangedApiReports(value: unknown): value is ChangedApiReports {
  return (
    isReleaseProject(value) &&
    'paths' in value &&
    isStrings(value.paths) &&
    value.paths.length > 0
  );
}

function isShippedPackage(value: unknown): value is ShippedPackage {
  return (
    isReleaseProject(value) &&
    'paths' in value &&
    isStrings(value.paths) &&
    'sourceRoot' in value &&
    typeof value.sourceRoot === 'string' &&
    'tests' in value &&
    (value.tests === null || isStrings(value.tests))
  );
}

function isStrings(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => typeof item === 'string')
  );
}
