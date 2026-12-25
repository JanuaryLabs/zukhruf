# A folder contains a path by its names, one at a time, and the folder counts

Status: Accepted 2026-12-25 (#10282).

Decision-makers: Ezz, on 2026-12-25, on the scope: asked if the gaps #10281 and #10282 are built in this batch, he answered "Both, in this batch". The capricious session 18be7215, from the leaders below, on the name and the rule.

A program often asks if a path is in a folder. Node.js has no function for it. `path.relative` gives the way from the folder to the path, and each caller tested that way for `..` by hand. The repository had 18 such lines. 10 of them tested `startsWith('..')`, so they called an entry such as `..cache` outside its own folder. On Linux and macOS none of the 18 accepted a path that is really outside, so it was a fault of correctness and no safety hole. On Windows, 3 of them accepted a path on another drive, because `path.relative` gives an absolute path there.

## Decision

`containsPath(folder, path)` is true when `path` is `folder` or lies below it. It takes `path.relative(folder, path)`, and is false when that is absolute or when its first name is `..`.

- The names are compared, one at a time. `/a/bc` is not in `/a/b`, and `/a/b/..cache` is.
- The folder itself counts. A caller that wants only what lies below adds its own comparison.
- Nothing is read from the disk, so a symbolic link is not followed. A caller that must not be led out resolves the links first.
- `path.relative` gives the rest: `.` and `..` parts are normalized, a relative path starts at the working directory, and Windows compares without case.

## Considered Options

- **`path.matchesGlob(path, folder + '/**')`.** False for the folder itself and for `/a/b/.x`, and a folder named `[b]` is read as a pattern.
- **A string prefix, `path.startsWith(folder + sep)`.** Right only for normalized paths. Vite's `isParentDirectory` states this limit.
- **The npm package `is-path-inside`.** Strict: the folder itself is out, and 10 of the 11 places that compare two paths need it in. It takes the path first.
- **An option for the strict question.** One place in the repository asks it.
- **`fs.realpath` inside the function.** The callers resolve links in different ways: some resolve the parent only, and one reads the text of the link on purpose, because a build writes its target later. `realpath` also rejects for a missing path.
- **A folder handle that refuses each path out of it, as `os.Root` of Go.** It closes the race between a check and an open. Node.js has no `openat`, and no place asks for it.

## Consequences

- A name that starts with two dots counts as in its folder in each place that moves to the function. Nothing that is really outside gets in.
- The function is no guard against links, and the disk can change between the check and the use of the path.
- It does not answer if one relative name climbs above its start, as `filepath.IsLocal` of Go does. With the working directory `/`, `containsPath('.', '../x')` is true, because `/..` is `/`.
- `eslint` does not depend on this package at run time, so its three places will use one copy in its own source, recorded in its ledger (root ADR 0001, rule 4).

## Confirmation

- `src/contains-path.test.ts`: the rule for each kind of path, the Windows rows (they run only on Windows), and a link that is in the folder by its name and outside by its real path.
- 200,000 random pairs for each old line, with `path.posix` and `path.win32` of Node.js 26.15.0: the function differs from it only for a first name that starts with `..`, or for another drive. No Windows machine was used.
- The folder itself counts, and names are compared whole: Rust 1.101.0 [`Path::starts_with`](https://doc.rust-lang.org/std/path/struct.Path.html#method.starts_with), Python 3.14 [`PurePath.is_relative_to`](https://docs.python.org/3/library/pathlib.html#pathlib.PurePath.is_relative_to), and `containsPath(parent, child)` of the TypeScript 5.9.3 compiler, which gives the name and the order. Python does not reduce `..`; TypeScript does.
- Go 1.27.5 [`filepath.IsLocal`](https://pkg.go.dev/path/filepath#IsLocal) calls `..cache` local: it tests for `..` alone or a `../` prefix. `isSrcSubdir` of `fs.cp` in Node.js 26.15.0 compares arrays of names, and is internal.
- Strict: `is-path-inside` 4.0.0, the internal `_is_subdir.ts` of Deno's standard library, and Vite 8.4.6 `isParentDirectory`.
