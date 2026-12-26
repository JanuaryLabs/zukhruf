import { posix } from 'node:path';

import { ChangeType, type Tree, getProjects } from '@nx/devkit';
import * as ts from 'typescript';

import { nearestRoot } from '../../project-roots.ts';
import type { FileRewrite } from '../typescript-rewrite/file-rewrite.ts';
import { rewriteTypeScript } from '../typescript-rewrite/rewrite-typescript.ts';
import {
  importBindings,
  loadedModule,
  moduleName,
} from '../typescript-rewrite/syntax.ts';

const name = 'add-clock-to-node-postgres-queryable';

const SQL = '@zukhruf/sql';
const PG = '@zukhruf/sql/pg';
const QUERYABLE = 'NodePostgresQueryable';

/**
 * The files of a library that it does not ship, which run as programs of
 * their own: the files that the `island/no-ambient-time` rule of
 * @zukhruf/eslint leaves out.
 */
const NOT_SHIPPED = [
  '**/*.{test,spec}.*',
  '**/type-tests/**',
  '**/src/testing/**',
  '**/scripts/**',
  '**/*.config.*',
  '**/eval/**',
  '**/bench/**',
  '**/e2e/**',
  '**/*.image/**',
];

const GLOBAL_CLOCK = 'pass globalThis as the clock after the pool';
const CALLER_CLOCK =
  'take a Clock of @zukhruf/async from the caller and pass it after the pool, never globalThis (zukhruf root ADR 0004)';

/** Whose clock the code of a file gives: `why` says why a file that does not run as a program gets no edit. */
type Owner =
  | { readonly kind: 'program'; readonly step: string }
  | { readonly kind: 'caller'; readonly step: string; readonly why: string };

/**
 * NodePostgresQueryable of @zukhruf/sql/pg takes the clock that its waits run
 * on as a required second argument (#7969). In each TypeScript file of the
 * repo, `new NodePostgresQueryable(pool)`, also under an import alias, becomes
 * `new NodePostgresQueryable(pool, globalThis)` where the code runs as a
 * program: in an app, in a file of no project, and in a file that a library
 * does not ship, such as a test. The shipped code of a library stays, since it
 * takes the clock from its caller (zukhruf root ADR 0004), and so does code of
 * a project that declares no projectType. What this cannot prove (a spread
 * argument, a subclass, a namespace import, import(), a re-export, the class
 * as a value, a file that binds globalThis or the name of the class again)
 * stays too. Each change, and each use that stays, is a next step with its
 * file and its line.
 */
export default async function addClockToNodePostgresQueryable(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const projects = new Projects(tree);
  return rewriteTypeScript<never>(tree, {
    name,
    reads: [PG],
    imports: {},
    removed: new Map(),
    dependencies: { rangeOf: [SQL], onto: SQL, alongside: [] },
    rewrite: (file) => {
      rewrite(file, projects.owner(file.path));
    },
  });
}

/** The projects of the workspace, by their roots. */
class Projects {
  readonly #types: ReadonlyMap<string, string | undefined>;
  readonly #roots: ReadonlySet<string>;

  constructor(tree: Tree) {
    this.#types = new Map(
      [...getProjects(tree).values()].map(({ root, projectType }) => [
        root,
        projectType,
      ]),
    );
    this.#roots = new Set(this.#types.keys());
  }

  owner(path: string): Owner {
    const root = nearestRoot(this.#roots, posix.dirname(path));
    if (
      root === undefined ||
      this.#types.get(root) === 'application' ||
      NOT_SHIPPED.some((glob) => posix.matchesGlob(path, glob))
    )
      return { kind: 'program', step: GLOBAL_CLOCK };
    if (this.#types.get(root) === 'library')
      return {
        kind: 'caller',
        step: CALLER_CLOCK,
        why: `is shipped code of the library ${root}`,
      };
    return {
      kind: 'caller',
      step: `${GLOBAL_CLOCK} if ${root} is an app, else ${CALLER_CLOCK}`,
      why: `is in ${root}, which declares no projectType`,
    };
  }
}

function rewrite(file: FileRewrite<never>, owner: Owner): void {
  const classes = importBindings(
    file.source,
    new Map([[PG, new Set([QUERYABLE])]]),
  );
  const bound = localBindings(file.source);
  const isClass = (node: ts.Node): node is ts.Identifier =>
    ts.isIdentifier(node) && classes.has(node.text);

  const construct = (node: ts.NewExpression, local: string): void => {
    const given = node.arguments ?? [];
    if (given.some(ts.isSpreadElement)) {
      file.byHand(node, `new ${local}(…) takes a spread argument`, owner.step);
      return;
    }
    file.handled.add(node.expression);
    const [pool] = given;
    if (pool === undefined || given.length > 1) return;
    if (owner.kind === 'caller') {
      file.byHand(
        node,
        `new ${local}(…) has no clock and ${owner.why}`,
        owner.step,
      );
      return;
    }
    const again = ['globalThis', local].find((each) => bound.has(each));
    if (again !== undefined) {
      file.byHand(
        node,
        `new ${local}(…) has no clock, and the file binds ${again} itself`,
        owner.step,
      );
      return;
    }
    file.changes.push({
      type: ChangeType.Insert,
      index: pool.getEnd(),
      text: ', globalThis',
    });
    file.nextStep(node, `passes globalThis to new ${local}(…) as its clock`);
  };

  const extend = (node: ts.ClassLikeDeclaration): void => {
    const parent = node.heritageClauses?.find(
      ({ token }) => token === ts.SyntaxKind.ExtendsKeyword,
    )?.types[0];
    if (parent === undefined || !isClass(parent.expression)) return;
    const local = parent.expression.text;
    const constructor = node.members.find(
      (member) =>
        ts.isConstructorDeclaration(member) && member.body !== undefined,
    );
    if (constructor === undefined) {
      file.byHand(
        parent,
        `a subclass takes the arguments of ${local}, which needs a clock now`,
        `where the subclass is built, ${owner.step}`,
      );
      return;
    }
    for (const call of superCalls(constructor))
      if (
        call.arguments.length !== 2 ||
        call.arguments.some(ts.isSpreadElement)
      )
        file.byHand(call, `super(…) of ${local} has no clock`, owner.step);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (
        moduleName(node) === PG &&
        clause?.phaseModifier !== ts.SyntaxKind.TypeKeyword &&
        clause?.namedBindings !== undefined &&
        ts.isNamespaceImport(clause.namedBindings)
      )
        file.byHand(
          node,
          `imports '${PG}' as a namespace`,
          `where the file builds ${QUERYABLE}, ${owner.step}`,
        );
      return;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      if (loadedModule(node) === PG && exportsClass(node))
        file.byHand(
          node,
          `re-exports ${QUERYABLE} of '${PG}'`,
          `where a module builds it through this file, ${owner.step}`,
        );
      return;
    }
    if (ts.isCallExpression(node) && loadedModule(node) === PG)
      file.byHand(
        node,
        `loads '${PG}' with import()`,
        `where the file builds ${QUERYABLE}, ${owner.step}`,
      );
    if (ts.isNewExpression(node) && isClass(node.expression))
      construct(node, node.expression.text);
    if (ts.isClassLike(node)) extend(node);
    if (isClass(node) && !file.handled.has(node) && readsValue(node))
      file.byHand(
        node,
        `reads ${node.text} as a value`,
        `where that value is built, ${owner.step}`,
      );
    ts.forEachChild(node, visit);
  };
  visit(file.source);
}

/** Each `super(…)` of a constructor, but not those of a class inside it. */
function superCalls(constructor: ts.Node): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isClassLike(node)) return;
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.SuperKeyword
    )
      calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(constructor);
  return calls;
}

/** Whether `export … from` gives the class to other modules, as a value. */
function exportsClass({
  exportClause,
  isTypeOnly,
}: ts.ExportDeclaration): boolean {
  if (isTypeOnly) return false;
  return (
    exportClause === undefined ||
    ts.isNamespaceExport(exportClause) ||
    exportClause.elements.some(
      (element) =>
        !element.isTypeOnly &&
        (element.propertyName ?? element.name).text === QUERYABLE,
    )
  );
}

/** The names that a file binds in any scope, without those of its named imports. */
function localBindings(source: ts.SourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isBindingElement(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isClassLike(node) ||
        ts.isEnumDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name)
    )
      names.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

/** Whether an identifier reads a value that can be built later: not a name, a type or the right side of instanceof. */
function readsValue(node: ts.Identifier): boolean {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  if (ts.isExportSpecifier(parent))
    return (
      !parent.isTypeOnly &&
      !parent.parent.parent.isTypeOnly &&
      (parent.propertyName ?? parent.name) === node
    );
  if ('name' in parent && parent.name === node) return false;
  if (ts.isBindingElement(parent)) return parent.initializer === node;
  if (ts.isBinaryExpression(parent))
    return parent.operatorToken.kind !== ts.SyntaxKind.InstanceOfKeyword;
  return !ts.isTypeNode(parent) && !ts.isQualifiedName(parent);
}
