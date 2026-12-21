import {
  type Tree,
  applyChangesToString,
  formatFiles,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

import { FileRewrite } from './file-rewrite.ts';
import { ImportAdder } from './import-adder.ts';
import {
  type ManifestDependencies,
  addDependencies,
} from './manifest-dependencies.ts';

const SOURCE = /\.[cm]?tsx?$/;

/** A migration that rewrites the TypeScript files of a repo. */
export interface TypeScriptRewrite<Name extends string> {
  /** The name of the migration, which starts each of its next steps. */
  readonly name: string;
  /** The modules a file names when it has something to rewrite. */
  readonly reads: Iterable<string>;
  /** The module that exports each name the new code can import. */
  readonly imports: Readonly<Record<Name, string>>;
  /** The exports each module no longer has: an import of one goes when the file no longer reads it. */
  readonly removed: ReadonlyMap<string, ReadonlySet<string>>;
  readonly dependencies: ManifestDependencies;
  /** Records the rewrites of one file. */
  rewrite(file: FileRewrite<Name>): void;
}

/**
 * Runs `migration` on each TypeScript file of the repo that Git does not
 * ignore, outside node_modules and dist, that names a module it reads: the
 * rewrites of the file, then its imports, each name imported under an alias
 * a next step. The manifests of the rewritten files then get the packages
 * their new code imports, and the changed files are formatted. It returns the
 * next steps for `nx migrate` to print, file by file in the order of the walk,
 * then those of the manifests.
 */
export async function rewriteTypeScript<Name extends string>(
  tree: Tree,
  migration: TypeScriptRewrite<Name>,
): Promise<{ nextSteps: string[] }> {
  const reads = [...migration.reads];
  const nextSteps: string[] = [];
  const importers = new Map<string, ReadonlySet<string>>();
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!SOURCE.test(path)) return;
    if (
      path.split('/').some((part) => part === 'node_modules' || part === 'dist')
    )
      return;
    const before = tree.read(path, 'utf8');
    if (before === null) return;
    if (!reads.some((module) => before.includes(module))) return;
    const after = rewriteFile(migration, path, before);
    nextSteps.push(...after.nextSteps);
    if (after.text === before) return;
    tree.write(path, after.text);
    const { onto, alongside } = migration.dependencies;
    const packages = new Set(
      [onto, ...alongside].filter((added) =>
        after.modules.some(
          (module) => module === added || module.startsWith(`${added}/`),
        ),
      ),
    );
    if (packages.size > 0) importers.set(path, packages);
  });
  nextSteps.push(
    ...addDependencies(tree, migration.name, migration.dependencies, importers),
  );
  await formatFiles(tree);
  return { nextSteps };
}

/**
 * The file after the rewrites, the modules its new code imports, and its next
 * steps: those of the rewrites, then each name imported under an alias.
 */
function rewriteFile<Name extends string>(
  migration: TypeScriptRewrite<Name>,
  path: string,
  before: string,
): { text: string; modules: readonly string[]; nextSteps: readonly string[] } {
  const source = ts.createSourceFile(
    path,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const imports = new ImportAdder(source, migration.imports, migration.removed);
  const file = new FileRewrite(migration.name, path, source, imports);
  migration.rewrite(file);
  if (file.changes.length === 0)
    return { text: before, modules: [], nextSteps: file.nextSteps };
  const moved = applyChangesToString(before, file.changes);
  const next = ts.createSourceFile(path, moved, ts.ScriptTarget.Latest, true);
  const aliases = imports
    .aliases()
    .map(
      ({ name, module, alias }) =>
        `${migration.name}: ${path} imports ${name} of '${module}' as ${alias}, since the file names ${name} already`,
    );
  return {
    text: applyChangesToString(moved, imports.changes(next)),
    modules: imports.modules(),
    nextSteps: [...file.nextSteps, ...aliases],
  };
}
