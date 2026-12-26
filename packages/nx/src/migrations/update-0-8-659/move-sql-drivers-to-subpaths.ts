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

const name = 'move-sql-drivers-to-subpaths';

const SOURCE = /\.[cm]?tsx?$/;

type Driver =
  '@zukhruf/sql/mssql' | '@zukhruf/sql/pg' | '@zukhruf/sql/postgres-js';

/** A port entry of @zukhruf/sql 0.8.70 and the driver entry of each name it no longer exports. */
interface Port {
  readonly path: string;
  readonly drivers: ReadonlyMap<string, Driver>;
}

function port(path: string, drivers: [string, Driver][]): [string, Port] {
  return [path, { path, drivers: new Map(drivers) }];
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
 * string, a declare module block, a JSDoc @import, a reference directive)
 * stays, and is a next step with its file, its line and the step to take by
 * hand. Each move is a next step.
 */
export default async function moveSqlDriversToSubpaths(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!SOURCE.test(path)) return;
    if (path.split('/').includes('dist')) return;
    const before = tree.read(path, 'utf8');
    if (!before?.includes('@zukhruf/sql/')) return;
    const after = moveFile(path, before, nextSteps);
    if (after !== before) tree.write(path, after);
  });
  await formatFiles(tree);
  return { nextSteps };
}

function moveFile(path: string, text: string, nextSteps: string[]): string {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const lineAt = (start: number): string =>
    `${path}:${source.getLineAndCharacterOfPosition(start).line + 1}`;
  for (const use of unfollowedUses(source, new Set(ports.keys())))
    for (const step of stepsByHand(use))
      nextSteps.push(`${name}: ${lineAt(use.start)} ${step}`);
  const declarations = source.statements.flatMap(
    (statement) => readDeclaration(statement) ?? [],
  );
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
    const elements: readonly Specifier[] = declaration.elements;
    const kept = elements.filter(
      (element) => !from.drivers.has(exportedName(element)),
    );
    if (kept.length === elements.length) continue;
    const byDriver = Map.groupBy<Driver | undefined, Specifier>(
      elements,
      (element) => from.drivers.get(exportedName(element)),
    );
    for (const [driver, moved] of byDriver) {
      if (driver === undefined) continue;
      nextSteps.push(
        `${name}: ${lineAt(declaration.node.getStart(source))} ${declaration.form === 'import' ? 'imports' : 're-exports'} ${and.format(moved.map(exportedName))} from '${driver}', no longer from '${from.path}'`,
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
      append(first.node, printNew(source, group));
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

/** The text of a new declaration of the moved names from their driver entry, in the quotes of the declaration they leave. */
function printNew(source: ts.SourceFile, group: Group): string {
  const typeOnly = group.moved.every((element) =>
    ts.isTypeOnlyImportOrExportDeclaration(element),
  );
  const names = group.moved.map((element) => {
    const marker =
      !typeOnly && ts.isTypeOnlyImportOrExportDeclaration(element)
        ? 'type '
        : '';
    const alias =
      element.propertyName === undefined
        ? ''
        : `${element.propertyName.getText(source)} as `;
    return `${marker}${alias}${element.name.getText(source)}`;
  });
  return `${group.form}${typeOnly ? ' type' : ''} { ${names.join(', ')} } from ${quoted(group.from[0].module, group.driver)};`;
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

/** What a use of a port entry that stays does, and the step to take by hand; none when it reads no moved name. */
function stepsByHand(use: UnfollowedUse): string[] {
  const from = ports.get(use.module);
  if (from === undefined) return [];
  switch (use.kind) {
    case 'import-call':
      return [
        `loads '${from.path}' with import(), so it stays; where it reads ${or.format(from.drivers.keys())}, import ${homes(from.drivers)} by hand.`,
      ];
    case 'namespace-import':
      // Each `binding.name` read has a step of its own; other reads have none.
      return [];
    case 'namespace-read': {
      const driver = from.drivers.get(use.name);
      return driver === undefined
        ? []
        : [
            `reads ${use.name} through a namespace import of '${from.path}', which no longer exports it, so it stays; import ${use.name} from '${driver}' by hand.`,
          ];
    }
    case 'export-star':
      return [
        `re-exports every name of '${from.path}', which no longer exports ${and.format(from.drivers.keys())}, so it stays; re-export ${homes(from.drivers)} by hand.`,
      ];
    case 'import-type':
      return [
        `names the module '${from.path}' in a type, so it stays; where it reads ${or.format(from.drivers.keys())}, name ${homes(from.drivers)} by hand.`,
      ];
    case 'import-type-read': {
      const driver = from.drivers.get(use.name);
      return driver === undefined
        ? []
        : [
            `names ${use.name} as import('${from.path}').${use.name}, which '${from.path}' no longer exports, so it stays; write import('${driver}').${use.name} by hand.`,
          ];
    }
    case 'string':
      return [
        `names '${from.path}' in a string, so it stays; where it imports ${or.format(from.drivers.keys())}, import ${homes(from.drivers)} by hand.`,
      ];
    case 'nested-declaration':
    case 'jsdoc-import': {
      const moved = new Map(
        [...from.drivers].filter(([each]) => use.names.includes(each)),
      );
      const place =
        use.kind === 'jsdoc-import'
          ? 'a JSDoc @import'
          : 'a declare module block';
      return moved.size === 0
        ? []
        : [
            `names ${and.format(moved.keys())} of '${from.path}' in ${place}, so it stays; name ${homes(moved)} by hand.`,
          ];
    }
    case 'types-reference':
      return [
        `loads the types of '${from.path}' with a reference directive, so it stays; where the file reads ${or.format(from.drivers.keys())}, import ${homes(from.drivers)} by hand.`,
      ];
  }
}

/** Moved names, each before the driver entry that has it. */
function homes(drivers: Port['drivers']): string {
  return and.format(
    Map.groupBy(drivers, ([, driver]) => driver)
      .entries()
      .map(
        ([driver, names]) =>
          `${and.format(names.map(([each]) => each))} from '${driver}'`,
      ),
  );
}
