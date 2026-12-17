# A file is known by its device and inode

Superseded in part on 2026-12-17 (#8876) for the codes of a stat. `ELOOP` (a link loop) joins `ENOENT` and `ENOTDIR` as a part that went away, and `EDEADLK` joins `EACCES` and `EPERM` as `file-unreadable` ([README, Departure 15](../../README.md#departures-from-8876)).

Status: Accepted 2026-12-17 by Ezz (backlog #8876).

Decision-makers: the zukhruf session 1b97a075, from the probe below. Ezz agreed on 2026-12-17 (#8876, DESIGN AGREED).

One model file has many paths. The Hugging Face cache names a blob through a snapshot link, Handy's old folders link into `~/Models/handy`, Hex's old paths link into the cache, and a llama.cpp router names the path it was given. A volume that ignores case gives `~/Models/handy` and `~/models/handy` for one folder (`owners.ts:16`). A hard link gives two paths with no link to follow. Today's join compares `realpath` strings (`probe.ts:194`).

## Decision

- The inventory stats each part once with `stat(path, { bigint: true })`. The pair `(dev, ino)` is the file's identity. The stat follows links.
- `realpath` of `node:fs/promises` gives `ModelFile.realPath`, for display only.
- A part that went away between the find and the stat (`ENOENT`, `ENOTDIR`) leaves its `Stored`. `EACCES` and `EPERM` give a `file-unreadable` problem.

## Considered Options

- **`realpath` strings** (today). On the Mac mini on 2026-12-17, `fs.promises.realpath` gave the case of the disk and `fs.realpathSync` (the JS version) did not, so one file had two keys by the API chosen. A hard link has two real paths.
- **A content hash.** It reads every byte of every model: gigabytes for each run.
- **`realpath` when `ino` is 0.** Dropped by the house-rules audit (#8876, R3): it routes by an accident of the data, for a case that nobody measured.

## Consequences

- A bigint stat keeps an `ino` above 2^53 exact (APFS and Btrfs give 64-bit numbers).
- A FUSE or network volume can give unstable or zero inode numbers. It is not measured (#8876, Open); the first release does not guess.

## Confirmation

- Probe on the Mac mini, 2026-12-17: `fs.promises.realpath` canonicalises case, `fs.realpathSync` does not; `(dev, ino)` joins hard links (#8876).
- Node: `stat(path, { bigint: true })` gives `BigIntStats` with `dev` and `ino` as `bigint`.
- Tests in `src/model-inventory.test.ts` (84346ed8), mutation-proved: the symbolic-link and hard-link tests of ADR 0003 (an `lstat` or a `realpath` key in place of `(dev, ino)` fails them), "a part that went away before the stat leaves its model with no problem", "a link loop is a part that went away, and a served file behind one is unresolved". The device half of the key is untested: a temporary folder sits on one device.
