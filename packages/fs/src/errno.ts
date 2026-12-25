export function isErrno(error: unknown, code: string): boolean {
  return Error.isError(error) && 'code' in error && error.code === code;
}

/**
 * Whether `error` says that no file is at the path: `ENOENT`, or `ENOTDIR` for
 * a path through a file. A folder that the process may not search (`EACCES`)
 * is not a missing file. A listing of a path that is a file gives `ENOTDIR`
 * too: there it says that no folder is at the path.
 */
export function isMissingFileError(error: unknown): boolean {
  return isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR');
}
