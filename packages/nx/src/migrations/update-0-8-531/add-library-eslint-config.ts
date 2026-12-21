import {
  type Tree,
  getProjects,
  joinPathFragments,
  offsetFromRoot,
  parseJson,
} from '@nx/devkit';
import * as ts from 'typescript';

import { eslintConfig } from '../../generators/library/files.ts';

const NAME = 'add-library-eslint-config';
const ESLINT_CONFIG = /^eslint\.config\.[cm]?[jt]s$/;
const ROOT_CONFIG = 'eslint.config.mjs';
const EXPORT = 'modernNodeRecommended';

interface ProjectJson {
  projectType?: string;
}

interface Tsconfig {
  compilerOptions?: { lib?: string[]; jsx?: string };
}

/**
 * The library generator writes the library's own eslint.config.mjs, which
 * spreads `modernNodeRecommended` of the root config: the root applies Modern
 * Node to config files only, so before 0.8.531 no rule of it reached a
 * library's source. Each project that the library generator made, found by
 * the files it leaves (a `project.json` with `projectType: library` beside a
 * `tsconfig.lib.json`), gets that file when it has no eslint config of its
 * own. A `tsconfig.lib.json` that names the DOM or JSX compiles browser code,
 * which Modern Node must not reach, so that project gets none. A root config
 * that exports no `modernNodeRecommended` lost the shape of `init`: nothing is
 * written, and the step to take by hand is a next step. A second run writes
 * nothing.
 */
export default function addLibraryEslintConfig(tree: Tree): {
  nextSteps: string[];
} {
  const libraries = [...getProjects(tree).values()]
    .map((project) => project.root)
    .filter((root) => isNodeLibraryWithNoLintConfig(tree, root))
    .toSorted();
  if (libraries.length === 0) return { nextSteps: [] };
  if (!exportsModernNode(tree.read(ROOT_CONFIG, 'utf-8')))
    return {
      nextSteps: [
        `${NAME}: ${ROOT_CONFIG} exports no ${EXPORT}, so no Node library gets an eslint.config.mjs (${libraries.join(', ')}); export it as init writes it, or give each Node library Modern Node by hand`,
      ],
    };
  return {
    nextSteps: libraries.map((root) => {
      const path = joinPathFragments(root, 'eslint.config.mjs');
      tree.write(path, eslintConfig(offsetFromRoot(root)));
      return `${NAME}: ${path} spreads ${EXPORT} of the root config`;
    }),
  };
}

function isNodeLibraryWithNoLintConfig(tree: Tree, root: string): boolean {
  const project = readJsonFile<ProjectJson>(tree, root, 'project.json');
  const tsconfig = readJsonFile<Tsconfig>(tree, root, 'tsconfig.lib.json');
  if (project?.projectType !== 'library' || tsconfig === undefined) {
    return false;
  }
  const { lib = [], jsx } = tsconfig.compilerOptions ?? {};
  const browser =
    jsx !== undefined || lib.some((entry) => /^dom\b/i.test(entry));
  return (
    !browser && !tree.children(root).some((name) => ESLINT_CONFIG.test(name))
  );
}

function readJsonFile<T extends object>(
  tree: Tree,
  root: string,
  file: string,
): T | undefined {
  const text = tree.read(joinPathFragments(root, file), 'utf-8');
  return text === null ? undefined : parseJson<T>(text);
}

/** Whether the root config exports `modernNodeRecommended`, as init writes it. */
function exportsModernNode(text: string | null): boolean {
  if (text === null) return false;
  const source = ts.createSourceFile(
    ROOT_CONFIG,
    text,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  return source.statements.some(exportsModernNodeStatement);
}

function exportsModernNodeStatement(statement: ts.Statement): boolean {
  if (ts.isVariableStatement(statement)) {
    const exported =
      statement.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      ) === true;
    return (
      exported &&
      statement.declarationList.declarations.some(
        (declaration) =>
          ts.isIdentifier(declaration.name) && declaration.name.text === EXPORT,
      )
    );
  }
  if (ts.isExportDeclaration(statement)) {
    const clause = statement.exportClause;
    return (
      clause !== undefined &&
      ts.isNamedExports(clause) &&
      clause.elements.some((element) => element.name.text === EXPORT)
    );
  }
  return false;
}
