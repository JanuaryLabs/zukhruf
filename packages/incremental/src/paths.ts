import { posix, win32 } from 'node:path';

import type { RelativePath } from './stage.ts';

/** Why a path is not a path under the root, or undefined when it is. */
export function pathProblem(path: string): string | undefined {
  if (posix.isAbsolute(path) || win32.isAbsolute(path)) return 'is absolute';
  if (path.split(/[/\\]/).includes('..'))
    return 'goes outside the root through ".."';
  if (normalized(path) === '.') return 'is the root itself';
  return undefined;
}

export function normalized(path: string): RelativePath {
  const result = posix.normalize(path);
  return result.length > 1 && result.endsWith('/')
    ? result.slice(0, -1)
    : result;
}

/** Whether the path is the folder or inside it; the folder '' is the root. */
export function inside(path: RelativePath, folder: RelativePath): boolean {
  return folder === '' || path === folder || path.startsWith(`${folder}/`);
}
