import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

import {
  type Declaration,
  type Specifier,
  type UnfollowedUse,
  exportedName,
  quoted,
  readDeclaration,
  unfollowedUses,
} from '../typescript-rewrite/module-uses.ts';

const name = 'rename-mssql-classes';

const SOURCE = /\.[cm]?tsx?$/;

const MSSQL = '@zukhruf/sql/mssql';
const SQLSERVER = '@zukhruf/sql/sqlserver';

/** The classes of @zukhruf/sql/mssql, each with the name of its driver (sql ADR 0020, amended by #9192). */
const renamed: ReadonlyMap<string, string> = new Map([
  ['SqlServerDataSource', 'MssqlDataSource'],
  ['SqlServerTransaction', 'MssqlTransaction'],
]);

/** The type of @zukhruf/sql/mssql that is now a port of @zukhruf/sql/sqlserver. */
const MOVED = 'SqlServerConnection';

/** The names that @zukhruf/sql/mssql no longer exports. */
const old = [...renamed.keys(), MOVED];

const and = new Intl.ListFormat('en-GB', { type: 'conjunction' });
const or = new Intl.ListFormat('en-GB', { type: 'disjunction' });

/** A specifier of SqlServerConnection that moves to @zukhruf/sql/sqlserver. */
interface Move {
  readonly from: Declaration;
  readonly element: Specifier;
}

/**
 * The classes of @zukhruf/sql/mssql take the name of their driver, as those
 * of @zukhruf/sql/pg and @zukhruf/sql/postgres-js do, and the names they had
 * are now driver-free ports of @zukhruf/sql/sqlserver (sql ADR 0019 and 0020,
 * amended by #9192): SqlServerDataSource becomes MssqlDataSource,
 * SqlServerTransaction becomes MssqlTransaction, and the type
 * SqlServerConnection moves to @zukhruf/sql/sqlserver. In each TypeScript
 * file of the repo, an import of a class from @zukhruf/sql/mssql takes its
 * new name, and so does each use of the name it bound in the file; an alias
 * stays, and a re-export keeps the name that the file exported. An import or
 * a re-export of SqlServerConnection moves to @zukhruf/sql/sqlserver. A use
 * of @zukhruf/sql/mssql whose names this cannot know (import(), a type
 * import(), a namespace import, export *, a string, a declare module block, a
 * JSDoc @import, a reference directive) stays, and is a next step with its
 * file, its line and the step to take by hand. Each change is a next step.
 */
export default async function renameMssqlClasses(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!SOURCE.test(path)) return;
    if (path.split('/').includes('dist')) return;
    const before = tree.read(path, 'utf8');
    if (!before?.includes(MSSQL)) return;
    const after = renameFile(path, before, nextSteps);
    if (after !== before) tree.write(path, after);
  });
  await formatFiles(tree);
  return { nextSteps };
}

function renameFile(path: string, text: string, nextSteps: string[]): string {
  const source = ts.createSourceFile(
    `/${path}`,
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const lineAt = (start: number): string =>
    `${path}:${source.getLineAndCharacterOfPosition(start).line + 1}`;
  const where = (node: ts.Node): string => lineAt(node.getStart(source));
  for (const use of unfollowedUses(source, new Set([MSSQL])))
    for (const step of stepsByHand(use))
      nextSteps.push(`${name}: ${lineAt(use.start)} ${step}`);
  const declarations = source.statements.flatMap(
    (statement) => readDeclaration(statement) ?? [],
  );
  const checker = bindFile(source);
  const changes: StringChange[] = [];
  const replace = (node: ts.Node, replacement: string): void => {
    const start = node.getStart(source);
    changes.push(
      { type: ChangeType.Delete, start, length: node.getEnd() - start },
      { type: ChangeType.Insert, index: start, text: replacement },
    );
  };
  const moves: Move[] = [];
  for (const declaration of declarations) {
    if (declaration.module.text !== MSSQL) continue;
    for (const element of declaration.elements) {
      const imported = exportedName(element);
      if (imported === MOVED) {
        moves.push({ from: declaration, element });
        continue;
      }
      const to = renamed.get(imported);
      if (to === undefined) continue;
      if (element.propertyName !== undefined) {
        replace(element.propertyName, to);
        nextSteps.push(
          `${name}: ${where(element)} ${declaration.form === 'import' ? 'imports' : 're-exports'} ${to} as ${element.name.text} from '${MSSQL}' in place of ${imported}`,
        );
        continue;
      }
      if (!ts.isImportSpecifier(element)) {
        replace(element.name, `${to} as ${imported}`);
        nextSteps.push(
          `${name}: ${where(element)} re-exports ${to} of '${MSSQL}' as ${imported}, the name the file exported`,
        );
        continue;
      }
      const uses = findUses(checker, source, element.name);
      for (const use of uses) {
        const { parent } = use;
        if (ts.isShorthandPropertyAssignment(parent))
          replace(use, `${imported}: ${to}`);
        else if (
          ts.isExportSpecifier(parent) &&
          parent.propertyName === undefined
        )
          replace(use, `${to} as ${imported}`);
        else replace(use, to);
      }
      replace(element.name, to);
      let renamedUses = '';
      if (uses.length === 1)
        renamedUses = ', and renames its 1 use in the file';
      else if (uses.length > 1)
        renamedUses = `, and renames its ${uses.length} uses in the file`;
      nextSteps.push(
        `${name}: ${where(element)} imports ${to} from '${MSSQL}' in place of ${imported}${renamedUses}`,
      );
    }
  }
  changes.push(...moveChanges(source, declarations, moves, where, nextSteps));
  return applyChangesToString(text, changes);
}

/**
 * TypeScript's binder over the one file: it knows which identifier names the
 * binding of an import, and which names a local of the same name that
 * shadows it. The file's imports are not followed.
 */
function bindFile(source: ts.SourceFile): ts.TypeChecker {
  const options: ts.CompilerOptions = {
    noLib: true,
    noResolve: true,
    allowJs: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (file) =>
    file === source.fileName ? source : undefined;
  return ts.createProgram([source.fileName], options, host).getTypeChecker();
}

/** Each identifier of the file, other than the binding itself, that names the binding of an import. */
function findUses(
  checker: ts.TypeChecker,
  source: ts.SourceFile,
  binding: ts.Identifier,
): ts.Identifier[] {
  const symbol = checker.getSymbolAtLocation(binding);
  const uses: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      node !== binding &&
      node.text === binding.text &&
      named(checker, node) === symbol
    )
      uses.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

/** The symbol whose value an identifier reads: a shorthand property and a local export name the local they read. */
function named(
  checker: ts.TypeChecker,
  node: ts.Identifier,
): ts.Symbol | undefined {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent) && parent.name === node)
    return checker.getShorthandAssignmentValueSymbol(parent);
  if (
    ts.isExportSpecifier(parent) &&
    parent.parent.parent.moduleSpecifier === undefined &&
    (parent.propertyName ?? parent.name) === node
  )
    return checker.getExportSpecifierLocalTargetSymbol(parent);
  return checker.getSymbolAtLocation(node);
}

/**
 * Moves each specifier of SqlServerConnection, by form, into the declaration
 * of @zukhruf/sql/sqlserver of that form that the file has; else a
 * declaration that held only it now names @zukhruf/sql/sqlserver; else a new
 * `import type` or `export type` of @zukhruf/sql/sqlserver follows the first
 * declaration it leaves.
 */
function moveChanges(
  source: ts.SourceFile,
  declarations: readonly Declaration[],
  moves: readonly Move[],
  where: (node: ts.Node) => string,
  nextSteps: string[],
): StringChange[] {
  const changes: StringChange[] = [];
  const left = (declaration: Declaration): boolean =>
    declaration.elements.every((element) =>
      moves.some((move) => move.element === element),
    );
  const forms = new Map<Declaration['form'], [Move, ...Move[]]>();
  for (const move of moves) {
    const group = forms.get(move.from.form);
    if (group === undefined) forms.set(move.from.form, [move]);
    else group.push(move);
  }
  for (const [form, group] of forms) {
    const verb = form === 'import' ? 'imports' : 're-exports';
    for (const { element } of group)
      nextSteps.push(
        `${name}: ${where(element)} ${verb} ${MOVED} from '${SQLSERVER}', no longer from '${MSSQL}'`,
      );
    const target =
      declarations.find(
        (declaration) =>
          declaration.form === form && declaration.module.text === SQLSERVER,
      ) ?? group.map((move) => move.from).find(left);
    const joining = group.filter((move) => move.from !== target);
    for (const from of new Set(joining.map((move) => move.from))) {
      if (left(from)) {
        const start = from.node.getStart(source);
        const end = from.node.getEnd();
        const length = end - start + (source.text[end] === '\n' ? 1 : 0);
        changes.push({ type: ChangeType.Delete, start, length });
        continue;
      }
      for (const { element } of joining.filter((move) => move.from === from))
        changes.push(removal(source, from, element));
    }
    if (target?.module.text === MSSQL) {
      const start = target.module.getStart(source);
      changes.push(
        {
          type: ChangeType.Delete,
          start,
          length: target.module.getEnd() - start,
        },
        {
          type: ChangeType.Insert,
          index: start,
          text: quoted(target.module, SQLSERVER),
        },
      );
    }
    if (joining.length === 0) continue;
    if (target !== undefined) {
      changes.push({
        type: ChangeType.Insert,
        index: target.last.getEnd(),
        text: joining
          .map(({ element }) => `, ${moved(element, target.typeOnly)}`)
          .join(''),
      });
      continue;
    }
    const [{ from: first }] = group;
    changes.push({
      type: ChangeType.Insert,
      index: first.node.getEnd(),
      text: `\n${form} type { ${joining.map(({ element }) => moved(element, true)).join(', ')} } from ${quoted(first.module, SQLSERVER)};`,
    });
  }
  return changes;
}

/** The text of a moved specifier in a declaration that is `type` itself or not. */
function moved(element: Specifier, typeOnly: boolean): string {
  const text =
    element.propertyName === undefined
      ? MOVED
      : `${MOVED} as ${element.name.text}`;
  return typeOnly ? text : `type ${text}`;
}

/** The removal of one specifier from a declaration that keeps others, with the comma that joins it. */
function removal(
  source: ts.SourceFile,
  declaration: Declaration,
  element: Specifier,
): StringChange {
  const elements: readonly Specifier[] = declaration.elements;
  const next = elements[elements.indexOf(element) + 1];
  if (next !== undefined) {
    const start = element.getStart(source);
    return {
      type: ChangeType.Delete,
      start,
      length: next.getStart(source) - start,
    };
  }
  const comma = source.text.lastIndexOf(',', element.getStart(source));
  return {
    type: ChangeType.Delete,
    start: comma,
    length: element.getEnd() - comma,
  };
}

/** What a use of @zukhruf/sql/mssql that stays does, and the step to take by hand; none when it reads no changed name. */
function stepsByHand(use: UnfollowedUse): string[] {
  const steps = `${and.format([...renamed].map(([from, to]) => `${to} in place of ${from}`))}, and ${MOVED} from '${SQLSERVER}'`;
  switch (use.kind) {
    case 'import-call':
      return [
        `loads '${MSSQL}' with import(), so it stays; where it reads ${or.format(old)}, read ${steps} by hand.`,
      ];
    case 'namespace-import':
      // Each `binding.name` read has a step of its own; other reads have none.
      return [];
    case 'namespace-read':
      return old.includes(use.name)
        ? [
            `reads ${use.name} through a namespace import of '${MSSQL}', which no longer exports it, so it stays; ${fix(use.name)} by hand.`,
          ]
        : [];
    case 'export-star':
      return [
        `re-exports every name of '${MSSQL}', which no longer exports ${and.format(old)}, so it stays; where a module reads them through this file, read ${steps} by hand.`,
      ];
    case 'import-type':
      return [
        `names the module '${MSSQL}' in a type, so it stays; where it reads ${or.format(old)}, name ${steps} by hand.`,
      ];
    case 'import-type-read':
      return old.includes(use.name)
        ? [
            `names ${use.name} as import('${MSSQL}').${use.name}, which '${MSSQL}' no longer exports, so it stays; ${fix(use.name)} by hand.`,
          ]
        : [];
    case 'string':
      return [
        `names '${MSSQL}' in a string, so it stays; where it imports ${or.format(old)}, import ${steps} by hand.`,
      ];
    case 'nested-declaration':
    case 'jsdoc-import': {
      const read = use.names.filter((each) => old.includes(each));
      const place =
        use.kind === 'jsdoc-import'
          ? 'a JSDoc @import'
          : 'a declare module block';
      return read.length === 0
        ? []
        : [
            `names ${and.format(read)} of '${MSSQL}' in ${place}, so it stays; ${and.format(read.map(fix))} by hand.`,
          ];
    }
    case 'types-reference':
      return [
        `loads the types of '${MSSQL}' with a reference directive, so it stays; where the file reads ${or.format(old)}, read ${steps} by hand.`,
      ];
  }
}

function fix(read: string): string {
  return read === MOVED
    ? `import ${MOVED} from '${SQLSERVER}'`
    : `read ${String(renamed.get(read))} of '${MSSQL}'`;
}
