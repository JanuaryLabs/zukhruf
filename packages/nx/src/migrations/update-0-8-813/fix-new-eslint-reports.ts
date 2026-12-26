import { join } from 'node:path';

import { type Tree, readJson, readJsonFile } from '@nx/devkit';
import * as ts from 'typescript';

import { rewriteTypeScript } from '../typescript-rewrite/rewrite-typescript.ts';
import { sourceFiles } from '../workspace.ts';
import { type Linted, type RuleId, hostLinter } from './host-linter.ts';
import { useShutdown } from './shutdown-rewrite.ts';

const name = 'fix-new-eslint-reports';

const ESLINT_PACKAGE = '@zukhruf/eslint';
const SHUTDOWN_PACKAGE = '@zukhruf/shutdown';

/** Folders of code that a tool wrote, also in a repo whose .gitignore does not name them. */
const WRITTEN_FOLDERS = new Set([
  'node_modules',
  'dist',
  'generated',
  '__generated__',
]);
const DECLARATIONS = /\.d\.[cm]?ts$/;
const WRITTEN = /@generated\b|\bdo not edit\b|\bauto-?generated\b/i;

/** The step to take by hand for what a rule still reports. */
const steps: Readonly<Record<RuleId, string>> = {
  'zukhruf/no-region-comment':
    'has a region marker that shares its comment or its line of JSX with other text; delete the marker by hand.',
  'modern-node/top-level-await':
    'starts main() and does not await it, in a shape that stays; await main() at the top level by hand.',
  'zukhruf/no-abort-only-signal-listener': `only aborts at a termination signal, so the process then ends with exit code 0, and it stays; give the work the signal of a Shutdown of ${SHUTDOWN_PACKAGE} by hand, in a \`const\` when the work goes on after the end of the scope.`,
  'zukhruf/require-http-exception-cause':
    'has an HTTPException with no cause; add by hand a cause with a code that the client can read.',
};

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/** A next step, and its line in the file after the migration. */
interface Step {
  readonly line: number;
  readonly text: string;
}

/**
 * #11279: fixes what four new rules of @zukhruf/eslint report in a repo whose
 * root declares it, and names the rest. The fixers of the installed rules
 * delete each region marker and await main(), so this holds no copy of them.
 * A controller that only termination signals abort becomes a Shutdown of
 * @zukhruf/shutdown. Then a next step, with the line of the finished file,
 * names what the rules still report, and each new catch block that reads a
 * member of the error.
 *
 * The rules get the text of the Tree and the path on the disk, and they read
 * each package.json from the disk. Nx writes the Tree of a migration to the
 * disk before the next migration runs, so the two are the same here.
 */
export default async function fixNewEslintReports(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const { dependencies, devDependencies } = readJson<Manifest>(
    tree,
    'package.json',
  );
  if (!(ESLINT_PACKAGE in { ...dependencies, ...devDependencies }))
    return { nextSteps: [] };
  const linter = hostLinter(tree.root);
  if (linter === undefined)
    return {
      nextSteps: [
        `${name}: nothing was checked, because the repo has not installed ESLint, typescript-eslint and ${ESLINT_PACKAGE} ${ownVersion()} or later, which has the rules that this migration runs; install them, then run it again.`,
      ],
    };

  const files = new Map<string, Linted>();
  for (const path of sourceFiles(tree)) {
    const text = tree.read(path, 'utf8') ?? '';
    if (isWritten(path, text)) continue;
    const linted = linter.lint(path, text);
    files.set(path, linted);
    if (linted.text !== text) tree.write(path, linted.text);
  }
  if (files.size === 0)
    return {
      nextSteps: [
        `${name}: nothing was checked, because the repo has no source file that Git does not ignore.`,
      ],
    };

  const { nextSteps } = await rewriteTypeScript<'Shutdown'>(tree, {
    name,
    reads: ['AbortController'],
    imports: { Shutdown: SHUTDOWN_PACKAGE },
    removed: new Map(),
    dependencies: { onto: SHUTDOWN_PACKAGE, releasedWith: ESLINT_PACKAGE },
    rewrite: (file) => {
      useShutdown(file, files.get(file.path)?.reports ?? []);
    },
  });

  for (const [path, before] of files) {
    const text = tree.read(path, 'utf8') ?? '';
    const after = text === before.text ? before : linter.lint(path, text);
    const found = [
      ...after.reports.map(({ rule, line }) => ({ line, text: steps[rule] })),
      ...(before.fixed.has('modern-node/top-level-await')
        ? catchSteps(path, text)
        : []),
    ].toSorted((a, b) => a.line - b.line);
    nextSteps.push(
      ...after.failures.map(
        ({ line, message }) =>
          `${name}: ${path}:${line} was not checked: ${message}`,
      ),
      ...found.map((step) => `${name}: ${path}:${step.line} ${step.text}`),
    );
  }
  return { nextSteps };
}

/** The release that brings this migration and the rules, by the entry of migrations.json. */
function ownVersion(): string {
  const { generators } = readJsonFile<{
    generators: Record<string, { version: string }>;
  }>(join(import.meta.dirname, '..', '..', '..', 'migrations.json'));
  const entry = generators[name];
  if (entry === undefined) throw new Error(`migrations.json has no ${name}`);
  return entry.version;
}

/** Whether a tool wrote the file, by its folder, its extension or its first comment. */
function isWritten(path: string, text: string): boolean {
  const start = ts.getShebang(text)?.length ?? 0;
  return (
    path.split('/').some((folder) => WRITTEN_FOLDERS.has(folder)) ||
    DECLARATIONS.test(path) ||
    (ts.getLeadingCommentRanges(text, start) ?? []).some(({ pos, end }) =>
      WRITTEN.test(text.slice(pos, end)),
    )
  );
}

/**
 * The first read of a member of the error in the catch block that the fixer
 * wrote, the last statement of the module: a handler of .catch() gets any, and
 * a catch block gets unknown. A read behind Error.isError() or an instanceof
 * is checked already, and JavaScript has no types.
 */
function catchSteps(path: string, text: string): Step[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const last = source.statements.at(-1);
  if (
    !/\.[cm]?tsx?$/.test(path) ||
    last === undefined ||
    !ts.isTryStatement(last)
  )
    return [];
  const binding = last.catchClause?.variableDeclaration;
  if (
    last.catchClause === undefined ||
    binding === undefined ||
    binding.type?.kind === ts.SyntaxKind.AnyKeyword
  )
    return [];
  const error = binding.name.getText(source);
  const checks = [`Error.isError(${error})`, `${error} instanceof `];
  const isChecked = (read: ts.Node): boolean =>
    ts.findAncestor(read, (ancestor) => {
      const test = conditionOf(ancestor)?.getText(source);
      return checks.some((check) => test?.includes(check) === true);
    }) !== undefined;
  const firstRead = (node: ts.Node): ts.Node | undefined =>
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === error &&
    !isChecked(node)
      ? node
      : ts.forEachChild(node, firstRead);
  const read = firstRead(last.catchClause.block);
  if (read === undefined) return [];
  return [
    {
      line:
        source.getLineAndCharacterOfPosition(read.getStart(source)).line + 1,
      text: `reads ${read.getText(source)} in its new catch block, where ${error} is unknown; check it first, with Error.isError(${error}), by hand.`,
    },
  ];
}

/** What `node` tests before it runs its other parts: of `a && b`, `a`. */
function conditionOf(node: ts.Node): ts.Expression | undefined {
  if (ts.isIfStatement(node)) return node.expression;
  if (ts.isConditionalExpression(node)) return node.condition;
  if (ts.isBinaryExpression(node)) return node.left;
  return undefined;
}
