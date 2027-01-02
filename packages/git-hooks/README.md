# @zukhruf/git-hooks

Git hooks written in TypeScript. A pre-commit hook runs steps in order against the staged commit. `Format` checks the staged copy of each file with Prettier and changes nothing. `Sync` runs `nx sync` on the staged commit and stages only the files that sync wrote. `Codegen` builds generated files when nx says that their projects are affected. `AffectedTests` runs the tests of the projects that the staged changes affect. Other steps stop the commit: `NoNumericPins` when a file writes a Node or npm version as a number, `NpmrcPolicy` when `.npmrc` does not decide how npm installs, `LockfileSync` when `package-lock.json` does not record each `package.json`, `OneRuntimeCopy` when the lockfile installs a runtime package in more than one folder, `NoOutsideLinks` when the repo uses a package from another checkout, `InstallScriptsReviewed` when a package has an install script that `allowScripts` does not decide, and `DockerfileInstallsFromLockfile` when a Dockerfile installs packages without the lockfile. `DependencyChecks` lints the `package.json` of each touched project with the ESLint of the commit. A step reads a tree of the commit, and runs its tools in a snapshot of the commit, never in the working tree. A pre-push hook runs steps in order against the push. Its build step builds each pushed commit in a snapshot, never the working tree. `MergeUpstream` merges the remote branch of HEAD's branch when the branch lacks its commits, as git pull does, and stops the push one time, so no agent runs git pull. `NewestRelease` moves the packages of its scopes to their newest release in one commit of its own, and stops the push one time. A commit-msg hook runs steps in order against the message of the commit and the staged commit. Its scope step stops a subject that nx release reads with the wrong scope. Its breaking step stops a message that nx release reads as a breaking change. Its release-type step stops a commit that changes shipped files of a published package when nx release makes no version of its type. Its consumers step stops a commit that changes the public API of a published package unless a trailer names the agent-backlog items that it filed in the repos that must change, and names the repos that use the package. Its trailer step stops a message that ends with an attribution trailer, Co-authored-by or Claude-Session. Its outside-names step stops a commit that adds the name of a repo that this repo does not depend on. A repo adds a step of its own as a class.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

Add the package and the repo's own Prettier:

```sh
npm install --save-dev @zukhruf/git-hooks prettier
```

Write the hook in `.husky/pre-commit.ts`, and make it executable:

```ts
#!/usr/bin/env node
import { Format, preCommit } from '@zukhruf/git-hooks';

await preCommit([new Format()]);
```

Git runs a hook by its name, and Node runs a TypeScript file only when its name ends in `.ts`. So `.husky/pre-commit` is a link to the TypeScript file. Commit the link:

```sh
chmod +x .husky/pre-commit.ts
ln -s pre-commit.ts .husky/pre-commit
```

The hook uses `await` at the top level, so Node must read it as a module. When `package.json` has no `"type": "module"`, name the file `pre-commit.mts`, and link `.husky/pre-commit` to that name.

Tell git where the hooks are, in the `prepare` script of `package.json`:

```json
{ "scripts": { "prepare": "git config core.hooksPath .husky || exit 0" } }
```

## Check the format of the staged files

`Format` checks the staged copy of each staged file with the Prettier and the Prettier config of the commit. It runs Prettier in the snapshot of the staged commit, with the commit's packages (see [Where a step runs its tools](#where-a-step-runs-its-tools)). It skips the files that `.prettierignore` names, the files that Prettier has no parser for, and links, because the staged copy of a link is the path that it points to. When a file is not formatted, or Prettier cannot parse it, the commit stops and the hook names each file:

```text
format    2 staged files are not formatted:
            src/app.ts
            docs/notes.md (SyntaxError: Unexpected token (3:1))
          Run `npx prettier --write src/app.ts docs/notes.md`, stage them, and commit again.
✖ commit stopped by the pre-commit hook
```

When Prettier itself fails, for example because its config cannot be read or a plugin is not installed, the commit stops too, and the hook prints what Prettier said.

The step changes no file and stages nothing. A file that is partly staged is judged as the commit holds it.

## Stage the files that nx sync writes

`Sync` runs `nx sync` in a snapshot of the staged commit, and stages the files that it changed there. The option `stage` holds globs of the files that the sync generators of the repo write. The default is `**/tsconfig*.json`. A repo with the Tailwind sync generator adds its style sheets:

```ts
import { Format, Sync, preCommit } from '@zukhruf/git-hooks';

await preCommit([
  new Sync({ stage: ['**/tsconfig*.json', '**/styles.css'] }),
  new Format(),
]);
```

nx sync reads the staged commit, so an edit that is not staged does not change what it writes. The step stages only a changed file that `stage` matches. It also writes that file into the working tree, but only when the working-tree copy still equals the old staged copy, so `git status` stays clean. When the working-tree copy holds another edit, the step leaves it, and the hook names it. When `nx sync` fails, the commit stops, and the hook shows the reason that nx gave. A partial commit, such as `git commit --only` or `git commit <paths>`, cannot take a synced file: the commit stops, and the hook names the files and the command that adds them (see [Write generated files](#write-generated-files)).

The snapshot holds the commit only, so a gitignored file that a target generates is not there. The option `before` holds nx targets that the step runs in the snapshot, in order, before `nx sync`, for a sync generator whose input is such a file. An OpenAPI document that a sync generator derives from a backend needs the backend's generated Prisma client:

```ts
new Sync({
  before: ['@acme/db:generate'],
  stage: ['**/tsconfig*.json', 'apps/web/src/backend.openapi'],
});
```

When a `before` target fails, the commit stops, and the hook names the target and shows its output. The step does not stage what a `before` target writes: only a changed file that `stage` matches.

## Refuse a Node or npm version written as a number

`NoNumericPins` keeps every repo on the current LTS of Node and the latest npm. It reads the staged copy of each staged `.nvmrc`, workflow under `.github/`, Dockerfile and `package.json`. The commit stops when one of them picks a version by number:

- an `.nvmrc` such as `22`, and a `node-version: '22.x'` of a workflow; write `lts/*`;
- an image such as `FROM node:22-alpine`; write `node:lts-alpine`;
- `npm@11` in a workflow or a Dockerfile, a `packageManager` such as `npm@11.0.0`, and an `allowScripts` key such as `esbuild@0.25.0`; write `npm@latest`, and name the package without a version;
- `engines.node` and `engines.npm` in a `package.json`; drop them;
- a `version` with a number, such as `>=12`, for `node` or `npm` in `devEngines`, in one object or in an array of them; drop the `version`.

Other files that hold versions stay out: `package-lock.json` keeps the engines of its dependencies, EAS requires an exact build Node in `eas.json`, an `@types/node` range is a dependency, `engines.vscode` names the editor, and dated docs record what ran.

```ts
import { Format, NoNumericPins, Sync, preCommit } from '@zukhruf/git-hooks';

await preCommit([new Sync(), new Format(), new NoNumericPins()]);
```

## Keep package-lock.json in step with each package.json

`LockfileSync` runs when a commit changes a `package.json`, `package-lock.json` or `.npmrc`, a deletion included. The commit stops when the staged lockfile does not record the staged manifests, so CI and each image install the commit with `npm ci`:

- each dependency of a staged `package.json` must have the spec that the lockfile recorded for its project. `npm ci` accepts a range edit that the locked version still satisfies, such as `^1.0.0` to `^1.2.0` with `1.3.0` locked, so the lockfile would keep the old range;
- then `npm ci --dry-run` runs in the snapshot of the staged commit: npm's own check that the lockfile holds each dependency of each `package.json`, such as a new workspace package. It reads the npm cache first and the registry only for what the cache does not hold. It runs with `npx --yes npm@latest`, the npm that CI installs, never the `npm` on PATH: npm 12 refuses a lockfile that lost the `patched` entry of a `patchedDependencies` patch, and npm 11 accepts it ([ADR 0009](./docs/adr/0009-the-lockfile-step-runs-npm-ci-with-npm-latest.md)). The message names the npm version that refused.

A commit with a `package.json` and no `package-lock.json` stops too. The fix for each case is the same: run `npx npm@latest install`, stage `package-lock.json`, and commit again.

```ts
import { LockfileSync, NpmrcPolicy, preCommit } from '@zukhruf/git-hooks';

await preCommit([new NpmrcPolicy(), new LockfileSync()]);
```

## Decide how npm installs, in the repo

`NpmrcPolicy` reads the staged `.npmrc` on each commit. The repo's `.npmrc` decides two settings for each install, so the `~/.npmrc` of the user never does:

- `legacy-peer-deps=false`: npm resolves peer dependencies for real. Write `legacy-peer-deps=true` only under a comment that names the peer conflict and the backlog item that tracks it, such as `# express 5 against a peer of express 4 (#2394)`.
- `strict-allow-scripts=true`: an install fails when a dependency has an install script that `allowScripts` in `package.json` does not name. Without it, npm skips the script and only warns.

The commit stops when `.npmrc` is missing, when a setting is missing, has another value, or is set twice (npm reads a key that is set twice as a list), and when `legacy-peer-deps=true` has no such comment. The step reads `.npmrc` as npm does: spaces around `=`, quoted values and a comment after a value are allowed, and only the keys above the first `[section]` count.

```ts
import { NoNumericPins, NpmrcPolicy, preCommit } from '@zukhruf/git-hooks';

await preCommit([new NoNumericPins(), new NpmrcPolicy()]);
```

## Install from the lockfile in a Dockerfile

`DockerfileInstallsFromLockfile` reads the staged copy of each staged Dockerfile, in any case, such as `Dockerfile`, `Dockerfile.migration`, `api.Dockerfile` or `dockerfile.api`. The commit stops when a `RUN` instruction installs packages without the lockfile: `npm install` (and its other names, such as `npm i` and `npm add`), `yarn` or `yarn add`, and `pnpm` or `bun` with `install`, `i` or `add`. `npm install` resolves the ranges of `package.json` when the image builds, so the image runs versions that no commit names. Write `npm ci` after a `COPY` of `package.json` and `package-lock.json`, and `npm ci --omit=dev` for a runtime image. A global install of a tool, such as `npm install -g npm@latest`, passes.

The step reads `RUN` as Docker does: continuation lines, flags such as `--mount`, the exec form `["npm", "install"]`, and a heredoc.

```ts
import {
  DockerfileInstallsFromLockfile,
  NoNumericPins,
  preCommit,
} from '@zukhruf/git-hooks';

await preCommit([new NoNumericPins(), new DockerfileInstallsFromLockfile()]);
```

## Keep one copy of each runtime package

`OneRuntimeCopy` runs when a commit changes `package-lock.json`. It reads the staged lockfile, which lists each folder that `npm ci` installs, nested folders too, such as `node_modules/a/node_modules/react`. The commit stops when a runtime package has more than one folder, and the hook names each folder with its version. Two copies of `react` fail with "Invalid hook call", and two copies of `zod` put both in a bundle. Two folders of the same version count as two copies, because each is its own module. A workspace link is not a copy.

The step always checks `react`, `react-dom` and `zod`. `packages` names more, such as `ai`. Tooling that pins an older major, such as `zod` 3 for `@expo/cli`, gets its own copy when the root declares the runtime major: npm hoists the root's and nests the tool's. Name that folder in `allowed`, with the reason. The commit stops when an allowed folder is no longer in the lockfile, so remove it then.

```ts
import { LockfileSync, OneRuntimeCopy, preCommit } from '@zukhruf/git-hooks';

await preCommit([
  new LockfileSync(),
  new OneRuntimeCopy({
    allowed: {
      'node_modules/@expo/cli/node_modules/zod':
        '@expo/cli pins zod 3, and no bundle loads it',
    },
  }),
]);
```

## Install no package from another checkout

`NoOutsideLinks` runs at each commit. The commit stops when the staged `package-lock.json` links a folder outside the repo, as `npm link <folder>` writes it: an entry with `"link": true` whose `resolved` is absolute or names a folder above the repo root. The commit also stops when a package in `node_modules` of the root or of a workspace is a link whose real path is outside the repo, such as a link that `ln -s` made. A link to the entry of the same name in another `node_modules`, as a snapshot mirrors an install, is judged by that entry, so a mirror of an `npm link` still stops the commit. No commit holds `node_modules`, so this step reads the install in the working tree (ADR 0006). The hook names each package and the folder that it links to. Push the package (a push to its main releases it), then `npm install` the published version. A workspace link points inside the repo, and passes.

A repo that keeps a link to another checkout names the package in `allowed`, as a glob of package names.

```ts
import { NoOutsideLinks, preCommit } from '@zukhruf/git-hooks';

await preCommit([new NoOutsideLinks({ allowed: ['@eltjs/*'] })]);
```

## Decide each install script

`InstallScriptsReviewed` runs when a commit changes `package-lock.json` or the root `package.json`. The commit stops when a package of the staged lockfile has an install script and no key of `allowScripts` in the root `package.json` names it, with `true` or `false`. The hook names each such package, its folders, and the platform that each folder fits.

The lockfile lists the packages of every platform, but npm checks `allowScripts` only for the packages that fit the machine that installs. A package that fits only Linux never stops an install on macOS, and then stops `npm ci` in CI or in a Docker image. The step reads every platform at once, so the commit needs no install on Linux to find it.

A key names a package by its name, or by its name with exact versions joined by `||` that hold the locked version, as npm reads the key. The step skips a bundled package, which never runs its scripts, and leaves a package from git or a tarball to npm, because a key of its source names it, not its name. The step proves that each script has a decision, not that the decision is right: read the script before you name it, and an install on Linux, such as the image build, still proves that an approved script works there. See [ADR 0005](./docs/adr/0005-install-rules-are-read-from-the-staged-lockfile.md).

```ts
import {
  InstallScriptsReviewed,
  NpmrcPolicy,
  preCommit,
} from '@zukhruf/git-hooks';

await preCommit([new NpmrcPolicy(), new InstallScriptsReviewed()]);
```

## Lint the package.json of each touched project

`DependencyChecks` lints the staged `package.json` of each project that the commit touches, with the ESLint and the ESLint config of the commit. It runs ESLint in the snapshot of the staged commit, with the commit's packages. The project of a changed path is the nearest folder above it that has a `package.json` in the staged tree. A deleted path touches its project too. A dependency rule, such as Nx's `dependency-checks`, reports on `package.json`, so a lint of the staged source files alone never runs it. Without this step, an import of an undeclared package passes the commit and fails CI after the push. The step changes nothing. It needs `eslint` in the repo:

```ts
import { DependencyChecks, Format, preCommit } from '@zukhruf/git-hooks';

await preCommit([new Format(), new DependencyChecks()]);
```

## Build generated files

`Codegen` runs nx targets that write generated files in a snapshot of the staged commit. It stages each file that the targets changed there and that `stage` matches. `stage` holds globs. With `when`, it builds only when nx says that the changes of the commit affect one of those projects:

```ts
import { Codegen, Format, Sync, preCommit } from '@zukhruf/git-hooks';

await preCommit([
  new Sync(),
  new Codegen({
    when: ['backend', 'frontend'],
    run: ['backend:build', 'frontend:build'],
    stage: ['openapi.json', 'packages/client/src/**'],
  }),
  new Format(),
]);
```

The targets run in the order that `run` gives. They build from the staged commit, so an edit that is not staged is not in the generated files. When a target fails, the commit stops, and the hook shows the reason that the target gave. The working tree and a partial commit follow the same rules as for `Sync`. Put `Format` after `Codegen`, so that the generated files are checked too. nx and its tasks get the tool environment (see [Where a step runs its tools](#where-a-step-runs-its-tools)), so a target that runs git in a folder of its own does not change the repo.

## Run the tests of the affected projects

A repo with no CI has no gate that keeps a commit with a failing test out of its history. `AffectedTests` is that gate: it runs `nx affected` for the staged paths in the snapshot of the staged commit, so nx runs the tests of each project that the staged changes affect, and of each project that depends on one of them. The step is opt-in. A repo with CI runs its tests there, and the commit does not wait for them ([ADR 0010](./docs/adr/0010-an-opt-in-pre-commit-step-runs-the-tests-of-the-affected-projects.md)).

```ts
import { AffectedTests, Format, preCommit } from '@zukhruf/git-hooks';

await preCommit([new Format(), new AffectedTests()]);
```

- `targets` are the nx targets to run on each affected project. The default is `['test']`.

The tests run on the staged commit, not on the working tree. An edit that is not staged is not in the commit, so it cannot stop a good commit, and it cannot hide a broken one. nx gets the tool environment and the nx cache of the state folder (see [Where a step runs its tools](#where-a-step-runs-its-tools)), so a second commit of the same tree gets its tasks from the cache. The step gives one line:

```text
test      ran test on 3 projects, 1 of 3 tasks from cache
```

When a task fails, the commit stops. The hook names the failed tasks and shows the lines that explain each fail, as [Build](#build-the-pushed-commits) does: for a node:test task, the lines from `✖ failing tests:` on.

```text
test      1 of 2 tasks failed: retrieval:test
            ✖ failing tests:
            test at src/score.test.ts:12:1
            ✖ scores an exact match 1 (1.2ms)
              AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
✖ commit stopped by the pre-commit hook
```

A commit that changes no file, or whose changes affect no project with one of the targets, has nothing to test, and the commit goes on:

```text
test      skipped: no affected project has the target test
```

nx writes the summary of each run to one file in the nx cache of the state folder, so one run of the step at a time uses that cache. A second commit in the same repo waits for the first to end its tests. The commit needs `package-lock.json`, as `Build` does.

## Write a step

A pre-commit step is a subclass of `Step<Commit>`. It names itself and gives an outcome: `this.pass()`, `this.skip(why)` or `this.fail(why)`. A fail stops the commit. A step reads the commit only through its subject. It never reads the working tree, and it never gets an environment. The one exception is the install: no commit holds `node_modules`, so `installRoot` names the folder where the repo installed its packages, and a step that checks the install reads it there (ADR 0006).

`Commit`, `StagedCommit`, `Push`, `CommitMessage` and `CommitMsg` are types, not classes: the hook builds them. Import them with `type`. These are the types that a step uses:

```ts
// The staged commit that a commit-msg step reads.
interface StagedCommit {
  readonly installRoot: string;
  tree(): Promise<Tree>;
  changes(): Promise<readonly DiffEntry[]>;
  ownPaths(): Promise<readonly string[]>; // differ from every parent
  isMerge(): Promise<boolean>; // git has a merge in progress
  touches(globs: readonly string[]): Promise<boolean>;
  gitCommonDirectory(): Promise<string>; // a real path, the same in each worktree
  snapshot(options?: { readonly packages?: false }): Promise<Snapshot>;
  snapshot(options: { readonly packages: true }): Promise<PackagedSnapshot>;
}

// The staged commit of a pre-commit step, which can also stage files.
interface Commit extends StagedCommit {
  generate(
    globs: readonly string[],
    work: (snapshot: PackagedSnapshot) => Promise<void>,
  ): Promise<Generated>;
}

type Generated =
  | { readonly kind: 'staged'; readonly entries: readonly DiffEntry[] }
  | {
      readonly kind: 'not-staged'; // a partial commit
      readonly entries: readonly DiffEntry[];
      readonly reason: string;
    };

interface Push {
  readonly remote: { readonly name: string; readonly url: string };
  readonly updates: readonly RefUpdate[];
  tree(sha: string): Promise<Tree>;
  changes(
    update: Extract<RefUpdate, { kind: 'create' | 'update' }>,
  ): Promise<readonly DiffEntry[]>;
  snapshot(
    sha: string,
    options?: { readonly packages?: false },
  ): Promise<Snapshot>;
  snapshot(
    sha: string,
    options: { readonly packages: true },
  ): Promise<PackagedSnapshot>;
}

interface Tree {
  readonly id: string;
  entries(globs?: readonly string[]): readonly TreeEntry[];
  read(path: string): Promise<string | undefined>;
}

interface TreeEntry {
  readonly path: string;
  readonly kind: 'file' | 'link' | 'submodule';
}

type DiffEntry =
  | {
      readonly change: 'added' | 'modified' | 'type-changed';
      readonly path: string;
      readonly kind: 'file' | 'link' | 'submodule';
    }
  | { readonly change: 'deleted'; readonly path: string };

interface Snapshot {
  readonly folder: string;
  run(
    command: string,
    args: readonly string[],
    options?: RunOptions,
  ): Promise<ProcessResult>;
}

interface PackagedSnapshot extends Snapshot {
  readonly nxCacheDirectory: string;
  bin(
    name: string,
    args: readonly string[],
    options?: RunOptions,
  ): Promise<ProcessResult>;
}

interface RunOptions {
  readonly env?: Readonly<Record<string, string>>; // over the tool environment
  readonly project?: string; // a folder of the snapshot: the command's cwd, and where bin finds node_modules/.bin
}

interface ProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}
```

### Read the commit

`commit.tree()` gives the staged tree: the tree that `git write-tree` writes from the index of the hook. A tree does not change, so a step judges one state of the commit. After `generate` stages a file, `tree()` gives the new tree. `tree.id` is the object id of the tree.

`tree.entries(globs?)` lists the tree entries, without folders. Each entry has its `path` and its `kind`: `file` (also an executable file), `link` or `submodule`. With `globs`, it lists only the paths that match one of them, as `path.matchesGlob` of Node matches them. `tree.read(path)` gives the content of an entry as UTF-8 text, or `undefined` when the tree has no file or link at `path`. The content of a link is the path that it points to, so a step that checks content reads only the entries of the kind `file`.

`commit.changes()` gives the diff entries from the tree of `HEAD` to the staged tree. Each entry has its `path` and its `change`: `added`, `modified`, `deleted` or `type-changed`. An entry that is not deleted also has the `kind` of its new entry. A rename is a deleted entry and an added entry. A step that checks content skips the deleted entries. `commit.touches(globs)` says whether a diff entry matches one of the globs, and deleted entries count. Thus a commit that only deletes `package-lock.json` touches `package-lock.json`.

`commit.ownPaths()` gives the paths whose staged content differs from every parent of the commit. While a merge is in progress, `changes()` also has the paths that the merge takes from the merged commits, and `ownPaths()` does not. For any other commit, both have the same paths. Both also have the same paths in a `pre-merge-commit` hook: git writes `MERGE_HEAD`, the file that names the merged commits, only after that hook, so there the paths from the merged commits count as own paths.

`commit.gitCommonDirectory()` gives the common folder of the repo as a real path: the `.git` folder of its main checkout, which each worktree shares, so a step that asks a tool about the repo names it the same way from each checkout.

This step reads a file that the commit need not change:

```ts
import { type Commit, Step } from '@zukhruf/git-hooks';

export class StrictPeers extends Step<Commit> {
  readonly name = 'npmrc';

  async run(commit: Commit) {
    const npmrc = await (await commit.tree()).read('.npmrc');
    if (npmrc === undefined) return this.fail('the commit has no .npmrc');
    return /^legacy-peer-deps\s*=\s*false\s*$/m.test(npmrc)
      ? this.pass()
      : this.fail('.npmrc does not set legacy-peer-deps=false');
  }
}
```

### Run a tool in a snapshot

`commit.snapshot()` gives the snapshot of the staged tree (see [Where a step runs its tools](#where-a-step-runs-its-tools)). `snapshot.folder` is its folder. `snapshot.run(command, args)` runs a command from the `PATH` in that folder, with the tool environment. A snapshot with packages also has `snapshot.bin(name, args)`, which runs `node_modules/.bin/<name>` of the snapshot in the same way. The option `env` adds variables. Each call gives a `ProcessResult`: the `status`, which is the exit code or `null` when a signal ended the process, the `stdout` and the `stderr`. An exit code other than 0 is a result, not an error. When the command cannot start, the call throws the `StartError` of `@zukhruf/process`, whose `cause` is the error of Node.

A snapshot has no `node_modules` unless the step asks for packages with `commit.snapshot({ packages: true })`, which gives a `PackagedSnapshot`. These are the packages of the commit's own lockfile, so the tree must have `package-lock.json`, or `snapshot` throws. The steps that ask for the same tree share one snapshot, so a step does not change the files in it. A later ask for packages adds a `node_modules` to the same snapshot. A step that writes files uses `generate`. The hook deletes each snapshot after the last step. `snapshot.nxCacheDirectory` is the nx cache of the state folder, where nx writes the summary of its last run.

This step runs npm on the staged tree. `npm ci --dry-run` needs no `node_modules`, so the step asks for no packages:

```ts
import { type Commit, Step } from '@zukhruf/git-hooks';

const npmFiles = ['**/package.json', 'package-lock.json', '.npmrc'];

export class LockfileInSync extends Step<Commit> {
  readonly name = 'lockfile';

  async run(commit: Commit) {
    if (!(await commit.touches(npmFiles)))
      return this.skip('no manifest, lockfile or .npmrc changed');
    const snapshot = await commit.snapshot();
    const npm = await snapshot.run('npm', [
      'ci',
      '--dry-run',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
    ]);
    return npm.status === 0
      ? this.pass('package-lock.json records the manifests')
      : this.fail(npm.stderr.trimEnd());
  }
}
```

### Write generated files

A step that writes files calls `commit.generate(globs, work)`. `work` runs in a private snapshot of the staged tree, with packages. Then the hook stages each file that the work changed, added or deleted there, and that matches one of the globs. A file that `.gitignore` names is not staged. `generate` gives `{ kind: 'staged', entries }`, the diff entries of the files that it staged. After it, `commit.tree()` gives the new staged tree, and the next steps read that tree.

The hook also writes each staged file into the working tree, or deletes it there, but only when the working-tree copy still equals the old staged copy. Thus `git status` stays clean. When the working-tree copy holds another edit, the hook leaves it. It prints a line that names the file, under the name of the step.

When `work` throws, `generate` stages nothing and throws the same error. The hook stages the files with one `git update-index`, which takes the lock of the index. When another git process holds that lock, such as a peer's `git add`, `generate` stages nothing and throws `another git process holds the lock of the index, so the hook could not stage what it generated; commit again`. The working-tree copies are written before that update, so they stay written. Commit again when the other process ends.

In a partial commit, such as `git commit --only` or `git commit <paths>`, git runs the hook with a temporary index, `next-index-<pid>.lock`. Git commits that index and then drops it, so a file that the hook staged there would be in the commit but not in the index of the repo. There, `generate` writes the working-tree copies by the same rule, stages nothing, and gives `{ kind: 'not-staged', entries, reason }`: the reason names the files and the command that adds them to the commit.

```ts
import { type Commit, Step } from '@zukhruf/git-hooks';

export class OpenApi extends Step<Commit> {
  readonly name = 'openapi';

  async run(commit: Commit) {
    try {
      const generated = await commit.generate(
        ['openapi.json'],
        async (snapshot) => {
          const nx = await snapshot.bin('nx', ['run', 'api:openapi']);
          if (nx.status !== 0) throw new Error(nx.stderr.trimEnd());
        },
      );
      if (generated.kind === 'not-staged') return this.fail(generated.reason);
      return this.pass(`staged ${generated.entries.length} generated files`);
    } catch (error) {
      if (!Error.isError(error)) throw error;
      return this.fail(error.message);
    }
  }
}
```

### How a hook runs its steps

`preCommit`, `prePush` and `commitMsg` run their steps with one loop. The loop runs the steps in order, prints the outcome of each step, and stops at the first fail. When each step passed or skipped, the pre-commit hook writes the tree of the index again: the index guard. When that tree differs from the last staged tree that the steps read, the commit stops: the index changed while the hook ran, for example because another session ran `git add`. The pre-push hook has a guard of its own: [a ref that moves while the hook runs](#a-ref-that-moves-while-the-hook-runs). At the end, the hook deletes each snapshot that the steps opened.

### Test a step

`@zukhruf/git-hooks/testing` runs steps as each hook runs them, with the folder and the environment that the test gives. It gives the outcome of each step that ran, in order, and stops after the first fail, as the hook does. When a guard of the hook stops the commit or the push after the steps, the last outcome is that fail. `prePush` of this entry never sends a commit: no `git push` runs it, so a local ref that moved is a fail. The index guard, the guard against [a ref that moves while the hook runs](#a-ref-that-moves-while-the-hook-runs), `generate` and the snapshots work as in the hook:

- `preCommit({ root, environment }, steps)` runs pre-commit steps against the index of the repo at `root`.
- `prePush({ root, environment, remote, input }, steps)` runs pre-push steps. `remote` has the `name` and the `url`, and `input` holds the lines that git gives the hook on its standard input.
- `commitMsg({ root, environment, file }, steps)` runs commit-msg steps on the message in `file` and on the index of the repo at `root`.

```ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { preCommit } from '@zukhruf/git-hooks/testing';

import { StrictPeers } from './strict-peers.ts';

test('a commit without .npmrc fails', async () => {
  // Arrange
  await using repo = await mkdtempDisposable(join(tmpdir(), 'npmrc-'));
  execFileSync('git', ['init', '--quiet'], { cwd: repo.path });
  await writeFile(join(repo.path, 'package.json'), '{}\n');
  execFileSync('git', ['add', 'package.json'], { cwd: repo.path });

  // Act
  const [outcome] = await preCommit(
    { root: repo.path, environment: process.env },
    [new StrictPeers()],
  );

  // Assert
  assert.equal(outcome?.kind, 'fail');
});
```

## Install the pre-push hook

Git runs the pre-push hook before `git push` sends commits to a remote. Write the hook in `.husky/pre-push.ts`:

```ts
#!/usr/bin/env node
import { Build, prePush } from '@zukhruf/git-hooks';

await prePush([new Build()]);
```

Make it executable, and commit a link to it, as for the pre-commit hook:

```sh
chmod +x .husky/pre-push.ts
ln -s pre-push.ts .husky/pre-push
```

The hook uses `await` at the top level, so Node must read it as a module. When `package.json` has no `"type": "module"`, name the file `pre-push.mts`, and link to that name. The `prepare` script in [Use it](#use-it) tells git where both hooks are.

Git gives the hook the name and the URL of the remote, and one line for each ref that the push changes. `prePush` reads them into a `Push`. It runs the steps in order and prints the outcome of each step. At the first fail, the push stops.

### A ref that moves while the hook runs

Git gives the hook the commit of each pushed ref, and the steps judge that commit. But over some transports, such as `https`, git reads the ref again after the hook. Thus a commit that another session makes on the branch while the hook runs could go out, and no step judged it. Another push of the checkout can also move the branch on the remote meanwhile, and git then refuses its own send (`cannot lock ref`).

When each step passed or skipped, the hook reads each pushed ref again, and the remote-tracking ref of each remote branch. A push or a fetch of this checkout writes the remote-tracking ref, so the hook makes no network call for this. It reads this ref only when the remote has one URL for fetch and push. When one of them moved, the hook sends the commits that the steps judged, by their shas, and stops git's own send:

```text
✔ sent b7c04c5 to refs/heads/main; refs/heads/main moved while the hook ran, and newer commits go with the next push; git reports a failed push, because the hook stopped git's own send
error: failed to push some refs to 'https://github.com/acme/app.git'
```

The judged commit is on the remote, although `git push` ends with exit code 1. The next push gives the newer commits to the steps. When another push brought the judged commit already, the line says `the remote already has b7c04c5 on refs/heads/main`. With `-u`, the push that the hook sent does not set the upstream; the next push does.

In each of these cases, the hook sends nothing. When a pushed ref moved here, it stops the push:

| Case                                                                                                                    | Why                                                                             |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| The branch no longer contains the judged commit, as after `git reset` or `git commit --amend`, or it is gone or renamed | The owner took the commit back                                                  |
| A pushed tag moved                                                                                                      | It is another tag                                                               |
| Another push deleted the remote branch, or moved it back                                                                | The send would undo that                                                        |
| The push deletes a ref, or a ref has a name that is not UTF-8                                                           | A push by sha cannot name it                                                    |
| The remote has more than one push URL                                                                                   | Git runs the hook for one URL at a time, and a push by name goes to all of them |
| The `git push` has an option that the shas do not repeat, such as `--dry-run`, `--force`, `--atomic` or `--push-option` | The hook would do what you did not ask                                          |
| The arguments of the `git push` are longer than 4096 characters                                                         | `ps` can cut a long line, and `--dry-run` could be in the part that is missing  |
| No `git push` runs the hook, such as when you start the hook file by hand, or the hook runs on Windows                  | The hook cannot see the options                                                 |
| Another pre-push hook refuses the push                                                                                  | See below                                                                       |

```text
✖ refs/heads/main moved while the hook ran: the steps judged what was there before; push again
```

When only the remote branch moved, git makes its own send in these cases, and refuses it. Only when another pre-push hook refuses does the hook itself stop the push.

Git does not give the options of the push to a hook, so the hook reads them from the process table with `ps`, and it sends only when it knows each one.

The send only adds commits. It names what this checkout last saw on the remote (`--force-with-lease`), so git refuses it when another clone moved the branch meanwhile, and the push stops with git's reason.

The git config can name more pre-push hooks (`hook.<name>.event`). Git runs each hook, also after one that refused, and does not tell the others. So before the hook sends, it runs all hooks again on the same lines with `git hook run`, and it stops the push when one refuses. In that run, `prePush` accepts these lines at once, because its steps judged them, and a command after it in the same hook file runs too. The hooks run a second time only when a ref moved. A hook that refuses the first time and accepts the next time does not hold the commit back. This is tested with git 2.54. When an older git refuses the command, the push stops as above.

## Merge the remote branch before a push

`MergeUpstream` brings the branch that HEAD is on up to its branch on the remote of the push, so no human and no agent runs `git pull`. Put it first:

```ts
import {
  Build,
  MergeUpstream,
  NewestRelease,
  prePush,
} from '@zukhruf/git-hooks';

await prePush([
  new MergeUpstream(),
  new NewestRelease({ scopes: ['@zukhruf'] }),
  new Build({ targets: ['lint', 'typecheck', 'build', 'api-report'] }),
]);
```

The step fetches the branch of the same name from the remote of the push, such as `git fetch origin +refs/heads/main:refs/remotes/origin/main`. It does not read the lines that git gives the hook: when the repo already has the commit of the remote branch, and the branch lacks it, git gives the hook no line for the branch (`pre_push_hook_feed_stdin` in git's `transport.c` leaves out a rejected ref). When the branch has each commit of the remote branch, the step passes:

```text
pull      up to date with origin/main
```

Else the step merges the remote branch as `git pull --no-rebase` does, without the index or the working tree: `git merge-tree --write-tree` writes the merged tree, and `git commit-tree` a commit with the commit of the branch and the remote branch as its parents, and git pull's message, such as `Merge branch 'main' of https://github.com/owner/repo`, with the fetch URL of the remote (`git remote get-url`) without its user, as git pull names it. When the branch is an ancestor of the remote branch, it moves to the remote branch, as git pull fast-forwards. The step takes the lock of the index as git does (`index.lock`), gives the index entry of each file that the merge changed the new content when it is still the old one, and moves the branch only when it still names the old commit; then it puts the index in place, so the branch and the index move together. The working-tree copy of each file that the merge changed gets the new content when it is still the old copy, and each project whose lockfile changed installs it, with `npx --yes npm@latest`, never the `npm` on PATH: npm 11 does not apply the patches of `patchedDependencies` ([ADR 0009](./docs/adr/0009-the-lockfile-step-runs-npm-ci-with-npm-latest.md)). The install is `npm ci --dry-run`, which checks that the lockfile holds each `package.json`, then `npm install --no-save --include=dev`, not `npm ci`: `npm ci` deletes `node_modules` before it fetches a tarball, and the hook loads its steps from there, while `npm install` puts `node_modules` back as it was when the install fails. The message then names the folder, npm's output, and the command to run when the cause is fixed:

```text
pull      merged 1 commit from origin/main as a1b2c3d; push again
          npm could not install package-lock.json, so node_modules keeps the packages it held before; when the cause below is fixed, run `npx --yes npm@latest ci --include=dev` in .:
          npm error code E404
```

Each working-tree copy is read before the branch moves, in one `git hash-object --stdin-paths`, a link from its target; no path goes into the arguments of a program, so a merge of any number of files fits. The folder of a submodule stays as it is: the index gets the new commit of its gitlink, as git pull without `--recurse-submodules` does. Then the push stops:

```text
pull      merged 3 commits from origin/main as a1b2c3d; push again
✖ push stopped by the pre-push hook
```

The merge commit gets no commit-msg hook: `git commit-tree` runs none.

When another git command holds the lock of the index for longer than a second, as `git commit -- <paths>` does for the time of its pre-commit hooks, the step writes nothing and stops the push, which then only needs to run again:

```text
pull      the index is busy (another git command holds index.lock); nothing was merged; push again
```

A forced push of the branch (`git push --force`, after an amend or a rewind of a pushed commit) skips the step: git gives the hook the line of a non-fast-forward ref only when the push is forced, so it is the owner's own rewrite.

The step stops the push, and writes nothing, when the merge needs a human:

- When the merge conflicts. HEAD, the index and the working tree stay, and no merge is in progress:

  ```text
  pull      origin/main has 2 commits that main lacks, and the merge conflicts in these files, so nothing is written; run git pull --no-rebase, resolve them, commit, and push again:
              src/index.ts
  ```

- When a file that the merge changes has changes that are not committed, in the index or in the working tree. Another session is changing it:

  ```text
  pull      origin/main has commits that main lacks, but the merge changes these files, which have changes that are not committed; commit or drop them, then push again:
              src/index.ts
  ```

- When the remote history was rewritten, so a merge or the push would bring the old history back to the remote: the remote branch shares no commit with the branch; or the remote-tracking ref named a commit before (its reflog, which `git fetch` and `git push` write, or its value before the step's fetch) that the branch holds and the remote branch no longer does, as after a squash or a rewrite of the author; or, for a rewrite that keeps each patch and that the reflog never saw, a commit of the branch has a twin on the remote branch with the same patch, author date, committer date and message. Two checkouts that make the same change by themselves give two author dates, and two cherry-picks of one commit give two committer dates, so they merge. The reflog rule sees only what the reflog holds: with `core.logAllRefUpdates=false` or an expired reflog, a squash that a plain `git fetch` brought in before the push merges; and when the fetch URL is a mirror that lags the push URL, a commit that this checkout pushed reads as dropped:

  ```text
  pull      origin/main shares no history with main: the remote history was rewritten. Merging would bring the old history back; move this checkout onto origin/main instead (re-sync).
  pull      main holds 863 commits that origin/main dropped or rewrote: the remote history was rewritten. Merging would bring the old history back; move this checkout onto origin/main instead (re-sync).
  ```

Else the step never stops a push for a reason outside the push. It skips and writes nothing, and the push goes on, except when the branch moved:

- When git cannot fetch: no network, no access, or no such branch on the remote, as for the first push of a branch:

  ```text
  pull      skipped: git fetch of origin/main failed; the push goes on: fatal: couldn't find remote ref refs/heads/main
  ```

- When another session commits on the branch while the step runs. The branch keeps that commit, and [the hook sends the commit that the steps judged](#a-ref-that-moves-while-the-hook-runs).
- When HEAD is on no branch.
- When the push names refs and none of them is HEAD's branch, or sends HEAD's branch only to a remote ref of another name, such as `git push origin main:release`. `git push origin HEAD`, `HEAD:main` and `@` send HEAD's branch.
- When the push names a URL instead of a remote: there is no remote-tracking ref to fetch into.

This step writes to the repo through `Push`, as an exception to the rule that a step never writes the working tree ([ADR 0008](./docs/adr/0008-a-pre-push-step-merges-the-upstream-branch.md)).

## Bring the repo to the newest release of a scope

`NewestRelease` keeps a repo on the newest release of the packages of the npm scopes that it names. When the push sends a commit whose lockfiles install an older version, or sends nothing while HEAD's branch is level with its remote branch and installs an older version, the step moves the pins and the lockfiles, commits that as a commit of its own on the branch, and stops the push one time. The next push sends the new commit. Put it before `Build`, after `MergeUpstream` when the hook has it:

```ts
import { Build, NewestRelease, prePush } from '@zukhruf/git-hooks';

await prePush([
  new NewestRelease({ scopes: ['@zukhruf'] }),
  new Build({ targets: ['lint', 'typecheck', 'build'] }),
]);
```

`Build` proves only the targets that it names, and `['build']` when it names none. Name `lint` and `typecheck` too, or a release that breaks them reaches the remote with the bump (#8498).

Name in one step the scopes whose packages depend on each other, such as `@eltjs`, whose packages ask for `@zukhruf` with `^` ranges. The step moves them in one move: one lockfile update and one install for each lockfile, one commit, and one stop of the push. A step for each scope moves one scope at a time, and the move of the first can break on the old release of the second: on 2026-12-18 agent-plugin's move to `@zukhruf` 0.8.661 failed the Codegen build of its pre-commit hook, because its `@eltjs/elt-sqlite` 0.13.43 imports `@zukhruf/checkpoint/sqlite`, which `@zukhruf/checkpoint` 0.8.661 no longer exports, and the `@eltjs` step after it never ran (#9300):

```ts
await prePush([
  new NewestRelease({ scopes: ['@zukhruf', '@eltjs'] }),
  new Build({ targets: ['lint', 'typecheck', 'build', 'api-report'] }),
]);
```

The type of `scopes` holds at least one scope. The messages and the subject of the commit name each scope that moved, in the order of `scopes`, with its versions: `chore(deps): @zukhruf packages move to 0.8.661 and @eltjs packages move to 0.24.20`.

The step acts only on the ref update that sends the branch that HEAD is on, at the commit of HEAD. `git push origin HEAD`, `HEAD:main` and `@` send HEAD's branch too, and so does a push of it to a remote ref of another name, such as `git push origin main:release`. A push with nothing new to send, such as `git push` right after a release, gets no ref update at all: git gives the hook no line for a ref that the remote has at the local commit. Then the step acts on HEAD's branch when the branch is level with its remote-tracking ref of the remote of the push (`origin/main`, the ref that `MergeUpstream` fetches), so a repo takes a release also when it has no new commit to push. The hook cannot tell which refs such a push named, so any push that git has nothing to send for acts the same way: `git push origin v1` of a tag that the remote has, `git push --tags`, `git push origin other` of a branch that is level or that git refuses, and `git push --dry-run`, which gives the hook the same arguments, environment and input as `git push`. Each makes the bump commit on HEAD's branch and stops once, the commit that the next push of the branch would make anyway. It reads the root `package-lock.json` of that commit, and the lockfile of each project with a lockfile of its own (see [Where a step runs its tools](#where-a-step-runs-its-tools)). For each package of the scopes that a lockfile installs from the registry, it reads the `latest` dist-tag, the versions and their `time` with `npm view` in the snapshot of the commit, so the `.npmrc` of the repo names the registry. An alias such as `npm:@zukhruf/async@0.8.300` is a pin by hand, and a copy that another package bundles is part of that package, so the step moves neither and does not count them. When each lockfile installs these versions, the step passes:

```text
bump      @zukhruf packages are at 0.8.314
```

Else the step moves each exact, `^` or `~` pin of each scope that is behind in `dependencies`, `devDependencies` and `optionalDependencies` to the newest version, in its own style: `0.8.300` becomes `0.8.314`, and `^0.8.300` becomes `^0.8.314`. A peer range, and a spec that is not a version, such as `file:`, stay. It does this in each `package.json` of a project that is behind, and of its workspaces. Then it runs `npm install --package-lock-only --ignore-scripts` in each such project, and `npm update` with the packages of the scopes that its lockfile installs, so a package of a scope that a third party brings in moves too, to the newest version that its range allows. A range that excludes the newest version keeps its version; when no pin and no lockfile moves, the step skips. All of this happens in a private snapshot, never in the working tree. There the step also installs each moved lockfile with `npm ci`, so a lockfile that npm cannot install never reaches the branch. The step commits the changed files on top of the commit of HEAD, with the subject `chore(deps): @zukhruf packages move to 0.8.314`, and moves the branch to that commit only when the branch still names the old one. The index and the working-tree copy of each changed file get the new content, and each project whose lockfile changed installs it as for `MergeUpstream`, so the commands of the repo load the new versions; an install that still fails keeps `node_modules` and names the command to run. Then the push stops:

```text
bump      @zukhruf packages moved to 0.8.314 in 2 lockfiles as a1b2c3d; push again
✖ push stopped by the pre-push hook
```

The commit gets no commit-msg hook: `git commit-tree` runs none.

A new release can raise the minimum of a peer that the repo pins below it: `@zukhruf/eslint` 0.8.401 asks for `eslint` `^10.16.0`, and a repo that pins `eslint` `10.15.0` gets `ERESOLVE` from npm. So before npm runs, the step reads the `peerDependencies` of each new release with `npm view`, in the snapshot. Each pin of such a peer, in the same `package.json` files and sections, whose version the peer range excludes moves in its own style to the newest version in the range (`npm view eslint@"^10.16.0" version`), not to npm's latest: the release asks for no other major. The pin goes into the same commit, and the message names it. A peer that the repo does not pin stays npm's to install. When npm has no version in the range, the step skips, names each pin to move by hand, and the push goes on:

```text
bump      @zukhruf packages moved to 0.8.401 in 1 lockfile as a1b2c3d; push again
          moved eslint in package.json from 10.15.0 to 10.16.2: @zukhruf/eslint@0.8.401 asks for ^10.16.0
```

When the move takes `@zukhruf/nx` from one version to another in a project with an `nx.json`, the same commit also holds what the Nx migrations of `@zukhruf/nx` wrote, those of each version above the old one up to the new one. A repo then gets every migration, never only the new version: Nx runs only the migrations above the installed version, so a bump without them would lose them for good. The step runs Nx's own two phases in the private snapshot. `nx migrate @zukhruf/nx@0.8.348 --from=@zukhruf/nx@0.8.346 --agentic=false` reads the migrations of the new version from the registry, with the repo's own nx, and installs nothing; it writes the pins that the range moves in its `packageJsonUpdates` into package.json, and `npm install --package-lock-only` brings the lockfile to them. When the range holds a migration, the snapshot links the packages of the moved lockfile, an install in the state folder the first time, and `nx migrate --run-migrations=migrations.json --skip-install --create-commits=false --agentic=false` applies them. New, changed and deleted files all go into the commit, and the message names the range:

```text
bump      @zukhruf packages moved to 0.8.348 in 1 lockfile as a1b2c3d; push again
          ran the @zukhruf/nx migrations after 0.8.346 up to 0.8.348 in .
```

A migration that keeps a file of yours returns next steps: what it leaves for a person to do. The push prints the next steps of each folder below its line, in the order of the migrations:

```text
bump      @zukhruf packages moved to 0.8.846 in 2 lockfiles as a1b2c3d; push again
          ran the @zukhruf/nx migrations after 0.8.843 up to 0.8.846 in .
            - add-local-telemetry: …
          ran the @zukhruf/nx migrations after 0.8.843 up to 0.8.846 in tools/scripts
            - run-production-from-compose: …
```

The body of the commit holds them too, so `git log` gives them to every clone. A commit whose migrations return no next step has no body:

```text
chore(deps): @zukhruf packages move to 0.8.846

Next steps of the Nx migrations, by folder:
  .
    - add-local-telemetry: …
  tools/scripts
    - run-production-from-compose: …
```

Nx gives no name of a migration with a next step, so a step has one only when its own text does, as those of `@zukhruf/nx` do. The body has `BREAKING CHANGE` without its colon, because nx release reads `BREAKING CHANGE:` anywhere in a body as a major release.

A file that a migration writes must have no changes that are not committed, as for the files of the move. When a migration throws, the push stops with the output of nx, and nothing is committed: nothing goes out until a release fixes the migration. Any other failure of `nx migrate` stops the push too, except a package of the scopes that is still reaching npm, which skips the step (below).

```text
bump      nx migrate of @zukhruf/nx failed in .:
          …
```

Then the repo's own pre-commit hook runs on the move, in the private snapshot, as `git commit` would run it on that change: the move is staged there, and git runs the hook of the folder that the repo's `core.hooksPath` names (`.husky`, as the commit of the move holds it), or `.git/hooks` without one. So the commit of the move also holds what the steps of the hook staged, such as what `Sync` and `Codegen` generate from the moved packages, and passes the checks of the hook as any commit does. A file that the hook writes must have no changes that are not committed, as for the files of the move. When the hook fails, the push stops with its output, and nothing is committed:

```text
bump      the pre-commit hook of the repo failed on the move of @zukhruf to 0.8.348:
          …
```

Apart from a migration or a pre-commit hook that fails, the step never stops a push for a reason outside the push. It skips and writes nothing, and the push goes on, except when the branch moved:

- When a file that the move writes has changes that are not committed, in the index or in the working tree. Another session is changing it:

  ```text
  bump      skipped: @zukhruf packages are behind 0.8.314, but these files have changes that are not committed:
              tools/scripts/package.json
  ```

- When npm cannot answer. When the registry does not answer, npm answers from its cache, as it does for an install:

  ```text
  bump      skipped: npm view @zukhruf/async dist-tags.latest failed: npm error code ECONNREFUSED; the push goes on
  ```

- When npm serves a release only in part (#8668, #9951). The packages of one release reach npm one after another, most within 5 minutes. A package of a scope has not got the release yet when its `latest` is behind the newest `latest` of the scope, among the packages that the lockfiles install. This holds for an hour after npm got the first release that the package lacks. After that, the package is not part of the release, as when its scope releases it no more or its publish failed, and the step commits the move of the others. So a lockfile can then have two versions of a scope:

  ```text
  bump      skipped: @zukhruf 0.8.737 is still reaching npm: npm's latest of @zukhruf/async is 0.8.736, not yet 0.8.737; the next push takes it
  ```

- When npm took a part of another release while it wrote a lockfile: a version that npm did not serve before the move, or, in the first hour of a release, a version older than the `latest` that no range holds. An older version that the range of a third party holds stays, and so does a prerelease that it asks for:

  ```text
  bump      skipped: @zukhruf 0.8.736 is still reaching npm: package-lock.json gets @zukhruf/sqlite-open 0.8.737, which npm did not serve before the move; the next push takes it
  bump      skipped: @zukhruf 0.8.736 is still reaching npm: package-lock.json gets @zukhruf/sqlite-open 0.8.735, but npm's latest was 0.8.736; the next push takes it
  ```

- When the release has an optional dependency of the scopes that npm does not serve yet. npm drops it from the lockfile, and `npm ci` in the private snapshot stops with `EUSAGE`:

  ```text
  bump      skipped: @zukhruf 0.8.736 is still reaching npm: npm error Missing: @zukhruf/sqlite-open@ from lock file; the next push takes it
  ```

- When the registry serves the new version of a package before a package that it depends on, minutes after a release. npm stops with `ETARGET` or `ENOVERSIONS`:

  ```text
  bump      skipped: @zukhruf 0.8.314 is still reaching npm; the next push takes it
  ```

- When npm's CDN answers 404 for a tarball of a version that the packument already lists, for some seconds after a release (#8090). The install in the private snapshot stops with `E404`, before anything is committed:

  ```text
  bump      skipped: @zukhruf 0.8.493 is still reaching npm: npm error 404 Not Found - GET https://registry.npmjs.org/@zukhruf/sqlite-open/-/sqlite-open-0.8.493.tgz - Not found; the next push takes it
  ```

- When `nx migrate` asks for a package of the scopes that npm does not serve yet, a version or a tarball (#9164). The packages of one release do not reach npm at the same moment, and Nx fetches each package of the `packageGroup` of `@zukhruf/nx` that the repo installs. For a package outside the scopes, the push stops with the output of nx:

  ```text
  bump      skipped: @zukhruf 0.8.739 is still reaching npm: npm error notarget No matching version found for @zukhruf/git-hooks@0.8.739; the next push takes it
  ```

- When a new release asks for a peer at a range that npm has no version for, so the pin the repo holds cannot move (#7710). The message names each pin to move by hand:

  ```text
  bump      skipped: @zukhruf packages are behind 0.8.487, but npm has no version for these peer pins, so nothing is committed; move them by hand:
              package.json: eslint 10.15.0: @zukhruf/eslint@0.8.487 asks for ^11.0.0
  ```

- When another session commits on the branch while the step runs. The branch keeps that commit, and [the hook sends the commit that the steps judged](#a-ref-that-moves-while-the-hook-runs), without the move; the next push makes it:

  ```text
  bump      skipped: main moved while the step ran, so nothing is committed: fatal: …
  ```

- When another git command holds the lock of the index, as `git commit -- <paths>` does for the time of its pre-commit hooks:

  ```text
  bump      skipped: @zukhruf packages are behind 0.8.314, but another git command holds index.lock, so nothing is committed
  ```

- When the push sends refs and none of them is the branch that HEAD is on, at HEAD, such as a new tag or another branch with new commits, or when HEAD is on no branch. A push of refs that the remote already has sends nothing, so it acts as `git push` does when HEAD's branch is level (see above).
- When the push sends no commit and HEAD's branch is not level with its remote-tracking ref. The message says which side has commits that the other lacks:

  ```text
  bump      skipped: the push sends no commit, and main is 1 commit ahead of origin/main
  bump      skipped: the push sends no commit, and main is 2 commits behind origin/main
  bump      skipped: the push sends no commit, and main is 1 commit ahead of and 1 commit behind origin/main
  ```

- When the push sends no commit and names a URL, not a remote, or the repo has no remote-tracking ref of HEAD's branch, as before its first push.
- When npm drops a link to another checkout from a lockfile. The private snapshot gets a copy of the `package.json` of each folder one level above the repo that a lockfile links, such as context-compiler's workspaces `../elt/packages/*`, at the same path, so npm keeps each such link and the bump goes on. The copies are files of the snapshot: the other checkout gets no write, and its pins stay. A folder that this machine lacks, or a folder further up, gets no copy, and npm drops its link (#7579):

  ```text
  bump      skipped: @zukhruf packages are behind 0.8.390, but npm dropped these links to another checkout, so nothing is committed:
              package-lock.json: @eltjs/chunking → ../elt/packages/chunking
  ```

Any other failure of `npm install` or `npm update` stops the push, with the output of npm. This step writes to the repo and runs npm with the tool environment through `Push`, as an exception to the rule that a step never writes the working tree ([ADR 0007](./docs/adr/0007-a-pre-push-step-brings-the-repo-to-the-newest-release-of-a-scope.md)).

## Build the pushed commits

`Build` builds each pushed commit with the production configuration of nx and with `NODE_ENV=production`. It does not build the working tree. Another session can edit the working tree while you push. An edit that is not committed is not in the push, so it cannot stop a good push, and it cannot hide a broken one.

```ts
import { Build, prePush } from '@zukhruf/git-hooks';

await prePush([
  new Build({
    targets: ['lint', 'build'],
    parallel: 1,
  }),
]);
```

- `targets` are the nx targets to run on all projects. The default is `['build']`.
- `parallel` is the number of tasks that nx runs at the same time. Without it, nx uses its own default.
- `env` holds more environment variables for nx. nx gets `NODE_ENV=production` also when `env` does not name it. A `NODE_ENV` in `env` replaces `production`.

Build runs `nx run-many` with `--configuration=production`, with `NX_DAEMON=false` and with `NODE_ENV=production`. `NODE_ENV` and `env` go to nx only, never to `npm ci`: with `NODE_ENV=production`, npm does not install the devDependencies. Build builds each pushed commit one time, also when the push sends it to more than one ref. Build gives one line for each pushed commit: built, skipped or failed. Each line names the commit:

```text
build     a1b2c3d: built 19 projects, 17 of 20 tasks from cache
          d4e5f6a: built 19 projects, 20 of 20 tasks from cache
          skipped: the remote already has 0b1c2d3
```

When a task fails, the push stops. The hook names the failed tasks and shows up to 20 lines of the output of each failed task: the lines that explain the fail. node:test prints its failing tests last, after the line `✖ failing tests:`, so for a test task the hook shows the lines from that line on, with the name and the assertion of each failing test, and leaves out the passing tests before them. For any other task it shows the last 20 lines, where a tool prints its error. When the output has more lines, the last line gives their number and the file in the nx cache of the state folder that holds the full output:

```text
build     a1b2c3d: 1 of 20 tasks failed: elements:build
            packages/elements/src/lib/define.ts(34,14): error TS2322: Type 'string' is not assignable to type 'number'.
            Warning: command "tsc --build tsconfig.lib.json" exited with non-zero status code
✖ push stopped by the pre-push hook
```

```text
build     a1b2c3d: 1 of 20 tasks failed: shell-guard:test
            ✖ failing tests:
            test at src/guard.test.ts:41:1
            ✖ denies a cp or mv of a tracked file (12.5ms)
              AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
              'allowed' !== 'denied'
                at TestContext.<anonymous> (file:///…/src/guard.test.ts:52:10)
            … 195 more lines in /…/.git/git-hooks/nx/terminalOutputs/8960000846536635767
✖ push stopped by the pre-push hook
```

A push that only deletes refs has no commit to build:

```text
build     skipped: the push only deletes refs
```

Nor has a push whose refs the remote already has at their local commits, such as `git push` of a branch with no new commit: git gives the hook no line for such a ref.

```text
build     skipped: the push sends no commit
```

Build builds a pushed commit only when the push sends at least one commit that the remote does not have. A push of a commit that the remote has already, for example to a new branch, has nothing new to build:

```text
build     skipped: the remote already has a1b2c3d
```

Build works with npm workspaces. A pushed commit without `package-lock.json` stops the push at once. This is a setup error, so the first push shows it:

```text
build     a1b2c3d has no package-lock.json; Build works with npm workspaces
✖ push stopped by the pre-push hook
```

In one repo, one pre-push build runs at a time. A second push waits for the first build to end, and does not fail:

```text
build     waiting for another pre-push build in this repo
```

## Where a step runs its tools

A step runs its tools in a snapshot: a clone of the repo in a temporary folder outside the repo, with the files of one commit. The hook makes a folder whose name starts with `git-hooks-snapshot-` in `os.tmpdir()`, with `TemporaryFiles` of [@zukhruf/fs](../fs/README.md), and checks the commit out in its `tree` subfolder. Both hooks make it in the same way. The hook makes the clone with `git clone --shared --no-checkout`, and then runs `git checkout --detach <sha>` in it. For the staged commit, the hook first writes a commit of the staged tree with `git commit-tree`, with `HEAD` as its parent, and with an author, a committer and a date that do not change. Thus one tree and one parent always give the same commit. No ref holds that commit, and `git gc` prunes it. The clone shares the object store of the repo through `objects/info/alternates`, so git copies no objects. The snapshot holds what the commit holds, and nothing that is only in the working tree. A file that `.gitignore` names, such as `.env`, is not in the snapshot. Git writes the files of the commit as in each checkout: it makes the links and the executable files, and it applies `.gitattributes` and the filters of your git config. The clone and the checkout run none of your git hooks: they run with `core.hooksPath` set to a folder with no hooks, so a hook that your global or system git config names, such as `post-checkout` or `reference-transaction`, does not run in the snapshot.

nx and the other tools run in the snapshot, and git commands in them work there. The snapshot is a repo of its own, so git sees a clean checkout of the commit, with no changed and no untracked files. `nx affected --base --head` works, because git finds the base commit through the shared object store.

Each tool gets the tool environment: the environment of the hook without the variables that tie git to one repo, such as `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE`. The hook removes each variable that `git rev-parse --local-env-vars` lists. Git removes the same list when it runs a command in another repo, such as a submodule (githooks(5)). Thus a task that runs `git init` in a temporary folder of its own makes a repo in that folder, and does not change the repo of the hook. In a snapshot, the tool environment also has `NX_DAEMON=false` and the nx cache of the state folder. Only the hook's own git commands on the repo keep these variables, so they read and write the index of the commit.

A snapshot has a `node_modules` only when a step asks for packages. It then uses the packages that the repo installed when they match the `package-lock.json` of the commit. Then the setup takes about 1 s. A workspace package resolves to its folder in the snapshot, not in the working tree.

A dependency can need a folder of the repo too: a package from npm that depends on a workspace package, or on a vendored package that the repo links with `file:vendor/x`. Node looks for the dependencies of a package from its real path, so such a package would read the folder beside its install, in the working tree. Thus the snapshot gets a copy of each package that depends on a folder that the lockfile links, and of each package that depends on one of those. The other packages are links to the install. When the commit does not have the folder, for example because `.gitignore` names it, such a package does not find it, as in a clean checkout.

A copy does not find what lies in a dot folder of the installed `node_modules`, so a snapshot with copies also gets a copy of each package there: a dot folder, or a folder in it, whose `package.json` has a `name`, such as the client that Prisma generates into `.prisma/client`. Other dot folders, such as `.vite` and `.cache`, are tool state. The snapshot does not have them, and a copied package cannot read them.

The copies need the hoisted layout of npm, which is its default, or `install-strategy=nested`. With `install-strategy=linked`, a snapshot that needs a copy fails, and the text names the strategies that work.

The hook finds the packages to copy from the dependencies that the lockfile records. Three cases stay outside the rule:

- A package that loads a linked folder and does not declare it as a dependency reads it beside the install: in the working tree, or as the commit that made the install had it.
- A project with a lockfile of its own that links a folder above it, such as `file:../lib`: with matching installed packages it reads that folder in the working tree; with an install of its own it does not find it.
- With `install-links=true`, npm packs a `file:` folder into `node_modules` and does not link it. The lockfile does not change when the folder changes, so the snapshot can read the folder as an older install packed it.

When the installed packages do not match the `package-lock.json` of the commit, the hook installs that lockfile in a folder of its own, and the snapshot uses that install. This is install drift: a package that the lockfile names is missing or has a different version, or a package is installed that the lockfile does not name. An extra package is drift too, because code that imports it builds here and fails in CI. Install drift occurs when a peer changed the dependencies but did not commit the change, when a commit changes the lockfile, or when the push sends a commit with other dependencies. The hook prints a line before the install, because a full install takes some time:

```text
build     a1b2c3d: the installed packages differ from package-lock.json; installing it with npm ci (first time for this lockfile)
```

The install starts from a copy of the full tree of the commit, without `.git` and `node_modules`. Thus npm finds each file that it reads in a clean checkout: the `package.json` of the root and of each workspace, the lockfile, `.npmrc`, the patch files that `patchedDependencies` names, a `.npm-extension.mjs`, and the folders that `file:` dependencies link to. npm gets the tool environment. The install runs npm@latest through `npx --yes npm@latest`, the npm that CI installs, never the `npm` on PATH: npm 11 does not apply the patches of `patchedDependencies`, so its install would hold those packages unpatched ([ADR 0009](./docs/adr/0009-the-lockfile-step-runs-npm-ci-with-npm-latest.md)). The install runs `npm ci --ignore-scripts`, and then `npm rebuild` with the names of the dependencies that have install scripts. The lockfile marks these dependencies with `hasInstallScript`. Thus the install scripts of the dependencies run, such as those of esbuild and prisma. Only the install scripts that the `allowScripts` of the repo's `package.json` approves run, as in the repo's own `npm install`. To approve a dependency, run `npm install-scripts approve <name>`. The scripts of the repo and of its workspace packages, such as `prepare`, do not run. The name of an install is the hash of the lockfile and the `.npmrc` together, so a change of either one makes a new install. The first commit or push with a new lockfile waits for a full install. The next ones use the same install, also at the same time, and the hook does not change it. The hook keeps the two installs of each lockfile that it used last. A repo with no `node_modules` gets its install the same way.

A project with a lockfile of its own gets its packages too, so it loads in the snapshot what its own install loads, and not the root's copies. Such a project is a folder with a `package.json` and a `package-lock.json` that git tracks, which is not a workspace of the root and not in `node_modules`, such as a scripts folder whose own `install` target runs `npm ci` in it. The hook reads the `workspaces` patterns as npm does, so a folder that a `!` pattern excludes is not a workspace. The hook treats its folder as it treats the root: the snapshot uses the packages that the repo installed in that folder when they match its lockfile, and else an install of that folder's lockfile and `.npmrc`, made from a copy of that folder only. The installs of one lockfile do not count against those of another, so a commit whose root and nested lockfiles all drift keeps the install of each. The line before such an install names the lockfile:

```text
dependencies  the staged commit: the installed packages differ from tools/scripts/package-lock.json; installing it with npm ci (first time for this lockfile)
```

A workspace of the root has no install of its own, even with a lockfile of its own: npm installs it from the root lockfile.

The hook keeps the installs and the nx cache in its state folder: `git-hooks` in the common git folder of the repo (`git rev-parse --git-common-dir`). Linked worktrees use the same state folder. The nx cache of the working tree (`.nx`) is not used, and the hook does not write to it. The pre-push hook holds the file lock `build.lock` in the state folder from its first snapshot until its steps have ended and the snapshots are deleted, so one pre-push build runs at a time. A hook holds `installs.lock` only while it installs or prunes, so a commit does not wait for a pre-push build. `Build` and `AffectedTests` read the summary of their nx run, so each holds the lock of its nx cache while nx runs: `nx.lock` in the pre-push hook and `nx-pre-commit.lock` in the pre-commit hook. The hook deletes each snapshot after the last step.

On Windows, the snapshot links to folders with junctions, which need no administrator rights.

## Add a pre-push step of your own

A pre-push step is a subclass of `Step<Push>`. A step of `Step<Commit>`, such as `Format`, cannot go into `prePush`: at push time there is no staged commit.

`Push` has the `remote` (`name` and `url`) and the `updates`. Each ref update has `localRef`, `localSha`, `remoteRef`, `remoteSha` and a `kind`:

- `create`: the remote does not have the ref.
- `update`: the remote has the ref, and the push changes it.
- `delete`: the push deletes the ref from the remote.

A create or an update also has a `head` and a `base`. The `head` is the local commit. The `base` is the newest commit that the remote has:

- For an update, the `base` is the remote sha.
- For a create, the `base` is the parent of the first commit that no ref of the remote has. An update gets its `base` in the same way when the remote sha is not in the local repo, for example in a force push over commits that were never fetched.
- When the remote has the `head` already, the `base` is the `head`, and the range is empty.
- When the remote has no commit of that history, there is no `base`, and the step must check the whole history.

`push.tree(sha)` gives the tree of one commit, as `commit.tree()` gives the staged tree (see [Write a step](#write-a-step)). `push.changes(update)` gives the diff entries of a create or an update: from the tree of its `base` to the tree of its `head`, or from the empty tree when there is no `base`. `push.snapshot(sha, options?)` gives the snapshot of one commit, as `commit.snapshot` does. The first snapshot of a push takes `build.lock` of the repo, so a second push waits for it.

This step runs the tests of the projects that each pushed range affects:

```ts
import { type Push, Step } from '@zukhruf/git-hooks';

export class AffectedTest extends Step<Push> {
  readonly name = 'test';

  async run(push: Push) {
    const updates = push.updates.filter((update) => update.kind !== 'delete');
    if (updates.length === 0) return this.skip('the push sends no commit');
    for (const { base, head } of updates) {
      const snapshot = await push.snapshot(head, { packages: true });
      const nx = await snapshot.bin(
        'nx',
        base === undefined
          ? ['run-many', '-t', 'test']
          : ['affected', '-t', 'test', `--base=${base}`, `--head=${head}`],
      );
      if (nx.status !== 0)
        return this.fail(`${nx.stdout}${nx.stderr}`.trimEnd());
    }
    return this.pass();
  }
}
```

Use the `base` and the `head` of each update, not `--base=origin/main --head=HEAD`. That pair checks the branch that is checked out, and a push can send other refs.

## Install the commit-msg hook

Git runs the commit-msg hook after you write the message, before git makes the commit. Write the hook in `.husky/commit-msg.ts`:

```ts
#!/usr/bin/env node
import {
  ConsumerItems,
  NoAttributionTrailer,
  NoBreakingChange,
  NoOutsideNames,
  NxReleaseScope,
  ReleaseType,
  commitMsg,
} from '@zukhruf/git-hooks';

await commitMsg([
  new NxReleaseScope(),
  new NoBreakingChange(),
  new ReleaseType(),
  new ConsumerItems(),
  new NoAttributionTrailer(),
  new NoOutsideNames(),
]);
```

Make it executable, and commit a link to it, as for the pre-commit hook:

```sh
chmod +x .husky/commit-msg.ts
ln -s commit-msg.ts .husky/commit-msg
```

When `package.json` has no `"type": "module"`, name the file `commit-msg.mts`, and link to that name. The `prepare` script in [Use it](#use-it) tells git where the hooks are.

Git gives the hook the file that holds the message, and the index of the commit in `GIT_INDEX_FILE`, as it gives pre-commit. `commitMsg` reads the message into a `CommitMessage`, without the comment lines of the editor, and gives each step a `CommitMsg`: the message and the `StagedCommit` ([ADR 0011](./docs/adr/0011-a-commit-msg-step-reads-the-message-and-the-staged-commit.md)). It runs the steps in order and prints the outcome of each step. At the first fail, the commit stops. The snapshots that the steps open are deleted after the last step.

## Keep the scope that nx release reads

`NxReleaseScope` stops a commit when nx release reads its subject with another scope than the first parenthesis. The parser of nx takes the scope up to the last `): ` of the subject. Thus `fix(fs): the lock (3da0916, #3840): reads it` gets the scope `fs): the lock (3da0916, #3840`, not `fs`. A scope that names no project gives the commit to no project. A scope piece that starts with `#` stops `nx release version` with `Invalid glob pattern`. A `!` before the first `: ` is lost too, so a breaking change ships as a patch.

```text
scope     nx release reads the scope of this subject as "fs): the lock (3da0916, #3840", not "fs":
            its parser takes the scope up to the last "): " of the subject.
          A scope that names no project gives the commit to no project, and a
          scope piece that starts with "#" stops `nx release version`.
          Write "; " after a parenthesis in the subject, as "(#3840); ", or move
          the parenthesis to the body.
✖ commit stopped by the commit-msg hook
```

The step asks the parser of the repo's own nx, so it judges the subject as `nx release` of the repo does. It needs `nx` in the repo. The subject is the first paragraph of the message, with its lines joined by spaces, as `git log --format=%s` gives it. The body is not checked. A merge commit and a release commit, such as `chore(release): publish 0.7.0`, pass.

## Ship no breaking change

`NoBreakingChange` stops a commit when nx release reads its message as a breaking change (Conventional Commits 1.0.0). nx release makes a major version of a breaking change. nx reads a `!` before the `: ` of the subject, as in `feat!: x` and `fix(fs)!: x`, and `BREAKING CHANGE:` anywhere in the body, not only in a footer. A body that says "breaking changes" in lower case passes. nx does not read `BREAKING-CHANGE:`, the synonym of the spec, so the step passes it too.

```text
breaking  nx release reads this message as a breaking change and makes a major
          version of it. This repo ships no breaking changes.
          Remove the "!" before the ": " of the subject, and "BREAKING CHANGE:"
          from the body.
✖ commit stopped by the commit-msg hook
```

The step asks the parser of the repo's own nx (`parseGitCommit`), so it judges the message as `nx release` of the repo does. It needs `nx` in the repo. The body is the message after its first paragraph, as `git log --format=%b` gives it. A merge commit passes.

## Release each change that ships

`ReleaseType` stops a commit that changes shipped files of a published package when nx release makes no version of the commit's type, such as `test`, `docs` or `chore`. nx release then skips the commit, so npm never gets the change. A file ships when nx counts it as an input of the `build` target of a project in the repo's release group ([ADR 0012](./docs/adr/0012-a-staged-path-ships-when-nx-counts-it-as-a-build-input-of-a-release-project.md)): a source file ships, its test, its README and its `src/testing` files do not.

```text
release-type this commit changes shipped files of @zukhruf/fs (src/temporary-files.ts), but its type "test" releases nothing, so npm never gets the change. Use feat, fix, perf or refactor, or commit the shipped files on their own.
✖ commit stopped by the commit-msg hook
```

The types that release are those whose `semverBump` is not `none` in the repo's resolved release config: the nx defaults (`feat` minor, `fix` patch) and each type that `release.conventionalCommits.types` adds. zukhruf adds `perf` and `refactor` as patch, so the step names `feat, fix, perf or refactor`; a repo that keeps the defaults gets `feat or fix`. A breaking change releases whatever its type. The step parses the subject with the parser of the repo's own nx (`parseGitCommit`), and runs nx in a snapshot of the staged commit with its packages, so it needs `nx` in the repo. A commit whose files no published package ships passes, and so does every commit in a repo whose release group matches no project, as it releases nothing. A subject that is no conventional header, such as that of a merge commit, is skipped.

## Name the items of the consumers of an API change

`ConsumerItems` stops a commit that changes the public API of a published package unless its message names, in a `Consumers` trailer, the agent-backlog item that the author filed in each repo that must change for it, so each of them gets the migration as work ([ADR 0013](./docs/adr/0013-a-commit-that-changes-a-public-api-names-the-items-of-its-consumers.md)). The public API of a package is its API Extractor report: `etc/<name>[.<subpath>].api.md` in the folder of its project, one for each entry point, as the `api-report` target of `@zukhruf/nx` writes it. A commit that adds, changes or deletes a report of a project in the repo's release group changes the API. A merge does so only when the report differs from that of every parent, as each merged commit carries its own trailer.

```text
consumers this commit changes the public API of @zukhruf/fs (packages/fs/etc/fs.api.md). Used by: acme, globex. Not on this machine: initech. File an item in each repo that must change for it and give the ids in a trailer: Consumers: #8123, #8124. A change that no repo reads, such as a new export, needs no item: say so in the trailer: Consumers: none
✖ commit stopped by the commit-msg hook
```

The trailer lists the ids of the items, separated by commas, such as `Consumers: #8123, #8124`. Each id must be an item of agent-backlog in another repo than the repo of the commit. An id is unique across repos, so the trailer names none. `Consumers: none` says that no repo must change, and passes.

The step looks up who uses the package: each repo of agent-backlog with the package in a `package.json` of its `HEAD`. It names them in each of its answers, also when the commit passes, and it names the repos that it could not read. The names are only on the screen of the person who commits. The step does not ask for an item in each of them, as most changes touch only some. To ask the same outside a commit, run `git --git-dir=<repo>/.git grep --quiet --fixed-strings '"@zukhruf/errors":' HEAD -- ':(glob)**/package.json'` for a repo.

A wrong entry stops the commit with a sentence that names it:

```text
consumers this commit changes the public API of @zukhruf/fs (packages/fs/etc/fs.api.md). The trailer names #9999, which agent-backlog does not have. Used by: acme, globex. Not on this machine: initech. File an item in each repo that must change for it and give the ids in a trailer: Consumers: #8123, #8124. A change that no repo reads, such as a new export, needs no item: say so in the trailer: Consumers: none
```

The other sentences are `The trailer names #8368, whose item is in this repo, not in a repo that uses the package.` and `The trailer names "acme#8124", which is not #<id>.` The step reads the items with `agent-backlog items list --item <ids> --json` in a snapshot of the staged commit, with the tool environment, so `AGENT_BACKLOG_URL` sends it to a server. When no `agent-backlog` is on the PATH, the step checks only the form of the trailer: an entry that is not `#<id>` still stops the commit, and a well-formed trailer passes with `the Consumers trailer names #8123, #8124; no agent-backlog is on the PATH, so its items are not checked`. A commit that changes no report passes without nx; one that changes a report runs nx in a snapshot of the staged commit with its packages, so it needs `nx` in the repo.

## Keep attribution trailers out

`NoAttributionTrailer` stops a commit whose message ends with a `Co-authored-by` or a `Claude-Session` trailer. Git reads trailer keys without case, so `co-authored-by:` stops the commit too. Other trailers, such as `Signed-off-by`, pass.

```text
trailer   This message ends with attribution trailers, which this repo keeps
          out of its commits:
            Co-authored-by: Claude <noreply@anthropic.com>
          Remove these lines from the message.
✖ commit stopped by the commit-msg hook
```

The step reads the trailers with git's own parser, `git interpret-trailers --parse --no-divider`. Only the last paragraph of the message holds trailers, so a `Co-authored-by:` line in the middle of the body passes. A `---` line does not end the message, as it does in a patch.

## Keep the names of outside repos out

`NoOutsideNames` stops a commit that adds the name of an outside repo, one that the repo does not depend on, to its message, to a file or to a path ([ADR 0014](./docs/adr/0014-a-commit-names-only-the-repos-that-its-repo-depends-on.md)). A package does not name its hosts, whether they are public or private.

```ts
new NoOutsideNames({ uses: ['acme-deploy'] });
```

```text
outside-names This commit names repos that this repo does not depend on:
                acme-shop  message: Seen in acme-shop.
                acme-shop  docs/reads.md:12
              Describe the lesson without the project, such as "an app with a large table". Write a backlog item as its bare #id, which is unique across repos.
              Add a repo to `uses` of NoOutsideNames only when this repo really uses it, and never a private repo in the file of a public one.
✖ commit stopped by the commit-msg hook
```

The names are those of `agent-backlog repos list --json`. A commit may name:

- the repo itself, and agent-backlog, which the step runs;
- each of its own packages, by its name without the scope: where a package and an outside repo have one name, the word means the package;
- each direct dependency of each `package.json`, staged or of HEAD: its name, its scope, and the repo behind it, the last segment of `repository` in the installed package;
- each repo of `uses`: one that this repo really uses with no dependency in a `package.json`, by its agent-backlog name.

A mention is the name as a whole token, as written or with its first letter in upper case: `acme-shop`, `Acme-shop`, `acme-shop/src`, `acme-shop#12`. `ACME-SHOP`, `my-acme-shop`, the package `@scope/acme-shop` and the module `sql/acme-shop.ts` are not mentions. When the name is an ordinary word, such as "acme", only `acme#12` and `<parent folder>/acme` are mentions, where the parent folder is that of the registered repo. A name is an ordinary word when [word-list](https://github.com/sindresorhus/word-list) has it, when it has at most three characters, or when it is an English month or weekday.

The commit may not raise the number of mentions of a name, over all its files and paths. So an edit of a line that already has the name passes, and so does a move of its file. The step does not read `package-lock.json` or binary files. In the message each mention counts, also in a trailer. Only the message of a merge is judged, as each merged commit answered for its content. When no `agent-backlog` is on the PATH, the commit passes with `no agent-backlog is on the PATH, so the names of outside repos are not checked`.

## Add a commit-msg step of your own

A commit-msg step is a subclass of `Step<CommitMsg>`. Its subject has the `message` and the staged `commit`. `CommitMessage` has the `text` of the message without comment lines, its `subject`, and its `trailers` (`{ key, value }`, in git's order, keys as written). `commit` is a `StagedCommit`: the `Commit` that a pre-commit step gets, without `generate`, because git commits the index after the commit-msg hook and nothing stages its files again. So a step can judge the message against the staged files, but cannot change them:

```ts
import { type CommitMsg, Step } from '@zukhruf/git-hooks';

export class SignedOff extends Step<CommitMsg> {
  readonly name = 'sign-off';

  async run({ message }: CommitMsg) {
    return message.trailers.some(
      ({ key }) => key.toLowerCase() === 'signed-off-by',
    )
      ? this.pass()
      : this.fail('sign off the commit: git commit -s');
  }
}
```

## API

```ts
// One check of a hook. The subject is a Commit (pre-commit),
// a Push (pre-push) or a CommitMsg (commit-msg).
abstract class Step<Subject> {
  abstract readonly name: string;
  abstract run(subject: Subject): Promise<Outcome>;
  protected pass(message?: string): Outcome;
  protected skip(message: string): Outcome;
  protected fail(message: string): Outcome; // stops the commit or the push
}

interface Outcome {
  readonly kind: 'pass' | 'skip' | 'fail';
  readonly message: string;
}

// The hooks: what .husky/<hook>.ts calls.
function preCommit(steps: readonly Step<Commit>[]): Promise<void>;
function prePush(steps: readonly Step<Push>[]): Promise<void>;
function commitMsg(steps: readonly Step<CommitMsg>[]): Promise<void>;

// Pre-commit steps.
class Format extends Step<Commit> {} // name: 'format'
class Sync extends Step<Commit> {
  constructor(options?: { stage?: readonly string[] }); // default: ['**/tsconfig*.json']
} // name: 'sync'
class Codegen extends Step<Commit> {
  constructor(options: CodegenOptions);
} // name: 'codegen'
interface CodegenOptions {
  readonly when?: readonly string[]; // nx projects; default: every commit
  readonly run: readonly string[]; // nx targets, in order
  readonly stage: readonly string[]; // globs of the generated files
}
class AffectedTests extends Step<Commit> {
  constructor(options?: AffectedTestsOptions);
} // name: 'test'
interface AffectedTestsOptions {
  readonly targets?: readonly string[]; // default: ['test']
}
class NoNumericPins extends Step<Commit> {} // name: 'pins'
class NpmrcPolicy extends Step<Commit> {} // name: 'npmrc'
class LockfileSync extends Step<Commit> {} // name: 'lockfile'
class OneRuntimeCopy extends Step<Commit> {
  constructor(options?: OneRuntimeCopyOptions);
} // name: 'runtime-copies'
interface OneRuntimeCopyOptions {
  readonly packages?: readonly string[]; // checked beside react, react-dom and zod; default: []
  readonly allowed?: Readonly<Record<string, string>>; // lockfile folder: reason
}
class NoOutsideLinks extends Step<Commit> {
  constructor(options?: NoOutsideLinksOptions);
} // name: 'outside-links'
interface NoOutsideLinksOptions {
  readonly allowed?: readonly string[]; // globs of package names, default: []
}
class InstallScriptsReviewed extends Step<Commit> {} // name: 'install-scripts'
class DockerfileInstallsFromLockfile extends Step<Commit> {} // name: 'docker'
class DependencyChecks extends Step<Commit> {} // name: 'dependencies'

// Pre-push steps.
class MergeUpstream extends Step<Push> {} // name: 'pull'
class NewestRelease extends Step<Push> {
  constructor(options: NewestReleaseOptions);
} // name: 'bump'
interface NewestReleaseOptions {
  readonly scopes: readonly [string, ...string[]]; // such as ['@zukhruf', '@eltjs']
}
class Build extends Step<Push> {
  constructor(options?: BuildOptions);
} // name: 'build'
interface BuildOptions {
  readonly targets?: readonly string[]; // default: ['build']
  readonly parallel?: number; // default: the nx default
  readonly env?: Readonly<Record<string, string>>; // for nx only, over NODE_ENV=production
}

// Commit-msg steps.
class NxReleaseScope extends Step<CommitMsg> {} // name: 'scope'
class NoBreakingChange extends Step<CommitMsg> {} // name: 'breaking'
class ReleaseType extends Step<CommitMsg> {} // name: 'release-type'
class ConsumerItems extends Step<CommitMsg> {} // name: 'consumers'
class NoAttributionTrailer extends Step<CommitMsg> {} // name: 'trailer'
class NoOutsideNames extends Step<CommitMsg> {
  constructor(options?: NoOutsideNamesOptions);
} // name: 'outside-names'
interface NoOutsideNamesOptions {
  readonly uses?: readonly string[]; // agent-backlog names of repos used with no dependency, default: []
}

// The subjects. They are exported as types: the hook builds them.
// The staged commit that a commit-msg step reads.
interface StagedCommit {
  readonly installRoot: string;
  tree(): Promise<Tree>;
  changes(): Promise<readonly DiffEntry[]>;
  ownPaths(): Promise<readonly string[]>; // differ from every parent
  isMerge(): Promise<boolean>; // git has a merge in progress
  touches(globs: readonly string[]): Promise<boolean>;
  gitCommonDirectory(): Promise<string>; // a real path, the same in each worktree
  snapshot(options?: { readonly packages?: false }): Promise<Snapshot>;
  snapshot(options: { readonly packages: true }): Promise<PackagedSnapshot>;
}

// The staged commit of a pre-commit step, which can also stage files.
interface Commit extends StagedCommit {
  generate(
    globs: readonly string[],
    work: (snapshot: PackagedSnapshot) => Promise<void>,
  ): Promise<Generated>;
}

type Generated =
  | { readonly kind: 'staged'; readonly entries: readonly DiffEntry[] }
  | {
      readonly kind: 'not-staged'; // a partial commit
      readonly entries: readonly DiffEntry[];
      readonly reason: string;
    };

interface Push {
  readonly remote: { readonly name: string; readonly url: string };
  readonly updates: readonly RefUpdate[];
  tree(sha: string): Promise<Tree>;
  changes(
    update: Extract<RefUpdate, { kind: 'create' | 'update' }>,
  ): Promise<readonly DiffEntry[]>;
  snapshot(
    sha: string,
    options?: { readonly packages?: false },
  ): Promise<Snapshot>;
  snapshot(
    sha: string,
    options: { readonly packages: true },
  ): Promise<PackagedSnapshot>;
  checkedOut(): Promise<Branch | undefined>; // undefined: a detached HEAD
  lockfileFolders(sha: string): Promise<readonly string[]>; // '.' and each project with a lockfile of its own
  commitToBranch(
    branch: Branch,
    options: {
      readonly paths: readonly string[]; // files that work writes, checked before it; each other path it writes is checked after it
      readonly work: (snapshot: PrivateSnapshot) => Promise<string>; // gives the message of the commit; then the repo's pre-commit hook runs on what it wrote; every new, changed or deleted file of both is committed
    },
  ): Promise<BranchCommit>;
  distanceFromUpstream(
    branch: Branch,
  ): Promise<{ readonly ahead: number; readonly behind: number } | undefined>; // commits from the remote-tracking ref of the same name, without a fetch; undefined: no such ref
  mergeUpstream(branch: Branch): Promise<UpstreamMerge>; // fetches and merges the branch of the same name on the remote
  installWorkingTree(folders: readonly string[]): Promise<readonly string[]>; // npm ci --dry-run, then npm install --no-save --include=dev, with npx --yes npm@latest and the tool environment; a message line for each folder that failed
}

interface Branch {
  readonly ref: string; // such as refs/heads/main
  readonly sha: string;
}

type BranchCommit =
  | { readonly kind: 'uncommitted'; readonly paths: readonly string[] } // changes in the index or the working tree
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'refused'; readonly output: string } // the repo's pre-commit hook failed: nothing written
  | { readonly kind: 'moved'; readonly reason: string } // the branch moved: nothing written
  | { readonly kind: 'busy' } // another git command holds index.lock: nothing written
  | {
      readonly kind: 'committed';
      readonly sha: string;
      readonly paths: readonly string[];
      readonly placed: readonly string[]; // the working-tree copies that got the new content
      readonly notices: readonly string[];
    };

type UpstreamMerge =
  | { readonly kind: 'fetchFailed'; readonly reason: string } // nothing written
  | { readonly kind: 'current' }
  | {
      readonly kind: 'conflict'; // nothing written
      readonly paths: readonly string[];
      readonly count: number; // the commits of the remote branch that the branch lacks
    }
  | { readonly kind: 'uncommitted'; readonly paths: readonly string[] } // changes in the index or the working tree
  | { readonly kind: 'moved'; readonly reason: string } // the branch moved: nothing written
  | { readonly kind: 'busy' } // another git command holds index.lock: nothing written
  | { readonly kind: 'unrelated' } // no merge base: the remote history was rewritten
  | { readonly kind: 'rewritten'; readonly count: number } // commits of the branch that the remote dropped or rewrote
  | ({ readonly kind: 'merged' } & UpstreamAdvance)
  | ({ readonly kind: 'fastForwarded' } & UpstreamAdvance);

// The commit that mergeUpstream put on the branch.
interface UpstreamAdvance {
  readonly sha: string;
  readonly count: number; // the commits of the remote branch that the branch lacked
  readonly paths: readonly string[];
  readonly placed: readonly string[]; // the working-tree copies that got the new content
  readonly notices: readonly string[];
}

// One line that git gives the pre-push hook on its standard input.
interface RefLine {
  readonly localRef: string;
  readonly localSha: string;
  readonly remoteRef: string;
  readonly remoteSha: string;
}

type RefUpdate =
  | (RefLine & {
      readonly kind: 'create' | 'update';
      readonly head: string;
      readonly base: string | undefined; // undefined: the remote has no commit of that history
    })
  | (RefLine & { readonly kind: 'delete' });

// The subject of a commit-msg step.
interface CommitMsg {
  readonly message: CommitMessage;
  readonly commit: StagedCommit; // the staged commit that git makes with the message
}

interface CommitMessage {
  readonly text: string; // without comment lines
  readonly subject: string; // as git log --format=%s gives it
  readonly trailers: readonly Trailer[];
}

interface Trailer {
  readonly key: string;
  readonly value: string;
}

interface Tree {
  readonly id: string;
  entries(globs?: readonly string[]): readonly TreeEntry[];
  read(path: string): Promise<string | undefined>;
}

interface TreeEntry {
  readonly path: string;
  readonly kind: 'file' | 'link' | 'submodule';
}

type DiffEntry =
  | {
      readonly change: 'added' | 'modified' | 'type-changed';
      readonly path: string;
      readonly kind: TreeEntry['kind'];
    }
  | { readonly change: 'deleted'; readonly path: string };

interface Snapshot {
  readonly folder: string;
  run(
    command: string,
    args: readonly string[],
    options?: RunOptions,
  ): Promise<ProcessResult>;
}

interface PackagedSnapshot extends Snapshot {
  readonly nxCacheDirectory: string;
  bin(
    name: string,
    args: readonly string[],
    options?: RunOptions,
  ): Promise<ProcessResult>;
}

interface RunOptions {
  readonly env?: Readonly<Record<string, string>>; // over the tool environment
  readonly project?: string; // a folder of the snapshot: the command's cwd, and where bin finds node_modules/.bin
}

interface PrivateSnapshot extends PackagedSnapshot {
  relinkPackages(): Promise<void>; // links the packages of the lockfiles as the work left them
}

interface ProcessResult {
  readonly status: number | null; // null: a signal ended the process
  readonly stdout: string;
  readonly stderr: string;
}

// What the hook builds the subjects and their snapshots from.
interface StagedCommitOptions {
  readonly root: string;
  readonly environment: NodeJS.ProcessEnv; // the hook environment
  readonly snapshots: Snapshots;
}

interface CommitOptions extends StagedCommitOptions {
  readonly notice: (message: string) => void;
  readonly generated: (tree: string) => void; // gets the staged tree after each generate that staged files
}

interface PushOptions {
  readonly root: string;
  readonly environment: NodeJS.ProcessEnv; // the hook environment
  readonly snapshots: Snapshots;
  readonly remote: { readonly name: string; readonly url: string };
  readonly updates: readonly RefUpdate[];
}

interface Snapshots extends AsyncDisposable {
  readonly toolEnvironment: NodeJS.ProcessEnv;
  open(commit: string, name: string, packages: boolean): Promise<SnapshotClone>;
  openPrivate(commit: string, name: string): Promise<PrivateSnapshotClone>;
}

interface SnapshotsOptions {
  readonly hook: HookKind;
  readonly root: string;
  readonly git: RunGit;
  readonly toolEnvironment: NodeJS.ProcessEnv;
  readonly notice: (message: string) => void;
  readonly clock: WallClock; // of @zukhruf/async
}

type HookKind = 'pre-commit' | 'commit-msg' | 'pre-push';

type RunGit = (...args: string[]) => Promise<string>; // the standard output of one git command

// The clone of the repo that a snapshot runs its tools in.
interface SnapshotClone {
  readonly folder: string;
  readonly environment: NodeJS.ProcessEnv; // the tool environment
  readonly nxCacheDirectory: string;
}

interface PrivateSnapshotClone extends SnapshotClone, AsyncDisposable {
  readonly relink: () => Promise<void>;
}

// @zukhruf/git-hooks/testing: each function runs the steps as its hook runs
// them, on the repo at root, and gives the outcome of each step that ran.
function preCommit(
  options: { root: string; environment: NodeJS.ProcessEnv },
  steps: readonly Step<Commit>[],
): Promise<readonly Outcome[]>; // a stopped commit adds a last fail
function prePush(
  options: {
    root: string;
    environment: NodeJS.ProcessEnv;
    remote: { name: string; url: string };
    input: string; // the lines that git gives the hook on its standard input
  },
  steps: readonly Step<Push>[],
): Promise<readonly Outcome[]>; // a stopped push adds a last fail
function commitMsg(
  options: { root: string; environment: NodeJS.ProcessEnv; file: string },
  steps: readonly Step<CommitMsg>[],
): Promise<readonly Outcome[]>;
```

`Commit`, `StagedCommit`, `Push`, `CommitMessage`, `Tree`, `Snapshot`, `PackagedSnapshot` and `PrivateSnapshot` are classes in `src/`, but a step gets them from the hook and never builds one, so both entries export them as types ([src/hook-types.ts](./src/hook-types.ts)). `Snapshots`, also exported as a type, is what the hook builds the subject of its steps from; no step gets it. `@zukhruf/git-hooks/testing` also exports `Step` as a type. The three `@zukhruf/git-hooks/testing` functions share their names with the hook functions, and take the root and the hook environment that a test gives ([src/testing.ts](./src/testing.ts)).

## Documentation

**Decisions**

- [ADR 0001](./docs/adr/0001-a-hook-reads-the-staged-commit-and-stages-only-what-its-steps-wrote.md): a hook reads the staged commit, and stages only the files that its steps wrote.
- [ADR 0002](./docs/adr/0002-a-pre-push-step-builds-the-pushed-commit-in-a-snapshot.md): a pre-push step builds the pushed commit in a snapshot, not the working tree.
- [ADR 0003](./docs/adr/0003-a-commit-msg-step-asks-the-parser-of-the-repos-own-nx.md): a commit-msg step asks the parser of the repo's own nx.
- [ADR 0004](./docs/adr/0004-a-step-reads-a-tree-and-runs-its-tools-in-a-snapshot.md): a step reads a tree, and runs its tools in a snapshot without the git variables of the repo (superseded in part by ADR 0002).
- [ADR 0005](./docs/adr/0005-install-rules-are-read-from-the-staged-lockfile.md): two install rules of the monorepo standard are read from the staged lockfile.
- [ADR 0007](./docs/adr/0007-a-pre-push-step-brings-the-repo-to-the-newest-release-of-a-scope.md): a pre-push step brings the repo to the newest release of a scope.
- [ADR 0008](./docs/adr/0008-a-pre-push-step-merges-the-upstream-branch.md): a pre-push step merges the remote branch into the branch that HEAD is on.
- [ADR 0009](./docs/adr/0009-the-lockfile-step-runs-npm-ci-with-npm-latest.md): the lockfile step runs `npm ci --dry-run` with npm@latest, not with the npm on PATH, and so do the install of a snapshot with packages and the working-tree install of `MergeUpstream` and `NewestRelease`.
- [ADR 0010](./docs/adr/0010-an-opt-in-pre-commit-step-runs-the-tests-of-the-affected-projects.md): an opt-in pre-commit step runs the tests of the projects that the staged changes affect, in the snapshot of the staged commit.
- [ADR 0011](./docs/adr/0011-a-commit-msg-step-reads-the-message-and-the-staged-commit.md): a commit-msg step reads the message and the staged commit.
- [ADR 0012](./docs/adr/0012-a-staged-path-ships-when-nx-counts-it-as-a-build-input-of-a-release-project.md): a staged path ships when nx counts it as a build input of a release project.
- [ADR 0013](./docs/adr/0013-a-commit-that-changes-a-public-api-names-the-items-of-its-consumers.md): a commit that changes the public API of a published package names, in a trailer, the agent-backlog items of its consumers.
- [ADR 0014](./docs/adr/0014-a-commit-names-only-the-repos-that-its-repo-depends-on.md): a commit names only the repos that its repo depends on.

**Copied code**: [Code copied in this package](./docs/copied-code.md) records each copy of code in this package, as the Rule of Three asks. [Code copied from @zukhruf/nx](./docs/copied-from-nx.md) records the pin rule that `NewestRelease` copies.
