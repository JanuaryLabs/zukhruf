# Two builds of one persist_wal.c give the same bytes

Status: Accepted 2026-12-15 (backlog #8439).

Decision-makers: the zukhruf implementer session of #8439, from the byte comparisons in [Confirmation](#confirmation).

The `native` target builds the native library for six platforms with `zig cc` ([ADR 0006](./0006-zig-builds-every-native-library-in-one-linux-job.md)). Before this decision, two builds of one `persist_wal.c` with one zig gave different files. The published packages 0.8.539 and 0.8.540 have the same C source, but five of the six libraries differ: only `linux-x64` is the same. `@zukhruf/incremental` fingerprints a package by its installed bytes, so each release of the workspace made every consumer stage run again (capricious #8280).

`zig cc` writes debug information even at `-O2`. The debug information is not the same in two builds:

- **Linux.** The DWARF has the path of the checkout and the path of the zig install. In CI, `mlugg/setup-zig` unpacks zig into a folder with a new random name in each run (`_temp/<uuid>/zig-x86_64-linux…`). This is the difference of `linux-arm64` between 0.8.539 and 0.8.540.
- **macOS.** The debug map has the path and the modification time of the object file in the zig cache. The `LC_UUID` is a hash of the file, so it changes with them, and the code signature changes with the `LC_UUID`. Also, the linker writes the path of the output as the install name (`LC_ID_DYLIB`).
- **Windows.** The GUID of the PDB (the CodeView record) changes in each build, also at the same path with an empty zig cache. The time stamp of the PE header is a hash of the file, not a time, so it changes with the GUID.

## Decision

`build.ts` gives `-s` to each `zig cc` call, and `-Wl,-install_name,@rpath/persist_wal.dylib` to the two macOS calls.

- `-s` writes no debug information. Nothing reads it: the debug map of macOS points to an object file in the zig cache of the build machine, and the PDB is not in the package.
- The install name of a dylib is the name that other binaries link against. SQLite loads the library with `dlopen` from its path, so the name has no use. A fixed name keeps the path of the checkout out of the file.
- The zig version stays pinned: CI and the release install zig 0.17.1, and the `native` target has the input `zig version` ([ADR 0006](./0006-zig-builds-every-native-library-in-one-linux-job.md)). Another zig can give other bytes.

## Considered Options

- **`-g0` in place of `-s`.** The macOS and Linux libraries are then the same in two builds, but the two Windows libraries still differ in 20 bytes, the GUID and the time stamp.
- **`-ffile-prefix-map=<checkout>=.`.** It removes the path of the checkout from the DWARF, but not the path of the zig install, the object file of the macOS debug map, or the GUID of Windows.
- **`SOURCE_DATE_EPOCH` in the release workflow.** No file has a time of the build. The time in the macOS debug map is the time of the object file, which `-s` removes.
- **`-s` without the install name.** The two macOS libraries still have the path of the output.

## Consequences

- A release whose `persist_wal.c` and zig are unchanged ships the same six libraries as the release before. Consumers that fingerprint the installed bytes do not run again.
- The release after this change ships new bytes once, because the flags change the files.
- The libraries are smaller, for example `linux-x64` from 20 KB to 2 KB and `win32-x64` from 217 KB to 70 KB.
- A crash in the library has no debug information in the package. The library is one call of `sqlite3_file_control`.

## Confirmation

On 2026-12-15, with zig 0.17.1 on Linux x64, `build.ts` ran in two checkouts at different paths, each with an empty zig cache (`ZIG_GLOBAL_CACHE_DIR` and `ZIG_LOCAL_CACHE_DIR`). The six libraries of the two builds have the same SHA-256:

| Platform     | SHA-256                                                            |
| ------------ | ------------------------------------------------------------------ |
| darwin-arm64 | `4381d5983ea3ab022208b859bc16317177bcdc2c4c15af9a7693c6387823e156` |
| darwin-x64   | `3e6b7a47107a6609e858d82f3b1c31283a77d70a2ac5104e6c08b17353925d5d` |
| linux-arm64  | `a18eac0c0529c69ce8305dc7ef7730673ab8b141070e572847d134e9860c6920` |
| linux-x64    | `1d138302628688b5fc07101eeb8edcfd61047304aa4bb448a92901ffb1f7ac71` |
| win32-arm64  | `2ecd1af7bf5640c35cc000af333bca80260eb81310a04f27f160a63342204700` |
| win32-x64    | `5cf7efe3f1e08a15d1f487cf352e66d914160719cfe00b8c815b647cd8d15cd6` |

Before the change, two builds at the same path with empty zig caches differed in 82 bytes (`darwin-arm64`), 18 bytes (`darwin-x64`) and 20 bytes (each Windows library). The `darwin-arm64` library still has its `LC_UUID` and its ad-hoc code signature, and the Linux and Windows libraries still export `sqlite3_persistwal_init`. The tests of the package load the `linux-x64` library.
