import { glob, readFile } from 'node:fs/promises';
import { dirname, join, matchesGlob } from 'node:path';

// The folders of the workspace packages that the `workspaces` field of the
// root package.json in `folder` names, relative to `folder`.
export async function workspaceFolders(folder: string): Promise<string[]> {
  const manifest: unknown = JSON.parse(
    await readFile(join(folder, 'package.json'), 'utf8'),
  );
  const field =
    typeof manifest === 'object' &&
    manifest !== null &&
    'workspaces' in manifest
      ? manifest.workspaces
      : [];
  const patterns =
    typeof field === 'object' && field !== null && 'packages' in field
      ? field.packages
      : field;
  if (
    !Array.isArray(patterns) ||
    !patterns.every((pattern) => typeof pattern === 'string')
  )
    return [];
  const { included, excluded } = readPatterns(patterns);
  const folders = new Set<string>();
  for await (const path of glob(
    included.map((pattern) => `${pattern}/package.json`),
    {
      cwd: folder,
      exclude: (path) => path.split(/[\\/]/).includes('node_modules'),
    },
  )) {
    const found = dirname(path);
    // With the slash, `!packages/a/**` excludes packages/a too.
    if (
      !excluded.some(
        (pattern) =>
          matchesGlob(found, pattern) || matchesGlob(`${found}/`, pattern),
      )
    )
      folders.add(found);
  }
  return [...folders];
}

// The `workspaces` patterns as npm reads them (@npmcli/map-workspaces 6.0.1,
// lib/index.js:8-51, 114-117): an odd number of `!` excludes, a later pattern
// that an exclusion matches cancels that exclusion, and an exclusion that
// matches the text of a pattern removes the pattern. npm's loop skips the
// exclusion after each one that it cancels, and so does this one: `entries()`
// reads the array while `splice` shortens it.
function readPatterns(patterns: readonly string[]) {
  const included: string[] = [];
  const excluded: string[] = [];
  for (const pattern of patterns) {
    const unmarked = pattern.replace(/^!+/, '');
    const path = unmarked.replace(/^\.?\/+/, '');
    if ((pattern.length - unmarked.length) % 2 === 1) excluded.push(path);
    else {
      for (const [index, exclusion] of excluded.entries())
        if (matchesGlob(path, exclusion)) excluded.splice(index, 1);
      included.push(path);
    }
  }
  return {
    included: included.filter(
      (path) => !excluded.some((exclusion) => matchesGlob(path, exclusion)),
    ),
    excluded,
  };
}
