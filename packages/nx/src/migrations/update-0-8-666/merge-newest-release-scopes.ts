import {
  ChangeType,
  type StringChange,
  type Tree,
  applyChangesToString,
  formatFiles,
} from '@nx/devkit';
import * as ts from 'typescript';

import { gitHooksImport } from '../hook-steps.ts';

const name = 'merge-newest-release-scopes';

const path = '.husky/pre-push.ts';

/** A NewestRelease step whose scopes the migration reads. */
interface Step {
  readonly kind: 'step';
  readonly call: ts.NewExpression;
  readonly option: 'scope' | 'scopes';
  // Each scope as its source text, such as `'@zukhruf'`.
  readonly scopes: readonly string[];
}

/**
 * What the migration reads of one `new NewestRelease(…)`: a step; `kept`, a
 * call on `scopes` in a shape that merges with no other, such as
 * `{ scopes: list }`, which NewestRelease reads as it is; or `unread`, a call
 * of a shape that the migration does not read, such as
 * `new NewestRelease(options)`.
 */
type Read = Step | { readonly kind: 'kept' } | { readonly kind: 'unread' };

/** The key and value of `{ key: value }`, `{ 'key': value }` or `{ key }`. */
function readOption(
  property: ts.ObjectLiteralElementLike,
): { key: string; value: ts.Expression } | undefined {
  if (ts.isShorthandPropertyAssignment(property))
    return { key: property.name.text, value: property.name };
  if (
    ts.isPropertyAssignment(property) &&
    (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
  )
    return { key: property.name.text, value: property.initializer };
  return undefined;
}

/**
 * The step of `new NewestRelease({ scope: X })`, `{ scope }`,
 * `{ 'scope': X }` or `{ scopes: [X, …] }`.
 */
function readStep(source: ts.SourceFile, call: ts.NewExpression): Read {
  const [options, ...rest] = call.arguments ?? [];
  if (
    options === undefined ||
    rest.length > 0 ||
    !ts.isObjectLiteralExpression(options)
  )
    return { kind: 'unread' };
  const [property, ...others] = options.properties;
  if (property === undefined || others.length > 0) return { kind: 'unread' };
  const option = readOption(property);
  if (option?.key === 'scope')
    return {
      kind: 'step',
      call,
      option: 'scope',
      scopes: [option.value.getText(source)],
    };
  if (option?.key !== 'scopes') return { kind: 'unread' };
  if (
    !ts.isArrayLiteralExpression(option.value) ||
    option.value.elements.some(ts.isSpreadElement)
  )
    return { kind: 'kept' };
  return {
    kind: 'step',
    call,
    option: 'scopes',
    scopes: option.value.elements.map((element) => element.getText(source)),
  };
}

/**
 * The steps that stand next to `first` in its array, from `first` on, up to
 * the first element that is no step the migration reads.
 */
function runFrom(first: Step, reads: ReadonlyMap<ts.Node, Read>): Step[] {
  const run = [first];
  const array = first.call.parent;
  if (!ts.isArrayLiteralExpression(array)) return run;
  for (const element of array.elements.slice(
    array.elements.indexOf(first.call) + 1,
  )) {
    const step = reads.get(element);
    if (step?.kind !== 'step') break;
    run.push(step);
  }
  return run;
}

/**
 * The comments that `node` holds between `start` and `end`, in source order:
 * those above a token and those after it on its line.
 */
function commentsIn(
  source: ts.SourceFile,
  node: ts.Node,
  start: number,
  end: number,
): string[] {
  const ranges = new Map<number, ts.CommentRange>();
  const visit = (child: ts.Node): void => {
    for (const range of [
      ...(ts.getLeadingCommentRanges(source.text, child.pos) ?? []),
      ...(ts.getTrailingCommentRanges(source.text, child.end) ?? []),
    ])
      if (range.pos >= start && range.end <= end) ranges.set(range.pos, range);
    for (const token of child.getChildren(source)) visit(token);
  };
  visit(node);
  return [...ranges.values()]
    .toSorted((a, b) => a.pos - b.pos)
    .map(({ pos, end }) => source.text.slice(pos, end));
}

/**
 * NewestRelease of @zukhruf/git-hooks takes `scopes`, a list, in place of
 * `scope`, and moves its scopes in one commit (git-hooks ADR 0007, #9300). In
 * `.husky/pre-push.ts`, each `new NewestRelease({ scope: X })` becomes
 * `new NewestRelease({ scopes: [X] })`, and NewestRelease steps that stand
 * next to each other in an array, such as the one of `prePush([…])`, become
 * one step with their scopes in order, at the place of the first; each comment
 * of the steps goes above it, in source order. A hook without NewestRelease
 * stays and is a next step. A call of a shape that the migration does not read,
 * such as `new NewestRelease(options)`, throws with its line and writes
 * nothing: the new NewestRelease fails on a `scope`, so the bump that runs
 * this migration stops on the error rather than commit a hook that stops
 * every push (git-hooks ADR 0007, decision 9).
 */
export default async function mergeNewestReleaseScopes(
  tree: Tree,
): Promise<{ nextSteps: string[] }> {
  const before = tree.read(path, 'utf8');
  if (before === null) return { nextSteps: [] };
  const source = ts.createSourceFile(
    path,
    before,
    ts.ScriptTarget.Latest,
    true,
  );
  const local = gitHooksImport(source, 'NewestRelease')?.specifier.name.text;
  const reads = new Map<ts.Node, Read>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === local
    )
      reads.set(node, readStep(source, node));
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (local === undefined || reads.size === 0) {
    return {
      nextSteps: [
        `${name}: ${path} has no new NewestRelease(…) of @zukhruf/git-hooks, so it stays.`,
      ],
    };
  }
  const unread = [...reads]
    .filter(([, read]) => read.kind === 'unread')
    .map(([call]) => {
      const { line } = source.getLineAndCharacterOfPosition(
        call.getStart(source),
      );
      return `  ${path}:${line + 1}: ${call.getText(source)}`;
    });
  if (unread.length > 0)
    throw new Error(
      [
        `${name}: write each ${local} below as new ${local}({ scopes: [<scope>, …] }) by hand, since ${local} of @zukhruf/git-hooks takes scopes in place of scope (git-hooks ADR 0007):`,
        ...unread,
      ].join('\n'),
    );
  const nextSteps: string[] = [];
  const changes: StringChange[] = [];
  const merged = new Set<ts.Node>();
  for (const first of reads.values()) {
    if (first.kind !== 'step' || merged.has(first.call)) continue;
    const run = runFrom(first, reads);
    for (const step of run) merged.add(step.call);
    if (run.length === 1 && first.option === 'scopes') continue;
    const text = `new ${local}({ scopes: [${[...new Set(run.flatMap((step) => step.scopes))].join(', ')}] })`;
    const start = first.call.getStart(source);
    const end = (run.at(-1) ?? first).call.getEnd();
    const comments = commentsIn(source, first.call.parent, start, end)
      .map((comment) => `${comment}\n`)
      .join('');
    changes.push(
      { type: ChangeType.Delete, start, length: end - start },
      { type: ChangeType.Insert, index: start, text: `${comments}${text}` },
    );
    nextSteps.push(`${name}: ${path} runs ${text}`);
  }
  if (changes.length === 0) return { nextSteps };
  tree.write(path, applyChangesToString(before, changes));
  await formatFiles(tree);
  return { nextSteps };
}
