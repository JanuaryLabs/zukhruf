import { matchesGlob } from 'node:path';

import { TEST_EXTENSIONS } from '../files.ts';
import { relativeToWorkspace } from '../workspace/workspace-root.ts';

const TEST_FILE = new RegExp(
  String.raw`\.(test|spec)\.(${TEST_EXTENSIONS.join('|')})$`,
);

export function isTestFile(filename: string): boolean {
  return TEST_FILE.test(filename);
}

/** Whether `filename`, relative to its workspace, matches one of `globs`. */
export function matchesAnyGlob(
  filename: string,
  globs: readonly string[],
): boolean {
  const path = relativeToWorkspace(filename);
  return globs.some((glob) => matchesGlob(path, glob));
}
