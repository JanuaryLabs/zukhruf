import {
  type Tree,
  formatFiles,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';

import { parsePin } from './pin.ts';
import { sourceFiles, updateJsonIfChanged } from './workspace.ts';

const DOCUMENT = /\.(?:mdx?|jsonc?|ya?ml)$/;

/** The plan that `nx migrate` writes for its run, with the description of each migration. */
const PLAN = 'migrations.json';

const sections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

type Manifest = Partial<
  Record<(typeof sections)[number], Record<string, string>>
>;

/** A package that has a new name with the same exports, from the version that it has there first. */
export interface MovedPackage {
  readonly from: string;
  readonly to: string;
  readonly version: string;
}

/**
 * Gives a package its new name wherever a source file writes it, also in a
 * comment and in a string, and in each manifest, where the pin keeps its
 * style. The documents that name it are one next step.
 */
export async function movePackage(
  tree: Tree,
  migration: string,
  { from, to, version }: MovedPackage,
): Promise<{ nextSteps: string[] }> {
  const named = new RegExp(`${RegExp.escape(from)}(?![\\w-])`, 'g');
  rewriteSources(tree, (text) => text.replaceAll(named, to));
  for (const path of manifests(tree))
    replaceDependency(tree, path, from, { [to]: version });
  await formatFiles(tree);
  return { nextSteps: documentStep(tree, migration, from, to) };
}

/** Writes each source file whose text `rewrite` changes, and gives their paths. */
export function rewriteSources(
  tree: Tree,
  rewrite: (text: string, path: string) => string,
): void {
  for (const path of sourceFiles(tree)) {
    const before = tree.read(path, 'utf8') ?? '';
    const after = rewrite(before, path);
    if (after !== before) tree.write(path, after);
  }
}

/** Each package.json that Git does not ignore. */
export function manifests(tree: Tree): string[] {
  const paths: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (path === 'package.json' || path.endsWith('/package.json'))
      paths.push(path);
  });
  return paths;
}

/**
 * In each section of the manifest that declares `from`, the packages of `to`
 * take its place at their versions, in the style of its pin and in the order
 * that npm writes. With no package in `to`, `from` only goes.
 */
export function replaceDependency(
  tree: Tree,
  path: string,
  from: string,
  to: Readonly<Record<string, string>>,
): void {
  updateJsonIfChanged(
    tree,
    path,
    readJson<Manifest>(tree, path),
    (manifest) => {
      for (const section of sections) {
        const { [from]: range, ...rest } = manifest[section] ?? {};
        if (range === undefined) continue;
        const operator = parsePin(range)?.operator ?? '^';
        const added = Object.entries(to).map(
          ([name, version]) => [name, `${operator}${version}`] as const,
        );
        manifest[section] = Object.fromEntries(
          [...added, ...Object.entries(rest)].toSorted(([a], [b]) =>
            a.localeCompare(b, 'en'),
          ),
        );
      }
    },
  );
}

/** One next step for the documents that name `from`: they stay, because a document can record the past. */
export function documentStep(
  tree: Tree,
  migration: string,
  from: string,
  now: string,
): string[] {
  const documents: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    const file = path.slice(path.lastIndexOf('/') + 1);
    if (path === PLAN || file === 'package-lock.json') return;
    if (!DOCUMENT.test(file)) return;
    if ((tree.read(path, 'utf8') ?? '').includes(from)) documents.push(path);
  });
  return documents.length === 0
    ? []
    : [
        `${migration}: these files still name ${from}, which is ${now} now; change each one that does not record the past: ${documents.toSorted().join(', ')}`,
      ];
}
