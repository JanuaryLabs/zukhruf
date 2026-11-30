# Copied code

This package keeps one copy inside the package: the reader of a file of the HuggingFace Hub. Its copy of the paired bootstrap of the information-filtering evals went with its statistics ([mteb ADR 0004](./adr/0004-the-package-runs-its-retrieval-evals-on-promptfoo-and-keeps-no-runner-result-files-or-report.md)); `PairedBootstrap` of `@zukhruf/evals` compares two promptfoo runs.

## The Hub file reader, inside this package

Two places read a file of a HuggingFace Hub repository at a revision through a cache folder, and write the file in one step. `dependencies/datasets.ts` reads the files of a dataset for `loadDataset`. `dependencies/tokenizers.ts` reads `tokenizer.json` of a model for `Tokenizer.fromPretrained`. This is the second place, so the reader is copied, not shared (Rule of Three). A third place that reads a Hub file starts the extraction (backlog #3484). The three working copies then give the boundary of the shared reader. Until then, make each fix in both copies, and name both files in the commit.

**`dependencies/datasets.ts` `HubRepository.read` and `keep` → `dependencies/tokenizers.ts` `hubFile` and `keep`.**
Both read a file from `.../<repository>/resolve/<revision>/<path>` of the endpoint, keep it in `<cache folder>/<repository>/<revision or commit>/<path>`, read the file from the cache when it is there, and write it through a `.partial` file and a rename. `keep` is the same.
Changes: `hubFile` reads a model repository, so its URL has no `datasets/` part, and its default cache folder is `~/.cache/mteb/models`. MTEB reads the tokenizer at `main`, a branch, so `hubFile` does what `hf_hub_download` does for a branch: a HEAD request gives the commit (`X-Repo-Commit`) and the content id (the `ETag`), the file stays under the commit, and `refs/main` keeps the commit. When the Hub cannot be reached, `refs/main` gives the commit and the file. `hubFile` downloads from the `Location` of the HEAD response, and it checks the bytes against the content id. `HubRepository` reads a dataset at a fixed commit, so it needs none of these.

@huggingface/hub 2.17.10 cannot replace either copy. For a branch, `downloadFileToCacheDir` keeps the file under the last commit that changed the file, not under the commit of the branch (`src/lib/download-file-to-cache-dir.ts`: `const snapshotId = commitHash ?? info.lastCommit?.id ?? etag;`). It asks the Hub before it reads the cache, so it cannot load a branch without the network, and it does not check the bytes.
