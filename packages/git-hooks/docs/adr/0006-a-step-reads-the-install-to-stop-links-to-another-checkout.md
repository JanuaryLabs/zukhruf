# A step reads the install of the working tree to stop links to another checkout

Amended on 2026-12-17 (#8878): since #8851 the bump commit of `NewestRelease` (ADR 0007) runs the repo's pre-commit hook in its private snapshot, whose `node_modules` is a mirror that `linkPackages` made: each entry links, by an absolute path, to the entry of the same name in the install that it mirrors, the repo's own or an install of the lockfile in the state folder. Every entry was then a link whose real path is outside the repo, so the step refused every bump of agent-plugin to 0.8.604. A link to the entry of the same name in another `node_modules` is now judged by that entry: an installed folder passes, and a link is judged in the same way against the folder that holds its `node_modules`, so a mirror of an `npm link` is still refused and names the other checkout. The step reads the text of each link for this, because a real path skips past the mirrored entry to the last folder. Every other link is judged as before.

Amended on 2026-12-25 (#10282): in the lockfile, a link is outside the repo when its `resolved` is absolute, or when it is `..` or starts with `../` once it is joined to the folder of the lockfile. A folder of the repo whose name starts with two dots, such as `..tools`, is inside. Read "starts with `..`" below in this sense, for `resolved` and for the key.

On 2026-11-22 the owner decided that our repos never use an unreleased package through `npm link` or through a link to another checkout. A consumer installs the published version. A push to the main branch of a package releases it, so the published version comes soon after the push.

A survey on 2026-11-22 found no link outside the repo to a `@zukhruf` or `@deepagents` package. context-compiler links 80 `@eltjs` packages to its elt checkout, and keeps them by the owner's choice. The workspace links of zukhruf (45) and deepagents (28) point inside each repo.

## Decision

`NoOutsideLinks` is a pre-commit step that runs at each commit. It reads two sources:

1. The staged `package-lock.json`. An entry with `"link": true` whose `resolved` starts with `..` or is absolute is a link outside the repo, as `npm link <folder>` writes it. npm also writes the folder itself as a key that starts with `..`, but only as the target of such a link: the lockfile of context-compiler has 80 such keys, and a link names each one. Thus the step reads the links, and names each package by the folder that `import` resolves.
2. The install in the working tree. A package in `node_modules` of the root or of a workspace (`<name>` and `@scope/<name>`) that is a link whose real path is outside the real path of the repo is a link outside the repo. A link that `ln -s` made is in no lockfile, so only the install shows it.

ADR 0001 says that a step never reads the working tree. No commit holds `node_modules`, so the install has no staged copy. `Commit.installRoot` names the folder where the repo installed its packages, and this step reads only `node_modules` there. A link to a folder that does not exist has no real path, so its text names the folder.

The option `allowed` takes globs of package names, such as `@eltjs/*`, for a repo that keeps a link by its own decision.

## Considered options

- **Read the install from a snapshot with packages.** The snapshot mirrors the install of the repo only when it matches the staged lockfile; else it installs the lockfile in the state folder, which shows no link that `ln -s` made. Rejected.
- **Stop an outside link in `linkPackages`, so a snapshot build never uses another checkout.** `linkPackages` does not know the `allowed` option of a repo, so context-compiler could not build a snapshot. The pre-commit step stops the link before a commit exists. Rejected.
- **Read the lockfile only when the commit changes it.** A link stays in the install after the commit that added it, and a link that `ln -s` made changes no file of the commit. The step reads both sources at each commit; it takes about 40 ms on zukhruf. Rejected.
