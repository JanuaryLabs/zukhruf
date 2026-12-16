// Builds the native library for each platform with zig cc, from one machine,
// as @zukhruf/sqlite-open builds its own (its ADR 0006). The files go to
// lib/<platform>-<arch>/ at the package root, where SqliteKeywordIndex finds
// them from src/ and from dist/. A copy of sqlite-open's src/native/build.ts
// (docs/copied-from-sqlite-open.md), which runs zig through @zukhruf/process.
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { Command, ExitError } from '@zukhruf/process';

const source = join(
  import.meta.dirname,
  '..',
  'src',
  'sqlite',
  'native',
  'retrieval_bm25.c',
);
const lib = join(import.meta.dirname, '..', 'lib');

// The folder names are process.platform-process.arch. The Linux library links
// no C library, so one file loads with glibc and with musl: -nostdlib leaves
// the C library out, and -rtlib=compiler-rt links zig's compiler-rt, which
// gives the library its own log and memset. --no-undefined fails the build
// when a function stays for the loader to find, and -s drops the debug
// information of compiler-rt, 885 KB to 9 KB.
const linux = ['-nostdlib', '-rtlib=compiler-rt', '-Wl,--no-undefined', '-s'];
const targets = [
  {
    folder: 'darwin-arm64',
    target: 'aarch64-macos',
    file: 'retrieval_bm25.dylib',
    flags: [],
  },
  {
    folder: 'darwin-x64',
    target: 'x86_64-macos',
    file: 'retrieval_bm25.dylib',
    flags: [],
  },
  {
    folder: 'linux-arm64',
    target: 'aarch64-linux-gnu',
    file: 'retrieval_bm25.so',
    flags: linux,
  },
  {
    folder: 'linux-x64',
    target: 'x86_64-linux-gnu',
    file: 'retrieval_bm25.so',
    flags: linux,
  },
  {
    folder: 'win32-arm64',
    target: 'aarch64-windows-gnu',
    file: 'retrieval_bm25.dll',
    flags: [],
  },
  {
    folder: 'win32-x64',
    target: 'x86_64-windows-gnu',
    file: 'retrieval_bm25.dll',
    flags: [],
  },
];

rmSync(lib, { recursive: true, force: true });
for (const { folder, target, file, flags } of targets) {
  const out = join(lib, folder);
  mkdirSync(out, { recursive: true });
  const run = await new Command(
    'zig',
    [
      'cc',
      '-target',
      target,
      '-O2',
      '-shared',
      '-fPIC',
      ...flags,
      '-o',
      join(out, file),
      source,
    ],
    { env: process.env, clock: globalThis },
  ).run();
  if (run.exitCode !== 0) throw new ExitError(`zig cc for ${folder}`, run);
  // zig also writes an import library and debug symbols for Windows. Only the
  // library that SQLite loads ships.
  for (const other of readdirSync(out).filter((name) => name !== file))
    rmSync(join(out, other));
}
