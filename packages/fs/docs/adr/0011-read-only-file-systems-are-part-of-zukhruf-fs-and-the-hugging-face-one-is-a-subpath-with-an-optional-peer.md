# Read-only file systems are part of @zukhruf/fs, and the Hugging Face one is a subpath with an optional peer

Superseded in part on 2026-12-17 (#9032) for `HfFileSystem` and the export `./hugging-face`. Both are removed, with the optional peer `@huggingface/hub`: a host downloads a Hugging Face repository at a commit with the `hf` CLI into a folder and reads it with a `DirFileSystem` ([ADR 0018](./0018-a-hugging-face-repository-is-read-through-the-hf-cli-into-a-folder.md)). `FileSystem`, `DirFileSystem` and `FileNotFoundError` stay in `.`.

Status: Accepted 2026-12-11 (backlog #7891).

Decision-makers: Ezz, on 2026-12-11, on the home: asked where the read-only file systems live, he chose "@zukhruf/fs + subpath" over "New package" (he had asked "cannot these file systems go in the same package, why you need them in fs?"). The zukhruf session e4889382 decided the rest from the evidence below. Ezz chose the scope on 2026-12-11: "Source half", a package that reads files at a place and names their bytes, and no type for a dataset of samples.

A survey of the repositories on 2026-12-11 found three places that read a file of a Hub repository at a commit through a cache, and three that name the bytes that a load read ([design](../design/file-systems/README.md), "Why"). This is the third place of each, so the knowledge moves into a package (the Rule of Three). The code is free of any domain: it reads files and names bytes, and the word "eval" is in none of it. Thus it goes to zukhruf.

## Decision

- `FileSystem`, `DirFileSystem` and `FileNotFoundError` are in the `.` export of `@zukhruf/fs`.
- `HfFileSystem` is in a new export, `./hugging-face`. It needs `@huggingface/hub`, which the package takes as an optional peer (`peerDependenciesMeta`), as `@zukhruf/evals` takes `munkres` and `@cfworker/json-schema`. npm installs no optional peer, so the 32 packages of zukhruf that use `@zukhruf/fs` install nothing new.
- The package keeps its `layer:island` tag: `HfFileSystem` reads no environment, and the host gives the cache folder and the token (ADR 0014).
- `tsc --build` makes `dist` with no bundler, so `./hugging-face` throws the same `FileNotFoundError` class as `.`, and `instanceof` works across the two exports.

## Considered Options

- **A new package beside `@zukhruf/fs`.** On 2026-11-27 Ezz chose "Fits `@zukhruf/fs`" over a new package for the files of a temporary directory, a concept that Go also keeps in its `fs` family ([ADR 0009](./0009-a-temporary-directory-writes-the-files-of-a-record-and-a-path-is-valid-as-go-fs-validpath-says.md)). Go defines the interface `FS` in its own package, `io/fs`, and the folder one, `DirFS`, in `os`, the package of its file helpers, which is the role of `@zukhruf/fs`. A new package would split one set of words: the missing file, the name valid as `fs.ValidPath` says.
- **`@huggingface/hub` as a dependency of `.`.** Each package that takes a file lock from `@zukhruf/fs` would install a Hub client.
- **A subpath of `@zukhruf/evals`.** [evals ADR 0001](../../../evals/docs/adr/0001-one-package-with-a-subpath-for-each-shape-of-answer.md) gives one subpath to each shape of answer, and a file system is not an answer. offers-evals reads rows that are not a test collection, and mteb reads model files.
- **Keep it in retrieval-eval.** That repository has no remote, so mteb, offers-evals and agent-plugin cannot install it.

## Consequences

The README of `@zukhruf/fs` grows from "helpers that write files" to "and file systems that read". The design page lists what each consumer changes. `@zukhruf/evals` gets `@zukhruf/fs` as a dependency, in the base layer like itself ([root ADR 0001](../../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md)).

## Confirmation

- The survey of session e4889382 (2026-12-11): the places of each piece of knowledge, by file and line, are in the "Why" table of the [design](../design/file-systems/README.md) and in backlog #7891.
- `packages/evals/package.json`: `peerDependenciesMeta` marks `munkres` and `@cfworker/json-schema` optional.
- `npx nx show project fs --json`: the build is `tsc --build tsconfig.lib.json`, and the tags hold `layer:island` and `std:base`.
- [root ADR 0001](../../../../docs/adr/0001-zukhruf-is-a-layered-standard-library.md), line 35: a `layer:island` package "does not read the environment".
