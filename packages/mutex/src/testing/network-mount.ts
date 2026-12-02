// The default export is the module object itself; a function replaced on it
// reaches the named export that @zukhruf/fs imports once
// syncBuiltinESMExports copies it there.
import { AsyncLocalStorage } from 'node:async_hooks';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { sep } from 'node:path';

/** The `f_type` that Linux's statfs reports for each network file system, from the kernel's and Lustre's headers. */
export const networkFileSystems = [
  ['NFS', 0x6969n],
  ['SMB', 0x517bn],
  ['CIFS', 0xff534d42n],
  ['SMB2', 0xfe534d42n],
  ['Ceph', 0x00c36400n],
  ['AFS', 0x5346414fn],
  ['kAFS', 0x6b414653n],
  ['Coda', 0x73757245n],
  ['NCP', 0x564cn],
  ['OCFS2', 0x7461636fn],
  ['GFS2', 0x01161970n],
  ['Lustre', 0x0bd00bd0n],
  ['9p', 0x01021997n],
] as const;

const realStatfs = fsPromises.statfs;

export type Statfs = (
  ...args: Parameters<typeof realStatfs>
) => ReturnType<typeof realStatfs>;

// The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), so
// statfs is replaced once, for the whole process, when a test file first
// imports this module, by one that calls the fake of the onStatfs scope it
// runs in, or the real statfs outside any. A fake that reaches the file
// system calls `realStatfs`, since the named export leads back to the
// replacement.
const mounts = new AsyncLocalStorage<Statfs>();
Object.assign(fsPromises, {
  statfs: (...args: Parameters<typeof realStatfs>) =>
    (mounts.getStore() ?? realStatfs)(...args),
});
syncBuiltinESMExports();

/** Runs `scope` with `statfs`: it answers the statfs calls of `scope`, and of each callback and promise started in it. */
export function onStatfs<T>(statfs: Statfs, scope: () => T): T {
  return mounts.run(statfs, scope);
}

/** Whether `path` is `directory` itself or lies inside it. */
export const within = (directory: string, path: string) =>
  path === directory || path.startsWith(directory + sep);

/**
 * A statfs that reports `type` for `directory` and everything inside it, as a
 * mount of that file system would. Every other path gets the real answer.
 */
export const mountAs =
  (directory: string, type: bigint): Statfs =>
  async (...args) => {
    const stats = await realStatfs(...args);
    return within(directory, String(args[0]))
      ? Object.assign(stats, { type })
      : stats;
  };

export const onLinux = {
  skip:
    process.platform === 'linux'
      ? false
      : 'Only Linux statfs reports a stable file system type',
};
