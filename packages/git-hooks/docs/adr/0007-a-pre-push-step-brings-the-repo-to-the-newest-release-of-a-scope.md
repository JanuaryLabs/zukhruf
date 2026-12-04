# A pre-push step brings the repo to the newest release of a scope

Status: Accepted 2026-12-02 (backlog #6992).

Decision-makers: the owner, 2026-12-02: "agent simply trigger the release … not care about waiting … a pre push would update all packages to their latest versions"; the owner chose a pre-push step with a commit of its own over a pre-commit step and a scheduled job.

A push to the main branch of zukhruf releases each public package at one version (nx release, `fixed`). The consumers of `@zukhruf` packages then stay on the old version until a session moves each pin and each lockfile by hand. agent-plugin has six lockfiles: the root and five projects with a lockfile of their own. The owner wants the agent that releases zukhruf to push and move on, and the next push of a consumer to bring it to the release.

Git fixes the commits that a push sends before it runs the pre-push hook (githooks(5): the hook gets the local sha of each ref on its standard input). A pre-push step cannot add a commit to the push that runs it. It can only commit, and stop the push, so that the next push sends the new commit.

ADR 0001 and ADR 0002 say that a step never writes the working tree, other than a generated file that is still the old staged copy. ADR 0004 says that a step never gets an environment. This step is an exception to both, under the conditions below.

## Decision

`NewestRelease` is a pre-push step. `new NewestRelease({ scope: '@zukhruf' })` acts only on the ref update that sends the branch that HEAD is on, at the commit of HEAD. Else it skips.

1. It reads the lockfiles of that commit in its snapshot: the root `package-lock.json`, and the lockfile of each project with a lockfile of its own, by the rule of the snapshot with packages (`nestedProjects` in `src/snapshot/snapshots.ts`, #7013). It takes each package of the scope that a lockfile installs from the registry.
2. It asks npm for the version of the `latest` dist-tag of each package (`npm view <name> dist-tags.latest`), all at once, in the snapshot, so the `.npmrc` of the repo names the registry. npm gets the tool environment. When npm fails, the step skips, and the push goes on. When each lockfile installs these versions, the step passes.
3. **The guard.** Each file that the move writes must equal the commit in the index and in the working tree: the lockfile of each project that is behind, and each `package.json` there, or in its workspaces, whose pin moves. Else the step skips and names the files. Many sessions edit one working tree, and a file with changes that are not committed belongs to another session.
4. **No lockfile with a link to another checkout.** When a lockfile that is behind links a package to a folder outside the repo (`Lockfile.outsideLinks()`, as `NoOutsideLinks` reads it), the step skips and names it. npm rewrites the lockfile in a snapshot outside the repo, where such a link does not resolve: on 2026-12-03 two bump commits in context-compiler (f0c2b80, 3c1f661) each dropped its 29 `@eltjs` links to elt, the links that its `NoOutsideLinks` allows (#2873). That repo bumps by hand until the links go. `outsideLinks()` reads each `resolved` from the folder of its lockfile, because npm writes it relative to that folder: before #7164 (2026-12-04) it read every `..` as outside, so agent-plugin's projects that link `coding/bundle` (`../../../bundle` from `coding/skills/automations/scripts`) skipped every bump, though the snapshot holds that folder.
5. **A private snapshot.** The step moves each exact, `^` or `~` pin of the scope in `dependencies`, `devDependencies` and `optionalDependencies` to the newest version, in its own style. A peer range and a spec that is not a version, such as `file:`, stay. Then it runs `npm install --package-lock-only --ignore-scripts` in each project, which takes the moved pins, and `npm update <the scope's packages that the lockfile installs> --package-lock-only --ignore-scripts`, which moves each package of the scope that comes in through another package, such as a third party, to the newest version that its range allows. A range that excludes the newest version, such as a third party's `^0.8.280` after a `0.9.0` release, keeps its version, and when no pin and no lockfile moves, the step skips. All of this happens in a private snapshot (`Snapshots.openPrivate`, as `generate` does), never in the shared snapshot that `Build` reads next. Minutes after a release, the registry can serve the new version of one package before a package that it depends on: on 2026-12-02 agent-plugin got `ETARGET` for `@zukhruf/async@^0.8.314` while it installed 0.8.314. When npm stops with `ETARGET` or `ENOVERSIONS`, the step skips with `<scope> <version> is still reaching npm; the next push takes it`, and writes nothing. Any other failure of npm stops the push with the output of npm.
6. **A commit of its own, by compare and swap.** The hook writes the changed files as objects, builds a tree from the tree of the commit with a private index, and makes a commit with `git commit-tree`, with the commit of the branch as its parent and the subject `chore(deps): <scope> packages move to <version>`. `git update-ref <branch> <new> <old>` moves the branch only when it still names the old commit. When another session committed while the step ran, the update fails, the step skips, and nothing else is written.
7. The index and the working-tree copy of each changed file get the new content, each only when it is still the old copy, as `generate` writes a generated file. Then `npm ci --include=dev` runs in each project whose lockfile changed, with the tool environment, so the commands of the repo load the new versions.
8. The step fails one time: `<scope> packages moved to <version> in <n> lockfiles as <sha7>; push again`. The next push finds nothing behind, and the step passes.
9. **The Nx migrations of @zukhruf/nx go into the bump commit** (the owner, 2026-12-04, #7210; it supersedes decision 1 of [@zukhruf/nx ADR 0017](../../../nx/docs/adr/0017-nx-migrations-bring-a-change-of-generated-output-to-the-repos-that-ran-the-generator-before.md)). A repo that installs a release without a migration never gets it later, because Nx runs only the migrations above the installed version (ADR 0017 decision 3), so a bump without them would lose them for good. In each folder with an `nx.json` whose lockfile moves the root `@zukhruf/nx` from A to B, after the lockfiles moved, the step runs Nx's two phases in the private snapshot. `nx migrate @zukhruf/nx@B --from=@zukhruf/nx@A --agentic=false` reads B's `migrations.json` from the registry with the repo's own nx, installs nothing, and writes a `migrations.json` only when (A, B] holds a migration. Only then does the snapshot link the packages of the moved lockfiles (`PrivateSnapshot.relinkPackages`: the repo's install when it matches, else an install of the moved lockfile in the state folder), so `nx migrate --run-migrations=migrations.json --skip-install --create-commits=false --agentic=false` loads B's migrations. The step deletes `migrations.json` and runs `npm install --package-lock-only` again, for a migration that changed a package.json. `commitToBranch` commits each path that the work wrote in the snapshot, found with `git status`: new, modified and deleted files. Each path that the work wrote beyond the ones that it names before must equal the commit in the index and the working tree, and a new path must have no file there; else the step skips and names them, as in decision 3. **When a phase of `nx migrate` fails, the step stops the push with nx's output** and commits nothing (the owner, 2026-12-04): nothing goes out until the migration is fixed. A folder without an `nx.json`, or a range without a migration, commits the bump alone.

The success message names each folder where migrations ran: `ran the @zukhruf/nx migrations after <A> up to <B> in <folder>`.

`Push` holds the writes: `checkedOut`, `lockfileFolders`, `commitToBranch` and `installWorkingTree`. The step never gets an environment: npm runs in a snapshot or through `Push`, with the tool environment.

## Considered Options

- **A pre-commit step.** The move would go into the commit that a session makes for another reason, so a commit about one change would also hold a release of other packages. Rejected.
- **A scheduled job.** It would commit on its own in a shared checkout, at a time when no session watches it, and it would race the sessions that commit there. Rejected.
- **A local registry, or `"*"` ranges.** A probe on 2026-12-02 showed that npm keeps the locked version for a `"*"` range: `npm install` does not move a lockfile that satisfies the range. The lockfile still needs the move. Rejected.
- **Fail when npm cannot answer, or when the files have changes.** Then a push would stop for a reason outside the push. The step skips, and the next push tries again.

## Consequences

- A push that moves the packages stops one time. The session pushes again.
- The commit of the move gets no commit-msg hook: `git commit-tree` runs none. Its subject fits the rules of the commit-msg steps of this package.
- When the registry does not answer, npm answers from its cache, as it does for an install. The step then judges with that answer.
- A consumer with an `nx.json` gets each @zukhruf/nx migration with the bump that passes its version. A repo that an earlier bump took past a migration without it runs `nx migrate @zukhruf/nx@latest --from=@zukhruf/nx@<old version>` once by hand.
- The step now stops a push for a reason outside the push: a migration of a release that throws. The owner chose that over a skip, so that no bump without the migrations goes out.
- When (A, B] holds a migration, the snapshot installs the moved lockfile in the state folder (a full `npm ci`, once for each lockfile), because B's migrations load B's packages. A migration cannot run from an `npm pack` of B alone: its imports do not resolve outside an install (probed 2026-12-04, ERR_MODULE_NOT_FOUND for `@nx/devkit`).
- The pin rule is a copy of the nx migration `move-zukhruf-pins-in-project-manifests` ([docs/copied-from-nx.md](../copied-from-nx.md)).

## Confirmation

`src/newest-release.test.ts` runs the real hook through `git push`, with a registry on 127.0.0.1 that serves `@zukhruf/x` 1.0.0 and 1.1.0:

- A push with both lockfiles at 1.0.0 adds one commit with only the two `package.json` files and the two lockfiles, the styles `^1.1.0` and `1.1.0`, a clean index and working tree, `npm ci` at 1.1.0 in both folders, and a stopped push. The next push passes.
- A push at the newest release passes and commits nothing.
- An uncommitted edit of `tool/package.json` skips the step, names the file and keeps the edit.
- A registry that does not answer, with nothing in the npm cache, skips the step.
- A push of another branch skips the step.
- A release whose dependency the registry does not serve yet (`@zukhruf/x` 1.1.0 needs `@zukhruf/y@^1.1.0`, and the registry has only 1.0.0) skips the step, commits nothing and leaves the working tree.
- A package of the scope that a third party brings in moves to the newest version that its range allows, in the same commit.
- A commit of another session during `npm install --package-lock-only` skips the step and keeps that commit on the branch. Without the old sha in `git update-ref`, this test fails.
- A project lockfile that links a folder of the repo (`tool` → `file:../shared`) moves to the newest release and keeps the link. With every `..` read as outside, as before #7164, this test fails with the skip message.
- A project lockfile that links a folder above the repo root (`tool` → `file:../../outside`) skips the step and writes nothing.

For decision 9 the registry also serves nx 24 and each package that it needs, packed from zukhruf's install, and a fixture `@zukhruf/nx` 1.0.0 and 1.1.0 with a migration of 1.0.0 and, by test, one of 1.1.0. The hook runs the real nx; the tests set `NX_SKIP_PROVENANCE_CHECK`, because nx checks the provenance of nx@latest with attestations that the registry here does not serve.

- A move from 1.0.0 to 1.1.0 in a repo with an `nx.json` commits, in the bump commit, the file that the 1.1.0 migration added, `nx.json` that it changed and `legacy.txt` that it deleted, with the pins and the lockfile, and not what the 1.0.0 migration writes. The working tree gets the same, and the next push passes. The 1.1.0 migration exists only in the 1.1.0 install, so the test also proves that the snapshot links the moved lockfile.
- A 1.1.0 migration that throws stops the push with `nx migrate of @zukhruf/nx failed in .:` and the error, and commits and writes nothing.
- A 1.1.0 release with only the 1.0.0 migration commits the pins and the lockfile alone.
- A repo without an `nx.json` commits the pins and the lockfile alone.
