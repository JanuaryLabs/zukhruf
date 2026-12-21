import { posix } from 'node:path';

import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
  visitNotIgnoredFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

const name = 'move-vite-hmr-options-to-ws';

const VITE_CONFIG = /^vite\.config\.[cm]?[jt]s$/;

/**
 * The keys of Vite 8's `HmrOptions` that are `@deprecated` in favor of the
 * same key of `server.ws` (`WsOptions`). `overlay` is not one of them.
 */
const WS_KEYS = new Set([
  'protocol',
  'host',
  'port',
  'clientPort',
  'path',
  'timeout',
  'server',
]);

/**
 * The react-app generator wrote
 * `hmr: underPortless ? { clientPort: 443, protocol: 'wss' } : undefined`
 * into the `server` of each web vite.config. Vite 8 marks `clientPort`,
 * `protocol`, `host`, `port`, `path`, `timeout` and `server` of `server.hmr`
 * deprecated in favor of `server.ws`, and @typescript-eslint/no-deprecated
 * fails lint on them. In each vite.config of the repo those keys move from
 * `server.hmr` to a `server.ws` in its place, the other keys of `hmr` stay
 * under `hmr`, and an `hmr` left empty goes. An `hmr` this cannot move for
 * sure (a `server` that already has `ws`, a spread, a value that is not an
 * object) stays, and is a next step with its file. Each change is a next step.
 */
export default async function moveViteHmrOptionsToWs(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const nextSteps: string[] = [];
  visitNotIgnoredFiles(tree, '', (path) => {
    if (!VITE_CONFIG.test(posix.basename(path))) return;
    const before = tree.read(path, 'utf8');
    if (before === null) return;
    const source = ts.createSourceFile(
      path,
      before,
      ts.ScriptTarget.Latest,
      true,
    );
    const changes: StringChange[] = [];
    for (const hmr of serverHmr(source)) {
      const line = source.getLineAndCharacterOfPosition(
        hmr.getStart(source),
      ).line;
      const where = `${path}:${line + 1}`;
      const change = move(source, hmr);
      if (change === 'nothing') continue;
      if (change === 'by-hand') {
        nextSteps.push(
          `${name}: ${where} sets server.hmr to ${hmr.initializer.getText(source)}, so it stays; Vite 8 marks its ${[...WS_KEYS].join(', ')} deprecated in favor of server.ws and @typescript-eslint/no-deprecated fails lint on them, so move them by hand.`,
        );
        continue;
      }
      changes.push(...change.edits);
      nextSteps.push(
        `${name}: ${where} moved ${change.moved.join(', ')} from server.hmr to server.ws`,
      );
    }
    if (changes.length === 0) return;
    tree.write(path, applyChangesToString(before, changes));
  });
  await formatFiles(tree);
  return { nextSteps };
}

/** Each `hmr: …` of an object that is the value of `server: {…}`. */
function serverHmr(source: ts.SourceFile): readonly ts.PropertyAssignment[] {
  const found: ts.PropertyAssignment[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      keyOf(node) === 'hmr' &&
      ts.isObjectLiteralExpression(node.parent) &&
      ts.isPropertyAssignment(node.parent.parent) &&
      node.parent.parent.initializer === node.parent &&
      keyOf(node.parent.parent) === 'server'
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

type Move =
  'nothing' | 'by-hand' | { edits: StringChange[]; moved: readonly string[] };

/**
 * What moves `hmr`'s deprecated keys to `ws`. An `hmr` whose objects hold
 * only those keys is renamed `ws` in place, so its formatting stays; an
 * object with both kinds becomes a `ws` with the deprecated keys and an `hmr`
 * with the rest.
 */
function move(source: ts.SourceFile, hmr: ts.PropertyAssignment): Move {
  const objects = objectsOf(hmr.initializer);
  if (objects === undefined) {
    return 'by-hand';
  }
  const keys = objects.flatMap((object) => object.properties.map(keyOf));
  const moved = [
    ...new Set(
      keys.filter(
        (key): key is string => key !== undefined && WS_KEYS.has(key),
      ),
    ),
  ];
  if (moved.length === 0) return 'nothing';
  const server = hmr.parent;
  if (
    keys.includes(undefined) ||
    server.properties.some((property) => keyOf(property) === 'ws')
  ) {
    return 'by-hand';
  }
  if (keys.every((key) => key !== undefined && WS_KEYS.has(key))) {
    return {
      edits: [
        {
          type: ChangeType.Delete,
          start: hmr.name.getStart(source),
          length: hmr.name.getWidth(source),
        },
        {
          type: ChangeType.Insert,
          index: hmr.name.getStart(source),
          text: 'ws',
        },
      ],
      moved,
    };
  }
  const [object] = objects;
  if (objects.length !== 1 || object === undefined) return 'by-hand';
  const text = source.text;
  const start = hmr.getStart(source);
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const indent = /^[ \t]*/.exec(text.slice(lineStart, start))?.[0] ?? '';
  const block = (
    key: string,
    members: readonly ts.ObjectLiteralElementLike[],
  ) =>
    `${key}: {\n${members
      .map(
        (member) =>
          `${indent}  ${text.slice(member.getFullStart(), member.getEnd()).trim()},\n`,
      )
      .join('')}${indent}}`;
  const isWs = (member: ts.ObjectLiteralElementLike) =>
    WS_KEYS.has(keyOf(member) ?? '');
  return {
    edits: [
      {
        type: ChangeType.Delete,
        start,
        length: hmr.getEnd() - start,
      },
      {
        type: ChangeType.Insert,
        index: start,
        text: `${block('ws', object.properties.filter(isWs))},\n${indent}${block(
          'hmr',
          object.properties.filter((member) => !isWs(member)),
        )}`,
      },
    ],
    moved,
  };
}

/**
 * The object literals `hmr` is set to: the object itself, or each object of
 * `condition ? {…} : undefined` (either branch may be `undefined`). Any
 * other value gives `undefined`.
 */
function objectsOf(
  value: ts.Expression,
): readonly ts.ObjectLiteralExpression[] | undefined {
  if (ts.isObjectLiteralExpression(value)) return [value];
  if (!ts.isConditionalExpression(value)) return undefined;
  const objects: ts.ObjectLiteralExpression[] = [];
  for (const branch of [value.whenTrue, value.whenFalse]) {
    if (ts.isObjectLiteralExpression(branch)) objects.push(branch);
    else if (!(ts.isIdentifier(branch) && branch.text === 'undefined')) {
      return undefined;
    }
  }
  return objects;
}

function keyOf(member: ts.ObjectLiteralElementLike): string | undefined {
  if (ts.isSpreadAssignment(member)) return undefined;
  const key = member.name;
  return ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : undefined;
}
