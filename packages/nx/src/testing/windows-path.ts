import win32 from 'node:path/win32';

/**
 * `node:path` as a module of a plugin has it on Windows, for a test on a
 * machine with other paths (see {@link windowsPlugin}). Each function is
 * Node's own of `path.win32`. The workspace, and so this package in it, is on
 * drive C:. `join` gives an absolute path in the form of this machine, so the
 * plugin can read the file there, as it can on Windows. A function that is
 * not here fails the import of the plugin that asks for it.
 */
export const { basename, dirname, extname, isAbsolute, sep } = win32;

export const relative = (from: string, to: string) =>
  win32.relative(`C:${from}`, `C:${to}`);

export const join = (...paths: string[]) => {
  const joined = win32.join(...paths);
  return isAbsolute(joined) ? joined.replaceAll(sep, '/') : joined;
};
