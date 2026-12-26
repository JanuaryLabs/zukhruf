import { invalidArgument } from './invalid-argument.ts';

/**
 * Throws a `TypeError` with the code `ERR_INVALID_ARG_VALUE` when `name` is
 * not valid as `fs.ValidPath` of Go says: relative, with `/` between its
 * folders, and no empty, `.` or `..` element. On Windows a `\\` or a `:` is
 * refused too, as `filepath.Localize` of Go does. Thus no valid name leaves
 * the folder that it is joined to.
 */
export function assertValidName(name: string): void {
  if (!isValidName(name) || isRefusedByWindows(name))
    throw invalidName(
      name,
      'is not valid as fs.ValidPath of Go says: a name is relative, with "/" between its folders and no empty, "." or ".." element',
    );
}

/**
 * Whether `name` is relative, with `/` between its folders, and has no empty,
 * `.` or `..` element. This is the rule of `fs.ValidPath` of Go with two
 * differences: `.` is not valid, and a lone surrogate is. The answer is the
 * same on every system: a `\` and a `:` are valid. A file system can refuse
 * more names, as `DirFileSystem` does on Windows.
 */
export function isValidName(name: string): boolean {
  return name
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..');
}

/** Whether this system is Windows and `name` has a `\` or a `:`, which `filepath.Localize` of Go refuses there. */
function isRefusedByWindows(name: string): boolean {
  return process.platform === 'win32' && /[\\:]/.test(name);
}

/** The longest file name in bytes that ext4 accepts; APFS and NTFS accept each such name too. */
const longestFileName = 255;

/**
 * Whether `name` plus `suffix` can be the name of one file in a folder: the
 * name is valid, has no `/`, no NUL and no lone surrogate, which would give
 * two names one file, and is not too long. On Windows the other characters
 * that it refuses in a file name are not valid either.
 */
export function isValidFileName(name: string, suffix: string): boolean {
  return (
    isValidName(name) &&
    !isRefusedByWindows(name) &&
    !/[/\0]/.test(name) &&
    name.isWellFormed() &&
    Buffer.byteLength(name + suffix) <= longestFileName &&
    !(process.platform === 'win32' && /[<>"|?*\p{Cc}]/u.test(name))
  );
}

/** Throws the `TypeError` of `assertValidName` when `isValidFileName` is false. */
export function assertValidFileName(name: string, suffix: string): void {
  if (!isValidFileName(name, suffix))
    throw invalidName(
      name,
      `is not valid as the name of one file: with "${suffix}" it has at most ${longestFileName} bytes, it is not empty, "." or "..", and it has no "/", no NUL, no lone surrogate and no other character that the system refuses`,
    );
}

function invalidName(name: string, reason: string): TypeError {
  return invalidArgument(`The name ${JSON.stringify(name)} ${reason}`);
}
