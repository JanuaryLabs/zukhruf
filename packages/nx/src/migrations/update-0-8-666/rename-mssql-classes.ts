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
  ExportRename,
  type Renamed,
  type Unfollowed,
} from '../typescript-rewrite/export-rename.ts';
import {
  type Declaration,
  type Specifier,
  type UnfollowedUse,
  exportedName,
  quoted,
  readDeclaration,
  unfollowedUses,
} from '../typescript-rewrite/module-uses.ts';
import { StaySteps } from '../typescript-rewrite/stay-steps.ts';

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

const rename = new ExportRename({ module: MSSQL, names: renamed });
const stays = new StaySteps({ module: MSSQL, names: renamed });

const and = new Intl.ListFormat('en-GB', { type: 'conjunction' });
const or = new Intl.ListFormat('en-GB', { type: 'disjunction' });

const anyOld = or.format([...renamed.keys(), MOVED]);
const newClasses = and.format(
  [...renamed].map(([from, to]) => `${to} in place of ${from}`),
);
const importMoved = `import ${MOVED} from '${SQLSERVER}' by hand.`;

/** A next step, and the line of the file that it is about. */
interface Step {
  readonly line: number;
  readonly text: string;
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
 * new name, and so does each use of the name it bound in the file; when the
 * file has the new name already, the import keeps the old one as an alias. An
 * alias stays, and a re-export keeps the name that the file exported. A class
 * read through a namespace import, an import() or a type import() is read by
 * its new name. An import or a re-export of SqlServerConnection at the top
 * level moves to @zukhruf/sql/sqlserver. Each other place that names an old
 * name, or that gives the module to code this cannot follow (export *, a
 * string, a cast), stays, and is a next step with its file, its line and the
 * step to take by hand. Each change is a next step.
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
  const source = parse(path, text);
  const result = rename.in(source);
  // Has the lines of `text`: an edit of the rename stays in its line.
  const after = parse(path, applyChangesToString(text, result.changes()));
  for (const step of [
    ...stepsByHand(source, result.unfollowed),
    ...result.renamed.flatMap((fact) => renameSteps(source, fact)),
  ])
    nextSteps.push(`${name}: ${path}:${step.line} ${step.text}`);
  const declarations = after.statements.flatMap(
    (statement) => readDeclaration(statement) ?? [],
  );
  const moves = declarations
    .filter((declaration) => declaration.module.text === MSSQL)
    .flatMap((from): Move[] =>
      [...from.elements]
        .filter((element) => exportedName(element) === MOVED)
        .map((element) => ({ from, element })),
    );
  const where = (node: ts.Node): string =>
    `${path}:${lineAt(after, node.getStart(after))}`;
  return applyChangesToString(
    after.text,
    moveChanges(after, declarations, moves, where, nextSteps),
  );
}

function parse(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(`/${path}`, text, ts.ScriptTarget.Latest, true);
}

function lineAt(source: ts.SourceFile, position: number): number {
  return source.getLineAndCharacterOfPosition(position).line + 1;
}

/** What the file now reads in place of an old name. */
function renameSteps(source: ts.SourceFile, fact: Renamed): Step[] {
  const { oldName, newName } = fact;
  const inPlace = `in place of ${oldName}`;
  switch (fact.form) {
    case 'import': {
      const count = fact.uses.length;
      const uses =
        count === 0
          ? ''
          : `, and renames its ${count} ${count === 1 ? 'use' : 'uses'} in the file`;
      return [
        {
          line: lineAt(source, fact.specifier.start),
          text: `imports ${newName} from '${MSSQL}' ${inPlace}${uses}`,
        },
      ];
    }
    case 'aliased-import':
      return [
        {
          line: lineAt(source, fact.specifier.start),
          text: `imports ${specifier(newName, fact.alias)} from '${MSSQL}' ${inPlace}`,
        },
      ];
    case 'kept-import':
      return [
        {
          line: lineAt(source, fact.specifier.start),
          text: `imports ${newName} as ${oldName} from '${MSSQL}' ${inPlace}, and its uses in the file keep that name`,
        },
      ];
    case 're-export':
      return [
        {
          line: lineAt(source, fact.specifier.start),
          text:
            fact.exported === oldName
              ? `re-exports ${newName} of '${MSSQL}' as ${oldName}, the name the file exported`
              : `re-exports ${specifier(newName, fact.exported)} from '${MSSQL}' ${inPlace}`,
        },
      ];
    case 'namespace-read':
      return fact.uses.map(({ start }) => ({
        line: lineAt(source, start),
        text: `reads ${newName} of '${MSSQL}' ${inPlace}`,
      }));
    case 'augmentation':
      return fact.uses.map(({ start }) => ({
        line: lineAt(source, start),
        text: `declares ${newName} of '${MSSQL}' ${inPlace}`,
      }));
  }
}

/** A specifier that gives `local` to the export `exported`. */
function specifier(exported: string, local: string): string {
  return exported === local ? exported : `${exported} as ${local}`;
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

/**
 * The step to take by hand for each place that stays, in the order of the
 * file: what the rename leaves, and each other use of the module that can
 * read SqlServerConnection.
 */
function stepsByHand(
  source: ts.SourceFile,
  unfollowed: readonly Unfollowed[],
): Step[] {
  const uses = unfollowedUses(source, new Set([MSSQL])).filter(
    (use) =>
      !unfollowed.some(
        ({ start, end }) => start <= use.start && use.start < end,
      ),
  );
  return [
    ...unfollowed.map((place) => ({
      line: lineAt(source, place.start),
      text: stayStep(place),
    })),
    ...uses.flatMap((use) => {
      const text = useStep(use);
      return text === undefined
        ? []
        : [{ line: lineAt(source, use.start), text }];
    }),
  ].toSorted((a, b) => a.line - b.line);
}

/** The step for a place that can read a renamed class, and SqlServerConnection too. */
function stayStep(place: Unfollowed): string {
  const { what, step } = stays.for(place);
  return `${what}, so it stays; ${step}, and take ${MOVED} from '${SQLSERVER}', by hand.`;
}

/** The step for a use that is in no place that the rename leaves; undefined when the use reads no SqlServerConnection. */
function useStep(use: UnfollowedUse): string | undefined {
  switch (use.kind) {
    case 'string': {
      const { node, start } = use;
      if (!ts.isModuleDeclaration(node.parent))
        return stayStep({ kind: 'module-string', start, end: node.getEnd() });
      return node.parent.getText().includes(MOVED)
        ? `names ${MOVED} in a declare module block of '${MSSQL}', so it stays; where it declares ${MOVED}, declare it in '${SQLSERVER}' by hand.`
        : undefined;
    }
    case 'import-type':
      return `names the module '${MSSQL}' in a type, so it stays; where it reads ${anyOld}, name ${newClasses}, and ${MOVED} from '${SQLSERVER}' by hand.`;
    case 'namespace-read':
      return use.name === MOVED
        ? `reads ${MOVED} through a namespace import of '${MSSQL}', which no longer exports it, so it stays; ${importMoved}`
        : undefined;
    case 'import-type-read':
      return use.name === MOVED
        ? `names ${MOVED} as import('${MSSQL}').${MOVED}, which '${MSSQL}' no longer exports, so it stays; ${importMoved}`
        : undefined;
    case 'nested-declaration':
      return use.names.includes(MOVED)
        ? `names ${MOVED} of '${MSSQL}' in a declare module block, so it stays; ${importMoved}`
        : undefined;
    case 'jsdoc-import':
      return use.names.includes(MOVED)
        ? `names ${MOVED} of '${MSSQL}' in a JSDoc @import, so it stays; ${importMoved}`
        : undefined;
    // The rename gives each of them that it does not follow.
    case 'import-call':
    case 'namespace-import':
    case 'export-star':
    case 'types-reference':
      return undefined;
  }
}
