import type { Tree } from '@nx/devkit';

/**
 * Replaces the first `marker` of the file with `replacement`. A file that has
 * no `marker` stops the generator, which says that it cannot do `purpose`.
 */
export function insertAt(
  tree: Tree,
  path: string,
  marker: string,
  replacement: string,
  purpose: string,
): void {
  const content = tree.read(path, 'utf-8');
  if (!content?.includes(marker)) {
    throw new Error(
      `${path} has no ${JSON.stringify(marker)}, so the generator cannot ${purpose}.`,
    );
  }
  tree.write(path, content.replace(marker, replacement));
}
