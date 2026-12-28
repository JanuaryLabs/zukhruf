import { isDeepStrictEqual } from 'node:util';

import * as ts from 'typescript';

/** A server.ts that stops through terminus in a form that this migration does not know. */
export class UnprovenServer extends Error {
  readonly line: number;

  constructor(node: ts.Node, what: string) {
    super(what);
    this.name = 'UnprovenServer';
    this.line =
      node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line +
      1;
  }
}

/** Text from `start` to `end`, as positions in the file. */
export interface Span {
  start: number;
  end: number;
}

interface Comment {
  line: number;
  text: string;
}

/** A server.ts as its statements and the text around them. */
export class ServerSource {
  readonly file: ts.SourceFile;
  readonly text: string;

  constructor(path: string, text: string) {
    this.file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    this.text = text;
  }

  get imports(): ts.ImportDeclaration[] {
    return this.file.statements.filter(ts.isImportDeclaration);
  }

  /** The import of `name` alone from `module`. */
  importOnly(name: string, module: string): ts.ImportDeclaration {
    const [found, another] = this.imports.filter(
      ({ moduleSpecifier }) =>
        ts.isStringLiteral(moduleSpecifier) && moduleSpecifier.text === module,
    );
    if (found === undefined)
      throw new UnprovenServer(
        this.file,
        `has no import of ${module} at its top`,
      );
    if (
      another !== undefined ||
      !reads(found, `import { ${name} } from '${module}';`)
    )
      throw new UnprovenServer(found, `imports ${module} in another form`);
    return found;
  }

  /** The statement at the top of the file that declares `name`. */
  declaration(name: string): ts.VariableStatement | undefined {
    return this.file.statements
      .filter(ts.isVariableStatement)
      .find(({ declarationList: { declarations } }) =>
        declarations.some((declaration) => reads(declaration.name, name)),
      );
  }

  line(node: ts.Node): number {
    return this.#lineAt(node.getStart(this.file));
  }

  slice({ start, end }: Span): string {
    return this.text.slice(start, end);
  }

  /** A node with the comments directly above it and the one at the end of its last line. */
  span(node: ts.Node): Span {
    const { text } = this;
    let start = node.getStart(this.file);
    const above = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [];
    for (const { pos, end } of above.toReversed()) {
      const isDirectlyAbove = /^[^\S\n]*\n[^\S\n]*$/.test(
        text.slice(end, start),
      );
      const hasOwnLine = text.slice(this.lineStart(pos), pos).trim() === '';
      if (!isDirectlyAbove || !hasOwnLine) break;
      start = pos;
    }
    const end = ts.getTrailingCommentRanges(text, node.end)?.at(-1)?.end;
    return { start, end: end ?? node.end };
  }

  /** The whole lines of a node. */
  lines(node: ts.Node): Span {
    const { start, end } = this.span(node);
    const next = this.text.indexOf('\n', end);
    return {
      start: this.lineStart(start),
      end: next === -1 ? this.text.length : next + 1,
    };
  }

  lineStart(position: number): number {
    return this.text.lastIndexOf('\n', position - 1) + 1;
  }

  /** The comments directly above a node. */
  commentAbove(node: ts.Node): Span | undefined {
    const { start } = this.span(node);
    const text = this.text.slice(start, node.getStart(this.file)).trimEnd();
    return text === '' ? undefined : { start, end: start + text.length };
  }

  /** The comments of a text with no template and no regular expression in it. */
  comments({ start, end }: Span): Comment[] {
    const scanner = ts.createScanner(
      ts.ScriptTarget.Latest,
      false,
      ts.LanguageVariant.Standard,
      this.text,
      undefined,
      start,
      end - start,
    );
    const comments: Comment[] = [];
    for (
      let kind = scanner.scan();
      kind !== ts.SyntaxKind.EndOfFileToken;
      kind = scanner.scan()
    )
      if (
        kind === ts.SyntaxKind.SingleLineCommentTrivia ||
        kind === ts.SyntaxKind.MultiLineCommentTrivia
      )
        comments.push({
          line: this.#lineAt(scanner.getTokenStart()),
          text: scanner.getTokenText().trimEnd(),
        });
    return comments;
  }

  #lineAt(position: number): number {
    return this.file.getLineAndCharacterOfPosition(position).line + 1;
  }
}

/** Whether a node has the tokens of `text`: its comments, line breaks, quotes and last commas are not compared. */
export const reads = (node: ts.Node, text: string): boolean =>
  isDeepStrictEqual(tokenize(node.getText()), tokenize(text));

function tokenize(text: string): string[] {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    text,
  );
  const tokens: string[] = [];
  for (
    let kind = scanner.scan();
    kind !== ts.SyntaxKind.EndOfFileToken;
    kind = scanner.scan()
  ) {
    const token =
      kind === ts.SyntaxKind.StringLiteral
        ? JSON.stringify(scanner.getTokenValue())
        : scanner.getTokenText();
    if (tokens.at(-1) === ',' && [')', ']', '}'].includes(token)) tokens.pop();
    tokens.push(token);
  }
  return tokens;
}

/** Each identifier of `names` that binds or reads one, and is not the name of a member. */
export function namesIn(root: ts.Node, names: string[]): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) &&
      names.includes(node.text) &&
      !isMemberName(node)
    )
      found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function isMemberName(node: ts.Identifier): boolean {
  const { parent } = node;
  return (
    (ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent)) &&
    parent.name === node
  );
}
