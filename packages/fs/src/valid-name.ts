/**
 * Throws a `TypeError` with the code `ERR_INVALID_ARG_VALUE` when `name` is
 * not valid as `fs.ValidPath` of Go says: relative, with `/` between its
 * folders, and no empty, `.` or `..` element. On Windows a `\\` or a `:` is
 * refused too, as `filepath.Localize` of Go does. Thus no valid name leaves
 * the folder that it is joined to.
 */
export function assertValidName(name: string): void {
  const valid =
    name
      .split('/')
      .every((part) => part !== '' && part !== '.' && part !== '..') &&
    !(process.platform === 'win32' && /[\\:]/.test(name));
  if (!valid)
    throw Object.assign(
      new TypeError(
        `The name ${JSON.stringify(name)} is not valid as fs.ValidPath of Go says: a name is relative, with "/" between its folders and no empty, "." or ".." element`,
      ),
      { code: 'ERR_INVALID_ARG_VALUE' },
    );
}
