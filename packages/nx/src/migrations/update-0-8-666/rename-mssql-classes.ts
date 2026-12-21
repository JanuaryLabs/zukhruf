import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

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

/** MSSQL in any text: `@zukhruf/sql/mssql-x` does not name it. */
const NAMED = new RegExp(`${RegExp.escape(MSSQL)}(?![\\w-])`);

const and = new Intl.ListFormat('en-GB', { type: 'conjunction' });
const or = new Intl.ListFormat('en-GB', { type: 'disjunction' });

type Specifier = ts.ImportSpecifier | ts.ExportSpecifier;

/** A named import or re-export of a module at the top level of a file. */
interface Declaration {
  readonly form: 'import' | 'export';
  readonly node: ts.ImportDeclaration | ts.ExportDeclaration;
  readonly module: ts.StringLiteral;
  /** `import type { … }` or `export type { … }`. */
  readonly typeOnly: boolean;
  readonly elements: ts.NodeArray<Specifier>;
  /** The last name, after which a moved name joins. */
  readonly last: Specifier;
}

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
 * import(), a namespace import, export *, a string) stays, and is a next step with
 * its file, its line and the step to take by hand. Each change is a next step.
 */
export default async function renameMssqlClasses(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!SOURCE.test(path)) return;
    if (path.split('/').includes('dist')) return;
    const before = tree.read(path, 'utf8');
    if (before === null || !NAMED.test(before)) return;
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
  const where = (node: ts.Node): string =>
    `${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
  warnUnfollowed(source, where, nextSteps);
  const declarations = source.statements.flatMap(readDeclaration);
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
      const imported = (element.propertyName ?? element.name).text;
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

function readDeclaration(statement: ts.Statement): Declaration[] {
  const found = readNamed(statement);
  if (found === undefined) return [];
  const last = found.elements.at(-1);
  // `import {} from '…'` names nothing to rename or move, and nothing joins it.
  if (last === undefined) return [];
  return [{ ...found, last }];
}

function readNamed(
  statement: ts.Statement,
): Omit<Declaration, 'last'> | undefined {
  if (
    ts.isImportDeclaration(statement) &&
    ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.importClause?.namedBindings !== undefined &&
    ts.isNamedImports(statement.importClause.namedBindings)
  )
    return {
      form: 'import',
      node: statement,
      module: statement.moduleSpecifier,
      typeOnly:
        statement.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword,
      elements: statement.importClause.namedBindings.elements,
    };
  if (
    ts.isExportDeclaration(statement) &&
    statement.moduleSpecifier !== undefined &&
    ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.exportClause !== undefined &&
    ts.isNamedExports(statement.exportClause)
  )
    return {
      form: 'export',
      node: statement,
      module: statement.moduleSpecifier,
      typeOnly: statement.isTypeOnly,
      elements: statement.exportClause.elements,
    };
  return undefined;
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
    if (target !== undefined && target.module.text === MSSQL) {
      const start = target.module.getStart(source);
      changes.push(
        {
          type: ChangeType.Delete,
          start,
          length: target.module.getEnd() - start,
        },
        { type: ChangeType.Insert, index: start, text: quoted(target.module) },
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
      text: `\n${form} type { ${joining.map(({ element }) => moved(element, true)).join(', ')} } from ${quoted(first.module)};`,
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

/** SQLSERVER in the quotes of `module`. */
function quoted(module: ts.StringLiteral): string {
  const quote = module.getText().startsWith("'") ? "'" : '"';
  return `${quote}${SQLSERVER}${quote}`;
}

/** The removal of one specifier from a declaration that keeps others, with the comma that joins it. */
function removal(
  source: ts.SourceFile,
  declaration: Declaration,
  element: Specifier,
): StringChange {
  const next = declaration.elements[declaration.elements.indexOf(element) + 1];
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

/**
 * Adds a next step for each use of @zukhruf/sql/mssql whose names this cannot know: an
 * import() of it, a type import() of the module or of a changed name, a
 * changed name read through a namespace import, an export *, and a string
 * that names it.
 */
function warnUnfollowed(
  source: ts.SourceFile,
  where: (node: ts.Node) => string,
  nextSteps: string[],
): void {
  const warn = (node: ts.Node, message: string): void => {
    nextSteps.push(`${name}: ${where(node)} ${message}`);
  };
  const old = [...renamed.keys(), MOVED];
  const steps = `${and.format([...renamed].map(([from, to]) => `${to} in place of ${from}`))}, and ${MOVED} from '${SQLSERVER}'`;
  const namespaces = new Set<string>();
  for (const statement of source.statements.filter(ts.isImportDeclaration)) {
    const bindings = statement.importClause?.namedBindings;
    if (
      bindings !== undefined &&
      ts.isNamespaceImport(bindings) &&
      isMssql(statement.moduleSpecifier)
    )
      namespaces.add(bindings.name.text);
  }
  const fix = (read: string): string =>
    read === MOVED
      ? `import ${MOVED} from '${SQLSERVER}'`
      : `read ${renamed.get(read)} of '${MSSQL}'`;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isExportDeclaration(node)) {
      if (
        isMssql(node.moduleSpecifier) &&
        (node.exportClause === undefined ||
          ts.isNamespaceExport(node.exportClause))
      )
        warn(
          node,
          `re-exports every name of '${MSSQL}', which no longer exports ${and.format(old)}, so it stays; where a module reads them through this file, read ${steps} by hand.`,
        );
      return;
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      isMssql(node.arguments[0])
    ) {
      warn(
        node,
        `loads '${MSSQL}' with import(), so it stays; where it reads ${or.format(old)}, read ${steps} by hand.`,
      );
      return;
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      isMssql(node.argument.literal)
    ) {
      if (node.qualifier === undefined) {
        warn(
          node,
          `names the module '${MSSQL}' in a type, so it stays; where it reads ${or.format(old)}, name ${steps} by hand.`,
        );
        return;
      }
      const read = leftmost(node.qualifier);
      if (old.includes(read))
        warn(
          node,
          `names ${read} as import('${MSSQL}').${read}, which '${MSSQL}' no longer exports, so it stays; ${fix(read)} by hand.`,
        );
      return;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isQualifiedName(node)) {
      const [namespace, read] = ts.isPropertyAccessExpression(node)
        ? [node.expression, node.name]
        : [node.left, node.right];
      if (
        ts.isIdentifier(namespace) &&
        namespaces.has(namespace.text) &&
        old.includes(read.text)
      )
        warn(
          node,
          `reads ${read.text} through a namespace import of '${MSSQL}', which no longer exports it, so it stays; ${fix(read.text)} by hand.`,
        );
    }
    if (
      (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) &&
      NAMED.test(node.text)
    )
      warn(
        node,
        `names '${MSSQL}' in a string, so it stays; where it imports ${or.format(old)}, import ${steps} by hand.`,
      );
    ts.forEachChild(node, visit);
  };
  visit(source);
}

function isMssql(node: ts.Node | undefined): boolean {
  return node !== undefined && ts.isStringLiteral(node) && node.text === MSSQL;
}

function leftmost(name: ts.EntityName): string {
  return ts.isQualifiedName(name) ? leftmost(name.left) : name.text;
}
