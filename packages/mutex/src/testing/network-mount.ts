// The default export is the module object itself; a function replaced on it
// reaches the named export that @zukhruf/fs imports once
// syncBuiltinESMExports copies it there.
import { AsyncLocalStorage } from 'node:async_hooks';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { sep } from 'node:path';

const realStatfs = fsPromises.statfs;

type Statfs = (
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
const within = (directory: string, path: string) =>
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
