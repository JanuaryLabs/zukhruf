// Builds the native library for each platform with zig cc, from one machine
// (ADR 0006). The files go to lib/<platform>-<arch>/ at the package root,
// where PersistentWriteAheadLog finds them from src/ and from dist/.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const source = join(import.meta.dirname, 'persist_wal.c');
const lib = join(import.meta.dirname, '..', '..', 'lib');

// The folder names are process.platform-process.arch. The Linux library
// calls no function of the C library, so -nostdlib gives one file that loads
// with glibc and with musl. The macOS linker writes the path of the output as
// the install name of a dylib; the fixed name keeps the path of the checkout
// out of the file (ADR 0010).
const targets = [
  {
    folder: 'darwin-arm64',
    target: 'aarch64-macos',
    file: 'persist_wal.dylib',
    flags: ['-Wl,-install_name,@rpath/persist_wal.dylib'],
  },
  {
    folder: 'darwin-x64',
    target: 'x86_64-macos',
    file: 'persist_wal.dylib',
    flags: ['-Wl,-install_name,@rpath/persist_wal.dylib'],
  },
  {
    folder: 'linux-arm64',
    target: 'aarch64-linux-gnu',
    file: 'persist_wal.so',
    flags: ['-nostdlib'],
  },
  {
    folder: 'linux-x64',
    target: 'x86_64-linux-gnu',
    file: 'persist_wal.so',
    flags: ['-nostdlib'],
  },
  {
    folder: 'win32-arm64',
    target: 'aarch64-windows-gnu',
    file: 'persist_wal.dll',
    flags: [],
  },
  {
    folder: 'win32-x64',
    target: 'x86_64-windows-gnu',
    file: 'persist_wal.dll',
    flags: [],
  },
];

rmSync(lib, { recursive: true, force: true });
for (const { folder, target, file, flags } of targets) {
  const out = join(lib, folder);
  mkdirSync(out, { recursive: true });
  execFileSync(
    'zig',
    [
      'cc',
      '-target',
      target,
      '-O2',
      '-shared',
      '-fPIC',
      // zig cc writes debug information even at -O2, and the debug
      // information is not the same in two builds: the DWARF of Linux has the
      // paths of the checkout and of the zig install, the debug map of macOS
      // has the path and the time of the object file in the zig cache (and
      // the UUID is a hash of them), and the PDB GUID of Windows changes in
      // each build. -s writes no debug information, so two builds of one
      // persist_wal.c with one zig give the same bytes (ADR 0010).
      '-s',
      ...flags,
      '-o',
      join(out, file),
      source,
    ],
    { stdio: 'inherit' },
  );
  // zig also writes an import library for Windows. Only the library that
  // SQLite loads ships.
  for (const other of readdirSync(out).filter((name) => name !== file))
    rmSync(join(out, other));
}
