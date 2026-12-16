import { access, glob, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import * as ts from 'typescript';

import type { CloneSide } from './block-copies.ts';

export interface HelperNearCopy {
  /** The name of the helper in each file: one name, or two for a renamed copy. */
  names: readonly string[];
  first: CloneSide;
  second: CloneSide;
  similarity: number;
}

export interface HelperCopies {
  /** Near copies of a helper that 3 or more test files of one package declare. */
  tests: HelperNearCopy[];
  /** Near copies of a helper that 2 or more shipped files of the workspace declare. */
  shipped: HelperNearCopy[];
  /** Shipped helpers of two names whose bodies match token for token. */
  renamed: HelperNearCopy[];
}

interface Helper {
  name: string;
  side: CloneSide;
  /** A function declaration without a body is an overload signature. */
  hasBody: boolean;
  /** The tokens of the parameters, the return type and the body. */
  tokens: readonly string[];
  /** The same tokens with each identifier as one token, so a renamed variable costs nothing. */
  shape: readonly string[];
}

/**
 * The places that make a test helper a copy that a package should hold once:
 * root ADR 0001, rule 2, moves a test helper into `src/testing` at its third
 * place. A name in two test files only is left to the byte-for-byte check.
 */
const MIN_TEST_FILES = 3;

/**
 * The places that make a shipped helper a copy: the second place starts the
 * duty of a ledger line (root ADR 0001, rule 2), in a package or across them.
 */
const MIN_SHIPPED_FILES = 2;

/**
 * The share of tokens two same-name helpers have in common, in order, with each
 * identifier as one token. Measured on 2026-11-30 over the 1,518 helpers of the
 * test files: from 0.85 up, the pairs are copies with a renamed variable, a
 * changed literal or an extra field (outcome, reportedLines, sample,
 * silentlyReconnectingSession); below 0.85, more pairs differ in what they do.
 */
const MIN_SIMILARITY = 0.85;

/**
 * Below this size a helper is a line or two, and the one name that differs (a
 * store class, an encoder) is what the helper is for, so only an identical body
 * counts. Measured on 2026-11-30: every near pair under 40 tokens that differs
 * only in a name was another class or encoder (openInProcess, vectorEncoder).
 */
const MIN_TOKENS = 40;

/**
 * The size of an identical shipped body that is a copy. Measured on 2026-12-16
 * over the 2,938 shipped helpers: the 4 identical pairs under 10 tokens were
 * `ignore() {}` and `none = () => false`, and of the 47 pairs from 10 tokens
 * up, 46 were copies.
 */
const MIN_SHIPPED_IDENTICAL_TOKENS = 10;

const FILES = '{**/{*.test.*,*.spec.*,src/testing/**},packages/**/src/**}';
const TEST_FILE = /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$|(?:^|\/)src\/testing\//;
const SOURCE = /\.[cm]?[jt]sx?$/;

/** The helpers, declared at the top of a file, that are copies of each other. */
export async function helperCopies(workspace: string): Promise<HelperCopies> {
  const testHelpersByPackage = new Map<string, Helper[]>();
  const shippedHelpers: Helper[] = [];
  for await (const file of glob(FILES, {
    cwd: workspace,
    exclude: (name) =>
      name === 'node_modules' || name === 'dist' || name.startsWith('.'),
  })) {
    if (!SOURCE.test(file)) continue;
    const helpers = helpersOf(
      file,
      await readFile(join(workspace, file), 'utf8'),
    );
    if (TEST_FILE.test(file)) {
      const owner = await packageOf(workspace, file);
      testHelpersByPackage.set(owner, [
        ...(testHelpersByPackage.get(owner) ?? []),
        ...helpers,
      ]);
    } else {
      shippedHelpers.push(...helpers);
    }
  }

  return {
    tests: [...testHelpersByPackage.values()].flatMap((helpers) =>
      sameNameCopies(helpers, MIN_TEST_FILES, 0),
    ),
    shipped: sameNameCopies(
      shippedHelpers,
      MIN_SHIPPED_FILES,
      MIN_SHIPPED_IDENTICAL_TOKENS,
    ),
    renamed: renamedCopies(shippedHelpers),
  };
}

/** The near pairs of the helpers of one name that `minFiles` or more files declare. */
function sameNameCopies(
  helpers: readonly Helper[],
  minFiles: number,
  minIdenticalTokens: number,
): HelperNearCopy[] {
  const byName = Map.groupBy(helpers, ({ name }) => name);
  const copies: HelperNearCopy[] = [];
  for (const [name, declared] of byName) {
    if (new Set(declared.map(({ side }) => side.name)).size < minFiles) {
      continue;
    }
    for (const [index, first] of declared.entries()) {
      for (const second of declared.slice(index + 1)) {
        if (first.side.name === second.side.name) continue;
        const similarity = similarityOf(first, second, minIdenticalTokens);
        if (similarity === undefined) continue;
        copies.push({
          names: [name],
          first: first.side,
          second: second.side,
          similarity,
        });
      }
    }
  }
  return copies;
}

/**
 * The pairs of helpers of two names in two files whose bodies match token for
 * token, identifiers kept, such as `hasCode` and `isErrno`.
 */
function renamedCopies(helpers: readonly Helper[]): HelperNearCopy[] {
  const byBody = Map.groupBy(
    helpers.filter(
      ({ hasBody, tokens }) =>
        hasBody && tokens.length >= MIN_SHIPPED_IDENTICAL_TOKENS,
    ),
    ({ tokens }) => tokens.join('\n'),
  );
  const copies: HelperNearCopy[] = [];
  for (const declared of byBody.values()) {
    for (const [index, first] of declared.entries()) {
      for (const second of declared.slice(index + 1)) {
        if (first.side.name === second.side.name) continue;
        if (first.name === second.name) continue;
        copies.push({
          names: [first.name, second.name],
          first: first.side,
          second: second.side,
          similarity: 1,
        });
      }
    }
  }
  return copies;
}

/** The nearest folder above the file with a package.json or a project.json. */
async function packageOf(workspace: string, file: string): Promise<string> {
  for (let folder = dirname(file); folder !== '.'; folder = dirname(folder)) {
    for (const manifest of ['package.json', 'project.json']) {
      try {
        await access(join(workspace, folder, manifest));
        return folder;
      } catch (error) {
        if (!(
          Error.isError(error) &&
          'code' in error &&
          error.code === 'ENOENT'
        )) {
          throw error;
        }
      }
    }
  }
  return '.';
}

function helpersOf(file: string, text: string): Helper[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const helpers: Helper[] = [];
  for (const statement of source.statements) {
    const functions: [string, ts.SignatureDeclaration, boolean][] = [];
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      functions.push([
        statement.name.text,
        statement,
        statement.body !== undefined,
      ]);
    }
    if (ts.isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList
        .declarations) {
        if (
          ts.isIdentifier(name) &&
          initializer &&
          (ts.isArrowFunction(initializer) ||
            ts.isFunctionExpression(initializer))
        ) {
          functions.push([name.text, initializer, true]);
        }
      }
    }
    for (const [name, declaration, hasBody] of functions) {
      const line = (position: number) =>
        source.getLineAndCharacterOfPosition(position).line + 1;
      helpers.push({
        name,
        side: {
          name: file,
          start: line(statement.getStart(source)),
          end: line(statement.end),
        },
        hasBody,
        ...tokensOf(text.slice(declaration.parameters.pos, declaration.end)),
      });
    }
  }
  return helpers;
}

function tokensOf(text: string): Pick<Helper, 'tokens' | 'shape'> {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    text,
  );
  const tokens: string[] = [];
  const shape: string[] = [];
  for (
    let kind = scanner.scan();
    kind !== ts.SyntaxKind.EndOfFileToken;
    kind = scanner.scan()
  ) {
    const token = scanner.getTokenText();
    // Prettier adds a trailing comma when it breaks a list over lines, so the comma says nothing.
    if (CLOSING.has(token) && tokens.at(-1) === ',') {
      tokens.pop();
      shape.pop();
    }
    tokens.push(token);
    shape.push(kind === ts.SyntaxKind.Identifier ? 'identifier' : token);
  }
  return { tokens, shape };
}

const CLOSING = new Set([')', ']', '}', '>']);

/** The similarity of two helpers that are near copies, or undefined. */
function similarityOf(
  first: Helper,
  second: Helper,
  minIdenticalTokens: number,
): number | undefined {
  if (
    first.tokens.length === second.tokens.length &&
    first.tokens.every((token, index) => token === second.tokens[index])
  ) {
    return first.tokens.length >= minIdenticalTokens ? 1 : undefined;
  }
  if (Math.min(first.tokens.length, second.tokens.length) < MIN_TOKENS) {
    return undefined;
  }
  const similarity =
    (2 * longestCommonSubsequence(first.shape, second.shape)) /
    (first.shape.length + second.shape.length);
  return similarity >= MIN_SIMILARITY ? similarity : undefined;
}

function longestCommonSubsequence(
  first: readonly string[],
  second: readonly string[],
): number {
  let previous = new Uint32Array(second.length + 1);
  let current = new Uint32Array(second.length + 1);
  for (const token of first) {
    for (const [index, other] of second.entries()) {
      current[index + 1] =
        token === other
          ? (previous[index] ?? 0) + 1
          : Math.max(previous[index + 1] ?? 0, current[index] ?? 0);
    }
    [previous, current] = [current, previous];
  }
  return previous[second.length] ?? 0;
}
