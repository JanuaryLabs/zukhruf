import type { StringChange } from '@nx/devkit';
import * as ts from 'typescript';

import { ImportAdder } from './import-adder.ts';
import { deleteLines, replaceNode } from './syntax.ts';

/**
 * The rewrites of one TypeScript file, from its first parse: the changes to
 * its text, the imports its new code needs, and the next steps of the
 * migration: each change, and each use that stays for a step by hand, with
 * the file and the line.
 */
export class FileRewrite<Name extends string> {
  readonly path: string;
  readonly source: ts.SourceFile;
  readonly changes: StringChange[] = [];
  readonly imports: ImportAdder<Name>;
  /** The lines that the migration returns to `nx migrate` as its next steps, in the order of the rewrites. */
  readonly nextSteps: string[] = [];
  /** The nodes that a rewrite or a warning took already, which a later warning skips. */
  readonly handled = new Set<ts.Node>();
  readonly #migration: string;

  constructor(
    migration: string,
    path: string,
    source: ts.SourceFile,
    imports: ImportAdder<Name>,
  ) {
    this.#migration = migration;
    this.path = path;
    this.source = source;
    this.imports = imports;
  }

  text(node: ts.Node): string {
    return node.getText(this.source);
  }

  replace(node: ts.Node, text: string): void {
    replaceNode(this.changes, this.source, node, text);
  }

  /**
   * Deletes a statement of a block, a module, a file or a case, with its line
   * when the line holds nothing else; a statement that is the body of an if,
   * a loop or a label stays, and this answers false.
   */
  deleteStatement(statement: ts.Statement): boolean {
    const parent = statement.parent;
    if (
      !ts.isBlock(parent) &&
      !ts.isSourceFile(parent) &&
      !ts.isModuleBlock(parent) &&
      !ts.isCaseOrDefaultClause(parent)
    )
      return false;
    this.changes.push(deleteLines(this.source, statement));
    return true;
  }

  /** Adds `message` as a next step, after the migration's name, the file and the line of `node`. */
  nextStep(node: ts.Node, message: string): void {
    this.nextSteps.push(`${this.#migration}: ${this.#where(node)} ${message}`);
  }

  /**
   * Adds a next step for a use that stays, with what it does and the step to take by hand,
   * and marks the name it calls as handled.
   */
  byHand(node: ts.Node, what: string, step: string): void {
    const callee =
      ts.isNewExpression(node) || ts.isCallExpression(node)
        ? node.expression
        : node;
    this.handled.add(
      ts.isPropertyAccessExpression(callee) ? callee.expression : callee,
    );
    this.nextStep(node, `${what}, so it stays; ${step} by hand.`);
  }

  #where(node: ts.Node): string {
    const { line } = this.source.getLineAndCharacterOfPosition(
      node.getStart(this.source),
    );
    return `${this.path}:${line + 1}`;
  }
}
