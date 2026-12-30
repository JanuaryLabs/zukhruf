import {
  type Tree,
  formatFiles,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';

import {
  documentStep,
  manifests,
  replaceDependency,
  rewriteSources,
} from '../moved-package.ts';
import { hasPlugin, manifestsAbove } from '../workspace.ts';

const name = 'move-testing-to-testrig';

const FROM = '@zukhruf/testing';

/** The import that takes the place of each entry of @zukhruf/testing. */
const ENTRIES: ReadonlyMap<string, string> = new Map([
  ['async', '@testrig/eventually'],
  ['bigquery', '@testrig/bigquery'],
  ['clickhouse', '@testrig/clickhouse'],
  ['clock', '@testrig/clock'],
  ['docker', '@testrig/containers'],
  ['duckdb', '@testrig/duckdb'],
  ['mariadb', '@testrig/mysql/mariadb'],
  ['msw', '@testrig/msw'],
  ['mysql', '@testrig/mysql'],
  ['oidc', '@testrig/oidc'],
  ['postgres', '@testrig/postgres'],
  ['preload', '@testrig/not-installed'],
  ['promptfoo', '@testrig/promptfoo'],
  ['sqlite', '@testrig/sqlite'],
  ['sqlserver', '@testrig/sqlserver'],
  ['streams', '@testrig/streams'],
  ['typescript', '@testrig/typescript'],
]);

/** The first release that has all of them: testrig releases its packages at one version. */
const VERSION = '0.1.4';

const NAMED = /@zukhruf\/testing\/([a-z-]+)(?![\w-])/g;

/** Each folder that a compose file builds an image from, in the old package and in the new one. */
const IMAGES: ReadonlyMap<string, string> = new Map([
  [
    '@zukhruf/testing/dist/oidc/issuer.image',
    '@testrig/oidc/dist/issuer.image',
  ],
  [
    '@zukhruf/testing/dist/databases/sqlserver-full-text-search.image',
    '@testrig/sqlserver/dist/sqlserver-full-text-search.image',
  ],
]);

/** The function of `/async` that no package has: it had a time limit of its own. */
const RETRY = /\bretryUntilReady\b/;

/**
 * #9618: @zukhruf/testing is one @testrig package for each of its entries. A
 * source file gets the new name wherever it writes the old one, and a manifest
 * gets the packages that the files of its project import in place of the old
 * one: a project whose files import none only loses it. A YAML file that builds
 * an image from the package gets the new folder, and the nearest manifest the
 * package. A file that reads
 * `retryUntilReady` is a next step, since `waitFor` takes the signal of the
 * test in place of a time limit.
 */
export default async function moveTestingToTestrig(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const used = new Map(
    manifests(tree)
      .filter((path) => declares(tree, path))
      .map((path) => [path, new Set<string>()]),
  );
  /** The packages of the project of `file`: the nearest one that declares the old package. */
  const declaringAbove = (file: string) => {
    const manifest = manifestsAbove(tree, file).find((each) => used.has(each));
    return manifest === undefined ? undefined : used.get(manifest);
  };
  const retrying: string[] = [];
  rewriteSources(tree, (text, path) => {
    const after = text.replaceAll(NAMED, (old, entry: string) => {
      const moved = ENTRIES.get(entry);
      if (moved === undefined) return old;
      declaringAbove(path)?.add(packageName(moved));
      return moved;
    });
    if (after !== text && RETRY.test(text)) retrying.push(path);
    return after;
  });
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!/\.ya?ml$/.test(path)) return;
    const before = tree.read(path, 'utf8') ?? '';
    let after = before;
    for (const [folder, moved] of IMAGES) {
      if (!before.includes(folder)) continue;
      after = after.replaceAll(folder, moved);
      declaringAbove(path)?.add(packageName(moved));
    }
    if (after !== before) tree.write(path, after);
  });
  // migrate:check of the prisma area takes a database from the package that the
  // root declares, where @zukhruf/nx is installed. No file of the repo imports it.
  if (hasPlugin(tree, '@zukhruf/nx/prisma'))
    used.get('package.json')?.add('@testrig/postgres');
  for (const [path, packages] of used)
    replaceDependency(
      tree,
      path,
      FROM,
      Object.fromEntries([...packages].map((each) => [each, VERSION])),
    );
  const nextSteps = [
    ...(retrying.length === 0
      ? []
      : [
          `${name}: retryUntilReady is gone; in these files, use waitFor(check, { signal: t.signal }) of @testrig/eventually, or poll of @zukhruf/async outside a test: ${retrying.toSorted().join(', ')}`,
        ]),
    ...documentStep(tree, name, FROM, 'one @testrig package for each entry'),
  ];
  await formatFiles(tree);
  return { nextSteps };
}

function declares(tree: Tree, path: string): boolean {
  return Object.values(readJson<Record<string, unknown>>(tree, path)).some(
    (section) =>
      typeof section === 'object' && section !== null && FROM in section,
  );
}

/** The npm name of an import: its scope and its first word. */
function packageName(specifier: string): string {
  return specifier.split('/').slice(0, 2).join('/');
}
