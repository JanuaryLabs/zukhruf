# The Hugging Face cache source scans as huggingface_hub does until @huggingface/hub keeps repos with no refs

Status: Accepted 2026-12-17 by Ezz (backlog #8876, #8807). Amended in unit 3 for the ids of a revision, a linked repo folder and LM Studio: only the commit that `refs/main` names has the bare repo id; a commit that other refs name is `org/repo@<ref>`, the first ref by code units (`org/repo@refs/pr/1`); a repo folder that is a link is read, as `scan_cache_dir` does; and LM Studio groups a `<publisher>/<repo>/` folder by the same rules ([README, Departure 19](../../README.md#departures-from-8876)).

Decision-makers: the zukhruf session 1b97a075, on the brief of 2026-12-17 for this paper. It departs from the house-rules audit of #8876 (R12: "HfCache uses scanCacheDir of @huggingface/hub, gated on elt #8807"); see the README, [Departures from #8876](../../README.md#departures-from-8876).

The Hugging Face cache keeps each repo in `models--<org>--<repo>/`, with `blobs/` (files by hash), `snapshots/<commit>/` (links named as the repo names its files) and `refs/` (branch names to commits). A repo that a tool downloaded by commit has no `refs/`. Python `huggingface_hub` `scan_cache_dir` reads `refs/` only when it exists and then reads `snapshots/` (`huggingface_hub/utils/_cache_manager.py:871`, `:894`). The JS port `scanCacheDir` of `@huggingface/hub` 2.18.1 drops a repo with no `refs/`; huggingface.js PR #2989 fixes it and is not merged (elt #8807).

## Decision

- `HuggingFaceCache({ cacheDir })` reads the cache itself, in the order of `scan_cache_dir`: each `models--*` folder, `refs/` when present, each `snapshots/<commit>/` folder and the files under it, at any depth.
- A comment beside the scan names PR #2989 and #8807. When `@huggingface/hub` ships the fix, the source calls `scanCacheDir` and the own scan is deleted (a follow-up item, filed with the code).
- One revision gives its own `Stored`. Its id is `org/repo:QUANT` for each GGUF quantization and `org/repo` for the other model files, as today's `layouts/hf-hub.ts:36` groups them. The revision that `refs/main` names has the bare repo id; a revision that only other refs name adds `@<ref>`, the first of them by code units (`org/repo@refs/pr/1:Q4_K_M`), and a revision that no ref names adds `@<commit>` after the repo: `org/repo@3f2a1c0:Q4_K_M`.
- Roles: a GGUF whose name starts with `mmproj` is a `projector`, `tokenizer-` is a `tokenizer`, `vocoder-` is a `vocoder`, each other file is a `model`. The `projector`, `tokenizer` and `vocoder` parts join the first quantization of the revision.
- The part path is the snapshot path; its identity is the blob ([ADR 0004](./0004-a-file-is-known-by-its-device-and-inode.md)).

## Considered Options

- **`scanCacheDir` now.** It drops every repo with no `refs/`, so a model that Handy or Hex downloaded by commit would vanish from the inventory.
- **Wait for #8807 before the first release** (#8876, R12). The package then waits on a pull request of another project with no date. The own scan is the leader's algorithm, and its exit is named.
- **Glob `models--*/snapshots/*/**/*.{gguf,bin}`** (elt today). It reads extensions, not bytes, and it sees two revisions of one file as two models.

## Consequences

- The own scan is code to delete later; the follow-up item holds that duty.
- Each revision is a model. A cache with three revisions of one repo shows three, as `huggingface-cli scan-cache` does.

## Confirmation

- `huggingface_hub/utils/_cache_manager.py:871`: `if refs_path.exists()` guards the read of `refs/`; `:894` iterates `snapshots/` (read 2026-12-17).
- Mac mini, 2026-12-17: the Hugging Face cache alone gave 6 models in 0.2 s (#8876).
- Tests in `src/stored.test.ts` (unit 3): "the Hugging Face cache gives a model per revision and GGUF quantization, with a revision that no ref names by its commit" (a repo with no `refs/` and the LFM2.5-Audio layout as one model with `projector`, `tokenizer` and `vocoder` parts; a repo with `refs/main` and an older snapshot gives `org/repo:Q4_K_M` with its `mmproj` and `org/repo@bbbbbbb:Q4_K_M`; nested snapshot files and `config.json` as the `org/repo` model), and "a Hugging Face cache folder that is not there gives no finding". The revision id uses git's 7-character short commit (README, Departure 18(c)).
