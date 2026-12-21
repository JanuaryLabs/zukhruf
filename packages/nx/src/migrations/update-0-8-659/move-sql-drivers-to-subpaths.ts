import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

const name = 'move-sql-drivers-to-subpaths';

const SOURCE = /\.[cm]?tsx?$/;

type Driver =
  '@zukhruf/sql/mssql' | '@zukhruf/sql/pg' | '@zukhruf/sql/postgres-js';

/** A port entry of @zukhruf/sql 0.8.70 and the driver entry of each name it no longer exports. */
interface Port {
  readonly path: string;
  readonly drivers: ReadonlyMap<string, Driver>;
  /** The path in any text: `@zukhruf/sql/postgres-js` does not name `@zukhruf/sql/postgres`. */
  readonly named: RegExp;
}

function port(path: string, drivers: [string, Driver][]): [string, Port] {
  return [
    path,
    {
      path,
      drivers: new Map(drivers),
      named: new RegExp(`${RegExp.escape(path)}(?![\\w-])`),
    },
  ];
}

/** The names of each port entry that moved to a driver entry (sql ADR 0020). */
const ports: ReadonlyMap<string, Port> = new Map([
  port('@zukhruf/sql/sqlserver', [
    ['SqlServerDataSource', '@zukhruf/sql/mssql'],
    ['SqlServerTransaction', '@zukhruf/sql/mssql'],
    ['SqlServerDataSourceOptions', '@zukhruf/sql/mssql'],
    ['SqlServerConnectionStringOptions', '@zukhruf/sql/mssql'],
  ]),
  port('@zukhruf/sql/postgres', [
    ['NodePostgresQueryable', '@zukhruf/sql/pg'],
    ['PostgresJsQueryable', '@zukhruf/sql/postgres-js'],
  ]),
]);

const and = new Intl.ListFormat('en-GB', { type: 'conjunction' });
const or = new Intl.ListFormat('en-GB', { type: 'disjunction' });

type Specifier = ts.ImportSpecifier | ts.ExportSpecifier;

/** A named import or re-export of a module at the top level of a file. */
type Declaration =
  | {
      readonly form: 'import';
      readonly node: ts.ImportDeclaration;
      readonly clause: ts.ImportClause;
      readonly module: ts.StringLiteral;
      readonly elements: readonly ts.ImportSpecifier[];
    }
  | {
      readonly form: 'export';
      readonly node: ts.ExportDeclaration;
      readonly module: ts.StringLiteral;
      readonly elements: readonly ts.ExportSpecifier[];
    };

/** The names of a file that move to one driver entry, as imports or as re-exports. */
interface Group {
  readonly form: Declaration['form'];
  readonly driver: Driver;
  readonly moved: Specifier[];
  /** The declarations the names move from, in the order of the file. */
  readonly from: [Declaration, ...Declaration[]];
}

/**
 * @zukhruf/sql gives each driver its own entry, and its port entries name no
 * driver type (sql ADR 0020): SqlServerDataSource, SqlServerTransaction,
 * SqlServerDataSourceOptions and SqlServerConnectionStringOptions move from
 * @zukhruf/sql/sqlserver to @zukhruf/sql/mssql, NodePostgresQueryable from
 * @zukhruf/sql/postgres to @zukhruf/sql/pg, and PostgresJsQueryable to
 * @zukhruf/sql/postgres-js. In each TypeScript file of the repo, an import or
 * a re-export of those names from a port entry moves them to their driver
 * entry, into the import or re-export of that entry the file has, and a
 * declaration left with no name goes. A use of a port entry whose names this
 * cannot know (import(), a type import(), a namespace import, export *, a
 * string) stays, and is a next step with its file, its line and the step to
 * take by hand. Each move is a next step.
 */
export default async function moveSqlDriversToSubpaths(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!SOURCE.test(path)) return;
    if (path.split('/').includes('dist')) return;
    const before = tree.read(path, 'utf8');
    if (before === null || !before.includes('@zukhruf/sql/')) return;
    const after = moveFile(path, before, nextSteps);
    if (after !== before) tree.write(path, after);
  });
  await formatFiles(tree);
  return { nextSteps };
}

function moveFile(path: string, text: string, nextSteps: string[]): string {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const where = (node: ts.Node): string =>
    `${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
  warnUnfollowed(source, where, nextSteps);
  const declarations = source.statements.flatMap(readDeclarations);
  const groups = new Map<string, Group>();
  /** The new text of each statement that changes; an empty list deletes it. */
  const parts = new Map<ts.Statement, string[]>();
  const append = (statement: ts.Statement, part: string): void => {
    const texts = parts.get(statement);
    if (texts === undefined) parts.set(statement, [part]);
    else texts.push(part);
  };
  for (const declaration of declarations) {
    const from = ports.get(declaration.module.text);
    if (from === undefined) continue;
    const kept = declaration.elements.filter(
      (element) => !from.drivers.has(exportedName(element)),
    );
    if (kept.length === declaration.elements.length) continue;
    const byDriver = Map.groupBy<Driver | undefined, Specifier>(
      declaration.elements,
      (element) => from.drivers.get(exportedName(element)),
    );
    for (const [driver, moved] of byDriver) {
      if (driver === undefined) continue;
      nextSteps.push(
        `${name}: ${where(declaration.node)} ${declaration.form === 'import' ? 'imports' : 're-exports'} ${and.format(moved.map(exportedName))} from '${driver}', no longer from '${from.path}'`,
      );
      const key = `${declaration.form} ${driver}`;
      const group = groups.get(key);
      if (group === undefined)
        groups.set(key, {
          form: declaration.form,
          driver,
          moved,
          from: [declaration],
        });
      else {
        group.moved.push(...moved);
        group.from.push(declaration);
      }
    }
    parts.set(
      declaration.node,
      kept.length === 0 ? [] : [print(source, declaration, kept)],
    );
  }
  for (const group of groups.values()) {
    const [first] = group.from;
    const target = declarations.find(
      (declaration) =>
        declaration.form === group.form &&
        declaration.module.text === group.driver,
    );
    if (target === undefined) {
      const created = fresh(group.form, group.driver, first.module);
      append(first.node, print(source, created, group.moved));
      continue;
    }
    const bound = new Set(target.elements.map((element) => element.name.text));
    const merged = print(source, target, [
      ...target.elements,
      ...group.moved.filter((element) => !bound.has(element.name.text)),
    ]);
    // The declaration that comes first in the file holds the group, so a
    // statement that goes is never the first of the file.
    if (target.node.pos < first.node.pos) {
      parts.set(target.node, [merged]);
      continue;
    }
    parts.set(target.node, []);
    append(first.node, merged);
  }
  const changes: StringChange[] = [];
  for (const [statement, texts] of parts) {
    if (texts.length === 0) {
      const start = statement.getFullStart();
      changes.push({
        type: ChangeType.Delete,
        start,
        length: statement.getEnd() - start,
      });
      continue;
    }
    const start = statement.getStart(source);
    changes.push(
      { type: ChangeType.Delete, start, length: statement.getEnd() - start },
      { type: ChangeType.Insert, index: start, text: texts.join('\n') },
    );
  }
  return applyChangesToString(text, changes);
}

/** The name a specifier takes from its module. */
function exportedName(element: Specifier): string {
  return (element.propertyName ?? element.name).text;
}

function readDeclarations(statement: ts.Statement): Declaration[] {
  if (
    ts.isImportDeclaration(statement) &&
    ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.importClause?.namedBindings !== undefined &&
    ts.isNamedImports(statement.importClause.namedBindings)
  )
    return [
      {
        form: 'import',
        node: statement,
        clause: statement.importClause,
        module: statement.moduleSpecifier,
        elements: statement.importClause.namedBindings.elements,
      },
    ];
  if (
    ts.isExportDeclaration(statement) &&
    statement.moduleSpecifier !== undefined &&
    ts.isStringLiteral(statement.moduleSpecifier) &&
    statement.exportClause !== undefined &&
    ts.isNamedExports(statement.exportClause)
  )
    return [
      {
        form: 'export',
        node: statement,
        module: statement.moduleSpecifier,
        elements: statement.exportClause.elements,
      },
    ];
  return [];
}

/** An empty declaration of `form` from a driver entry, in the quotes of `quoted`. */
function fresh(
  form: Declaration['form'],
  driver: Driver,
  quoted: ts.StringLiteral,
): Declaration {
  const { factory } = ts;
  const module = factory.createStringLiteral(
    driver,
    quoted.getText().startsWith("'"),
  );
  if (form === 'export')
    return {
      form,
      node: factory.createExportDeclaration(
        undefined,
        false,
        factory.createNamedExports([]),
        module,
      ),
      module,
      elements: [],
    };
  const clause = factory.createImportClause(
    undefined,
    undefined,
    factory.createNamedImports([]),
  );
  return {
    form,
    node: factory.createImportDeclaration(undefined, clause, module),
    clause,
    module,
    elements: [],
  };
}

/**
 * The text of `base` with `elements` as its names: `import type` or
 * `export type` when each of them is a type, else each type reads `type`.
 */
function print(
  source: ts.SourceFile,
  base: Declaration,
  elements: readonly Specifier[],
): string {
  const { factory } = ts;
  const defaultName = base.form === 'import' ? base.clause.name : undefined;
  const typeOnly =
    defaultName === undefined &&
    elements.every((element) =>
      ts.isTypeOnlyImportOrExportDeclaration(element),
    );
  const marked = (element: Specifier): boolean =>
    !typeOnly && ts.isTypeOnlyImportOrExportDeclaration(element);
  const node =
    base.form === 'import'
      ? factory.updateImportDeclaration(
          base.node,
          base.node.modifiers,
          factory.updateImportClause(
            base.clause,
            typeOnly ? ts.SyntaxKind.TypeKeyword : undefined,
            defaultName,
            factory.createNamedImports(
              elements
                .filter(ts.isImportSpecifier)
                .map((element) =>
                  factory.updateImportSpecifier(
                    element,
                    marked(element),
                    element.propertyName,
                    element.name,
                  ),
                ),
            ),
          ),
          base.module,
          base.node.attributes,
        )
      : factory.updateExportDeclaration(
          base.node,
          base.node.modifiers,
          typeOnly,
          factory.createNamedExports(
            elements
              .filter(ts.isExportSpecifier)
              .map((element) =>
                factory.updateExportSpecifier(
                  element,
                  marked(element),
                  element.propertyName,
                  element.name,
                ),
              ),
          ),
          base.module,
          base.node.attributes,
        );
  return ts
    .createPrinter({ removeComments: true })
    .printNode(ts.EmitHint.Unspecified, node, source);
}

/**
 * Adds a next step for each use of a port entry whose names this cannot know: an import()
 * of it, a type import() of the module or of a moved name, a moved name read
 * through a namespace import, an export *, and a string that names it.
 */
function warnUnfollowed(
  source: ts.SourceFile,
  where: (node: ts.Node) => string,
  nextSteps: string[],
): void {
  const warn = (node: ts.Node, message: string): void => {
    nextSteps.push(`${name}: ${where(node)} ${message}`);
  };
  const namespaces = new Map<string, Port>();
  for (const statement of source.statements.filter(ts.isImportDeclaration)) {
    const bindings = statement.importClause?.namedBindings;
    const from = findPort(statement.moduleSpecifier);
    if (
      bindings !== undefined &&
      ts.isNamespaceImport(bindings) &&
      from !== undefined
    )
      namespaces.set(bindings.name.text, from);
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isExportDeclaration(node)) {
      const from = findPort(node.moduleSpecifier);
      if (
        from !== undefined &&
        (node.exportClause === undefined ||
          ts.isNamespaceExport(node.exportClause))
      )
        warn(
          node,
          `re-exports every name of '${from.path}', which no longer exports ${and.format(from.drivers.keys())}, so it stays; re-export ${homes(from)} by hand.`,
        );
      return;
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const from = findPort(node.arguments[0]);
      if (from !== undefined) {
        warn(
          node,
          `loads '${from.path}' with import(), so it stays; where it reads ${or.format(from.drivers.keys())}, import ${homes(from)} by hand.`,
        );
        return;
      }
    }
    if (ts.isImportTypeNode(node)) {
      const from = ts.isLiteralTypeNode(node.argument)
        ? findPort(node.argument.literal)
        : undefined;
      if (from === undefined) return;
      if (node.qualifier === undefined) {
        warn(
          node,
          `names the module '${from.path}' in a type, so it stays; where it reads ${or.format(from.drivers.keys())}, name ${homes(from)} by hand.`,
        );
        return;
      }
      const read = leftmost(node.qualifier);
      const driver = from.drivers.get(read);
      if (driver !== undefined)
        warn(
          node,
          `names ${read} as import('${from.path}').${read}, which '${from.path}' no longer exports, so it stays; write import('${driver}').${read} by hand.`,
        );
      return;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isQualifiedName(node))
      warnNamespaceRead(node);
    if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node))
      for (const from of ports.values())
        if (from.named.test(node.text))
          warn(
            node,
            `names '${from.path}' in a string, so it stays; where it imports ${or.format(from.drivers.keys())}, import ${homes(from)} by hand.`,
          );
    ts.forEachChild(node, visit);
  };
  const warnNamespaceRead = (
    node: ts.PropertyAccessExpression | ts.QualifiedName,
  ): void => {
    const [namespace, read] = ts.isPropertyAccessExpression(node)
      ? [node.expression, node.name]
      : [node.left, node.right];
    if (!ts.isIdentifier(namespace)) return;
    const from = namespaces.get(namespace.text);
    const driver = from?.drivers.get(read.text);
    if (from !== undefined && driver !== undefined)
      warn(
        node,
        `reads ${read.text} through a namespace import of '${from.path}', which no longer exports it, so it stays; import ${read.text} from '${driver}' by hand.`,
      );
  };
  visit(source);
}

/** The port entry a module specifier names, if it names one. */
function findPort(node: ts.Node | undefined): Port | undefined {
  return node !== undefined && ts.isStringLiteral(node)
    ? ports.get(node.text)
    : undefined;
}

function leftmost(name: ts.EntityName): string {
  return ts.isQualifiedName(name) ? leftmost(name.left) : name.text;
}

/** The moved names of a port entry, each after the driver entry that has it. */
function homes(from: Port): string {
  return and.format(
    Map.groupBy(from.drivers, ([, driver]) => driver)
      .entries()
      .map(
        ([driver, names]) =>
          `${and.format(names.map(([each]) => each))} from '${driver}'`,
      ),
  );
}
