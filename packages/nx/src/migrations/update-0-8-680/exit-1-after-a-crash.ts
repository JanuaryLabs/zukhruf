import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  joinPathFragments,
} from '@nx/devkit';
import * as ts from 'typescript';

import {
  crashRecord,
  onShutdownOption,
} from '../../generators/node-app/source/server.ts';
import { projectRootsWith } from '../workspace.ts';

const name = 'exit-1-after-a-crash';

/** The events whose handler node-app writes to end the process after a crash. */
const crashEvents = ['uncaughtException', 'unhandledRejection'] as const;

/** A server.ts that this migration leaves as it is, with the node to name and why. */
class LeftByHand {
  readonly node: ts.Node;
  readonly what: string;

  constructor(node: ts.Node, what: string) {
    this.node = node;
    this.what = what;
  }
}

/**
 * The server.ts of node-app set `useExit0: true` on terminus, and its crash
 * handlers sent SIGTERM to the process, so terminus ran the drain and called
 * `process.exit(0)` after a crash, and a supervisor saw a clean stop. In each
 * backend that node-app wrote (a project with sdk-it.config.ts), a
 * `src/server.ts` whose top-level `createTerminus(server, { …, useExit0: true
 * })` has no `onShutdown` gets what node-app writes now: the `crashed`
 * AbortController above it, the `onShutdown` option that throws the recorded
 * crash, so terminus exits 1, and `crashed.abort(<error>)` before the
 * `process.kill(process.pid, 'SIGTERM')` of each crash handler. A file that
 * lost the shape node-app wrote stays as it is, with a next step that names its line (ADR 0017
 * decision 5); a file with an onShutdown already is left alone.
 */
export default async function exit1AfterACrash(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  for (const root of projectRootsWith(tree, 'sdk-it.config.ts')) {
    const path = joinPathFragments(root, 'src/server.ts');
    const before = tree.read(path, 'utf-8');
    if (before === null) continue;
    const source = ts.createSourceFile(
      path,
      before,
      ts.ScriptTarget.Latest,
      true,
    );
    const changes = crashChanges(source);
    if (changes instanceof LeftByHand) {
      const { line } = source.getLineAndCharacterOfPosition(
        changes.node.getStart(source),
      );
      nextSteps.push(
        `${name}: ${path}:${line + 1} ${changes.what}, so it stays; make a crash exit 1 by hand, as node-app writes server.ts now.`,
      );
      continue;
    }
    if (changes.length === 0) continue;
    tree.write(path, applyChangesToString(before, changes));
    nextSteps.push(`${name}: ${path} exits 1 after a crash`);
  }
  await formatFiles(tree);
  return { nextSteps };
}

/**
 * The changes that bring the crash record to `source`: none when it has no
 * terminus with `useExit0: true` or has its onShutdown already.
 */
function crashChanges(source: ts.SourceFile): StringChange[] | LeftByHand {
  const calls = terminusCalls(source);
  const [call] = calls;
  if (call === undefined) return [];
  if (calls.length > 1)
    return new LeftByHand(call, 'calls createTerminus more than once');
  const statement = call.parent;
  const options = call.arguments[1];
  if (
    !ts.isExpressionStatement(statement) ||
    statement.parent !== source ||
    options === undefined ||
    !ts.isObjectLiteralExpression(options)
  )
    return new LeftByHand(
      call,
      'calls createTerminus with no options object at the top of the file',
    );
  const useExit0 = property(options, 'useExit0');
  if (
    useExit0 === undefined ||
    !ts.isPropertyAssignment(useExit0) ||
    useExit0.initializer.kind !== ts.SyntaxKind.TrueKeyword
  )
    return [];
  const onShutdown = property(options, 'onShutdown');
  if (onShutdown !== undefined) {
    return onShutdown.getText(source).includes('crashed.signal.throwIfAborted')
      ? []
      : new LeftByHand(onShutdown, 'has an onShutdown of its own');
  }
  const named = identifierNamed(source, 'crashed');
  if (named !== undefined)
    return new LeftByHand(named, 'names crashed already');

  const changes: StringChange[] = [
    {
      type: ChangeType.Insert,
      index: lineStart(source, leadingCommentStart(source, statement)),
      text: `${crashRecord}\n`,
    },
    {
      type: ChangeType.Insert,
      index: useExit0.getStart(source),
      text: `${onShutdownOption}${indentation(source, useExit0)}`,
    },
  ];
  for (const event of crashEvents) {
    const handler = crashHandler(source, event, statement);
    if (handler instanceof LeftByHand) return handler;
    changes.push({
      type: ChangeType.Insert,
      index: handler.kill.getStart(source),
      text: `crashed.abort(${handler.error});\n${indentation(source, handler.kill)}`,
    });
  }
  return changes;
}

/** Each call of createTerminus in the file. */
function terminusCalls(source: ts.SourceFile): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'createTerminus'
    )
      calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

function property(
  options: ts.ObjectLiteralExpression,
  key: string,
): ts.ObjectLiteralElementLike | undefined {
  return options.properties.find(
    (member) =>
      member.name !== undefined &&
      (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) &&
      member.name.text === key,
  );
}

/** The first identifier of the file that reads `text`. */
function identifierNamed(
  node: ts.Node,
  text: string,
): ts.Identifier | undefined {
  if (ts.isIdentifier(node) && node.text === text) return node;
  return ts.forEachChild(node, (child) => identifierNamed(child, text));
}

/**
 * The handler of `event` that node-app writes, at the top of the file:
 * `process.on('<event>', (<error>) => { …; process.kill(process.pid,
 * 'SIGTERM'); })`, with the name of its parameter and its kill statement. A
 * file with no handler of `event` is a next step at `terminus`.
 */
function crashHandler(
  source: ts.SourceFile,
  event: string,
  terminus: ts.Statement,
): { error: string; kill: ts.Statement } | LeftByHand {
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement)) continue;
    const call = statement.expression;
    if (
      !ts.isCallExpression(call) ||
      !isMember(call.expression, 'process', 'on')
    )
      continue;
    const [eventName, handler] = call.arguments;
    if (
      eventName === undefined ||
      !ts.isStringLiteralLike(eventName) ||
      eventName.text !== event
    )
      continue;
    const isFunction =
      handler !== undefined &&
      (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler));
    const parameter =
      isFunction && handler.parameters.length === 1
        ? handler.parameters[0]
        : undefined;
    const kill =
      isFunction && ts.isBlock(handler.body)
        ? handler.body.statements.find(isSigtermOfTheProcess)
        : undefined;
    if (
      parameter === undefined ||
      !ts.isIdentifier(parameter.name) ||
      kill === undefined
    )
      return new LeftByHand(
        statement,
        `has a process.on('${event}') handler that does not take one parameter and run process.kill(process.pid, 'SIGTERM') in its body`,
      );
    return { error: parameter.name.text, kill };
  }
  return new LeftByHand(
    terminus,
    `has no process.on('${event}') handler at the top of the file`,
  );
}

/** `process.kill(process.pid, 'SIGTERM');` */
function isSigtermOfTheProcess(statement: ts.Statement): boolean {
  if (!ts.isExpressionStatement(statement)) return false;
  const call = statement.expression;
  if (
    !ts.isCallExpression(call) ||
    !isMember(call.expression, 'process', 'kill')
  )
    return false;
  const [pid, signal, ...rest] = call.arguments;
  return (
    rest.length === 0 &&
    pid !== undefined &&
    isMember(pid, 'process', 'pid') &&
    signal !== undefined &&
    ts.isStringLiteralLike(signal) &&
    signal.text === 'SIGTERM'
  );
}

/** `<object>.<member>` with both plain identifiers. */
function isMember(
  expression: ts.Expression,
  object: string,
  member: string,
): boolean {
  return (
    ts.isPropertyAccessExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === object &&
    expression.name.text === member
  );
}

/**
 * Where the comments above `statement` start, those on lines of their own; a
 * comment at the end of the line before belongs to that line.
 */
function leadingCommentStart(
  source: ts.SourceFile,
  statement: ts.Statement,
): number {
  const fullStart = statement.getFullStart();
  const comment = ts
    .getLeadingCommentRanges(source.text, fullStart)
    ?.find(({ pos }) => source.text.slice(fullStart, pos).includes('\n'));
  return comment?.pos ?? statement.getStart(source);
}

function lineStart(source: ts.SourceFile, position: number): number {
  return source.text.lastIndexOf('\n', position - 1) + 1;
}

/** The whitespace before `node` on its line. */
function indentation(source: ts.SourceFile, node: ts.Node): string {
  const start = node.getStart(source);
  const before = source.text.slice(lineStart(source, start), start);
  return /^\s*$/.test(before) ? before : '';
}
