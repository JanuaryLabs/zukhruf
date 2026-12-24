import { posix } from 'node:path';

import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  readJson,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

import { appPackageVersions } from '../../generators/versions.ts';
import { updateJsonIfChanged } from '../workspace.ts';

const name = 'use-eslint-tailwind-export';

const ESLINT_CONFIG = /^eslint\.config\.[cm]?[jt]s$/;
const COMMONJS = /\.c[jt]s$/;
const SUBPATH = '@zukhruf/eslint/tailwind';
const PLUGIN = 'eslint-plugin-better-tailwindcss';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/**
 * #6226: @zukhruf/eslint moved its Tailwind config from `configs['tailwind']`
 * of the main entry to the export `@zukhruf/eslint/tailwind`, which loads
 * eslint-plugin-better-tailwindcss, its optional peer. In each eslint.config
 * of the repo, `configs['tailwind']` and `configs.tailwind` of the default
 * import of `@zukhruf/eslint`, and `'zukhruf/tailwind'` in an `extends` array,
 * become the default import of the export; a default import of
 * `@zukhruf/eslint` that nothing reads then is removed. Each package.json that
 * declares @zukhruf/eslint gets the peer in devDependencies, at the version the
 * generators install. Each change is a next step.
 */
export default async function useEslintTailwindExport(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  const moved: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!ESLINT_CONFIG.test(posix.basename(path))) return;
    const before = tree.read(path, 'utf8');
    if (before === null) return;
    const { reads, edits } = rewrites(path, before);
    if (reads.length === 0) return;
    if (COMMONJS.test(path)) {
      nextSteps.push(
        `${name}: ${path} is CommonJS: import ${SUBPATH} and spread it in place of ${reads.map(({ from }) => from).join(', ')} by hand`,
      );
      return;
    }
    tree.write(
      path,
      applyChangesToString(
        before,
        edits.flatMap(({ start, from, to }): StringChange[] => [
          { type: ChangeType.Delete, start, length: from.length },
          { type: ChangeType.Insert, index: start, text: to },
        ]),
      ),
    );
    for (const { line, from, to } of edits) {
      nextSteps.push(
        `${name}: ${path}:${line} ${JSON.stringify(from)} -> ${JSON.stringify(to)}`,
      );
    }
    moved.push(path);
  });
  if (moved.length > 0) addPeer(tree, nextSteps);
  await formatFiles(tree);
  return { nextSteps };
}

function addPeer(tree: Tree, nextSteps: string[]): void {
  const version = appPackageVersions[PLUGIN];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (posix.basename(path) !== 'package.json') return;
    updateJsonIfChanged(
      tree,
      path,
      readJson<Manifest>(tree, path),
      (manifest) => {
        const declared = {
          ...manifest.dependencies,
          ...manifest.devDependencies,
        };
        if (!('@zukhruf/eslint' in declared) || PLUGIN in declared) return;
        manifest.devDependencies = {
          ...manifest.devDependencies,
          [PLUGIN]: version,
        };
        nextSteps.push(
          `${name}: ${path} devDependencies ${PLUGIN} ${version}; run npm install`,
        );
      },
    );
  });
}

/** One replacement: the text at `start` (on 1-based `line`) and what replaces it. */
interface Edit {
  start: number;
  line: number;
  from: string;
  to: string;
}

/**
 * `reads`: each read of the Tailwind config, replaced by the export's local
 * name. `edits`: those, and the edits of the imports that they need.
 */
function rewrites(
  path: string,
  text: string,
): { reads: readonly Edit[]; edits: readonly Edit[] } {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const plugin = defaultImportOf(source, '@zukhruf/eslint');
  const imported = defaultImportOf(source, SUBPATH);
  const local =
    imported?.name.text ??
    (declares(source, 'tailwind') ? 'zukhrufTailwind' : 'tailwind');
  const edits: Edit[] = [];
  const replaced: ts.Node[] = [];
  const edit = (start: number, from: string, to: string) => {
    edits.push({
      start,
      line: source.getLineAndCharacterOfPosition(start).line + 1,
      from,
      to,
    });
  };
  const visit = (node: ts.Node): void => {
    if (plugin !== undefined && isTailwindConfigAccess(node, plugin.name)) {
      replaced.push(node);
      edit(node.getStart(source), node.getText(source), local);
      return;
    }
    if (isExtendsArray(node)) {
      for (const element of node.elements) {
        if (isText(element) && element.text === 'zukhruf/tailwind') {
          edit(element.getStart(source), element.getText(source), local);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const reads = [...edits];
  if (reads.length === 0) return { reads, edits };

  const unread =
    plugin !== undefined && !readsElsewhere(source, plugin, replaced)
      ? plugin
      : undefined;
  const importLine = `import ${local} from '${SUBPATH}';`;
  const statement = unread?.declaration;
  if (unread !== undefined && statement?.importClause?.namedBindings) {
    // `kit, { named }`: the default name goes, the named bindings stay.
    const start = unread.name.getStart(source);
    const end = statement.importClause.namedBindings.getStart(source);
    edit(start, source.text.slice(start, end), '');
  } else if (statement !== undefined) {
    const start = statement.getStart(source);
    const end = statement.getEnd();
    if (imported === undefined) {
      edit(start, source.text.slice(start, end), importLine);
      return { reads, edits };
    }
    const newline = source.text[end] === '\n' ? 1 : 0;
    edit(start, source.text.slice(start, end + newline), '');
  }
  if (imported === undefined) {
    const last = source.statements.findLast(ts.isImportDeclaration);
    if (last === undefined) {
      edit(0, '', `${importLine}\n`);
    } else {
      edit(last.getEnd(), '', `\n${importLine}`);
    }
  }
  return { reads, edits };
}

/** The default import of `module`: its local name and its declaration. */
function defaultImportOf(
  source: ts.SourceFile,
  module: string,
): { name: ts.Identifier; declaration: ts.ImportDeclaration } | undefined {
  for (const statement of source.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === module &&
      statement.importClause?.name !== undefined
    ) {
      return { name: statement.importClause.name, declaration: statement };
    }
  }
  return undefined;
}

/** Whether the file binds `name`: an import, a variable, a function, a class or a parameter. */
function declares(source: ts.SourceFile, name: string): boolean {
  const binds = (node: ts.Node): boolean => {
    const { parent } = node;
    return (
      ts.isIdentifier(node) &&
      node.text === name &&
      (ts.isImportClause(parent) ||
        ts.isImportSpecifier(parent) ||
        ts.isNamespaceImport(parent) ||
        ts.isVariableDeclaration(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isClassDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isBindingElement(parent)) &&
      parent.name === node
    );
  };
  const visit = (node: ts.Node): boolean =>
    binds(node) || (ts.forEachChild(node, visit) ?? false);
  return visit(source);
}

/** Whether the plugin's name is read outside its import and the replaced accesses. */
function readsElsewhere(
  source: ts.SourceFile,
  plugin: { name: ts.Identifier },
  replaced: readonly ts.Node[],
): boolean {
  const visit = (node: ts.Node): boolean => {
    if (node === plugin.name || replaced.includes(node)) return false;
    if (ts.isIdentifier(node) && node.text === plugin.name.text) return true;
    return ts.forEachChild(node, visit) ?? false;
  };
  return visit(source);
}

/** `plugin.configs.tailwind`, `plugin.configs['tailwind']` or `plugin.configs["tailwind"]`. */
function isTailwindConfigAccess(node: ts.Node, plugin: ts.Identifier): boolean {
  const configs = tailwindOf(node);
  return (
    configs !== undefined &&
    ts.isPropertyAccessExpression(configs) &&
    configs.name.text === 'configs' &&
    ts.isIdentifier(configs.expression) &&
    configs.expression.text === plugin.text
  );
}

/** `x` of `x.tailwind` or `x['tailwind']`. */
function tailwindOf(node: ts.Node): ts.Expression | undefined {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === 'tailwind' ? node.expression : undefined;
  }
  if (
    ts.isElementAccessExpression(node) &&
    isText(node.argumentExpression) &&
    node.argumentExpression.text === 'tailwind'
  ) {
    return node.expression;
  }
  return undefined;
}

/** The value of `extends: [...]` or `'extends': [...]`. */
function isExtendsArray(node: ts.Node): node is ts.ArrayLiteralExpression {
  if (!ts.isArrayLiteralExpression(node)) return false;
  const { parent } = node;
  if (!ts.isPropertyAssignment(parent) || parent.initializer !== node) {
    return false;
  }
  const key = parent.name;
  return (ts.isIdentifier(key) || isText(key)) && key.text === 'extends';
}

function isText(
  node: ts.Node,
): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}
