import * as ts from 'typescript';

import type { FileRewrite } from './file-rewrite.ts';

/**
 * The connections that the rewrites of a file wrap in a new SqliteDatabase,
 * so that a connection the file then wraps more than once is a next step: one
 * connection takes one SqliteDatabase.
 */
export class SqliteDatabaseWraps<Name extends string> {
  readonly #file: FileRewrite<Name | 'SqliteDatabase'>;
  /** Each connection a rewrite wraps, to the sites that wrap it. */
  readonly #wrapped = new Map<string, ts.Node[]>();

  constructor(file: FileRewrite<Name | 'SqliteDatabase'>) {
    this.#file = file;
  }

  /** Records a connection that `site` wraps in a new SqliteDatabase. */
  add(connection: ts.Expression, site: ts.Node): void {
    const key = connectionKey(connection, this.#file.source);
    if (key !== undefined)
      this.#wrapped.set(key, [...(this.#wrapped.get(key) ?? []), site]);
  }

  /**
   * Logs each site of a connection that the file now wraps in two
   * SqliteDatabases, counting those it built itself: each new SqliteDatabase,
   * under the name the file gives it, with one argument.
   */
  warnRewrapped(): void {
    if (this.#wrapped.size === 0) return;
    const source = this.#file.source;
    const name = this.#file.imports.local('SqliteDatabase');
    const existing = new Map<string, number>();
    const count = (node: ts.Node): void => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === name &&
        node.arguments?.length === 1
      ) {
        const [argument] = node.arguments;
        const key =
          argument === undefined ? undefined : connectionKey(argument, source);
        if (key !== undefined) existing.set(key, (existing.get(key) ?? 0) + 1);
      }
      ts.forEachChild(node, count);
    };
    count(source);
    for (const [key, sites] of this.#wrapped) {
      const total = sites.length + (existing.get(key) ?? 0);
      if (total < 2) continue;
      for (const site of sites)
        this.#file.nextStep(
          site,
          `wraps ${key} in a SqliteDatabase, which this file does ${total} times; one connection takes one SqliteDatabase, so build it once and pass that one to each use by hand.`,
        );
    }
  }
}

/**
 * The text of an expression that names one connection each time it is read:
 * an identifier, or a chain of property reads from one or from `this`.
 */
function connectionKey(
  node: ts.Expression,
  source: ts.SourceFile,
): string | undefined {
  let base: ts.Expression = node;
  while (ts.isPropertyAccessExpression(base)) base = base.expression;
  return ts.isIdentifier(base) || base.kind === ts.SyntaxKind.ThisKeyword
    ? node.getText(source)
    : undefined;
}
