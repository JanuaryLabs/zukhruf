import { type Tree, parseJson, readJson, writeJson } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';

import initGenerator from '../generators/init/generator.ts';

/**
 * The virtual Tree of a new workspace for an app generator test: the root
 * package `name`, no formatter config and no root files of the standard. The
 * app generators run `init`, which writes them.
 */
export function generatorTree(name = '@acme/source'): Tree {
  const tree = createTreeWithEmptyWorkspace({ formatter: 'none' });
  tree.delete('tsconfig.base.json');
  writeJson(tree, 'package.json', {
    name,
    dependencies: {},
    devDependencies: {},
  });
  return tree;
}

/**
 * The Tree of a workspace as today's `init` writes it: the start of a
 * migration test, which then rolls one file back to an older state.
 */
export async function initializedTree(): Promise<Tree> {
  const tree = generatorTree();
  await initGenerator(tree);
  return tree;
}

/** The names of each root dependency and devDependency. */
export function rootPackageNames(tree: Tree): string[] {
  const { dependencies, devDependencies } = readJson<{
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }>(tree, 'package.json');
  return [
    ...Object.keys(dependencies ?? {}),
    ...Object.keys(devDependencies ?? {}),
  ];
}

/** Each change of the Tree, by path, with its content. */
export function changes(tree: Tree): Map<string, string | undefined> {
  return new Map(
    tree
      .listChanges()
      .map((change) => [change.path, change.content?.toString()]),
  );
}

/**
 * Each file of the Tree by path, a JSON file with no layout. After react-app,
 * .prettierrc names prettier-plugin-tailwindcss, which this repo does not
 * install, so formatFiles leaves the JSON that a generator writes unformatted.
 */
export function fileContents(tree: Tree): Map<string, string | undefined> {
  return new Map(
    [...changes(tree)].map(([path, content]) => [
      path,
      content !== undefined && path.endsWith('.json')
        ? JSON.stringify(parseJson(content))
        : content,
    ]),
  );
}

/** The file that a generator wrote at `path`. */
export function generatedFile(tree: Tree, path: string): string {
  const content = tree.read(path, 'utf-8');
  if (content === null) throw new Error(`No generator wrote ${path}`);
  return content;
}
